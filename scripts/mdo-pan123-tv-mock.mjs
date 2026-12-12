import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const BASE = '/api/internal/mdo/pan123-tv';
export const SCOPE = '/123pan/tv/';
export const ACCOUNT = 'mock-123';
export const RETENTION_MS = 72 * 60 * 60 * 1000;
export const FIRST_VERSION = '9007199254740993';

const PAGE_SIZE = 100;
const positive = (value) => typeof value === 'string' && /^[1-9]\d*$/.test(value);
const digest = (value) => createHash('sha256').update(value).digest();
const ordered = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
};
const fail = (res, status, code, headers) => send(res, status, { code }, headers);

export function fixtureRows() {
  const row = (path, fileId, isDirectory = false) => ({
    path: SCOPE + path, isDirectory,
    byteSize: isDirectory ? null : '9007199254740995',
    modifiedAt: null, md5: isDirectory ? null : '0123456789abcdef0123456789abcdef',
    fileId,
  });
  return [
    row('Demo', null, true),
    ...Array.from({ length: 205 }, (_, i) =>
      row(`Demo/S01E${String(i + 1).padStart(3, '0')}.mkv`, String(9007199254742000n + BigInt(i)))),
    row('Legacy.mkv', null),
  ];
}

// The ledger is independent of the snapshot store, but both are in memory.
export function createMock({
  token, accountKey = ACCOUNT, scope = SCOPE, now = Date.now,
  ledger = { confirmed: true, highWater: BigInt(FIRST_VERSION) - 1n, issued: new Set() },
  retryAfter = null,
} = {}) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9._~+\/-]+=*$/.test(token)) {
    throw new Error('A nonempty mock Bearer token is required');
  }
  const tokenHash = digest(token);
  const snapshots = new Map();
  const directories = new Map();
  const faultPages = new Map();
  const reads = new Map();
  let latest = null;
  let recovering = false;

  function publish({ items, coverage }) {
    if (!ledger.confirmed || typeof ledger.highWater !== 'bigint' ||
        (latest && ledger.highWater < BigInt(latest.metadata.snapshotVersion))) return null;
    const timestamp = now();
    const snapshotVersion = String(ledger.highWater + 1n);
    if (ledger.issued.has(snapshotVersion)) return null;
    const rows = structuredClone(items).sort(ordered);
    const next = {
      metadata: { accountKey, scope, snapshotVersion,
        updatedAt: new Date(timestamp).toISOString(), coverage: structuredClone(coverage) },
      rows, byPath: new Map(rows.map((row) => [row.path, row])), replacedAt: null,
    };
    if (latest) latest.replacedAt = timestamp;
    ledger.highWater = BigInt(snapshotVersion);
    ledger.issued.add(snapshotVersion);
    snapshots.set(snapshotVersion, next);
    latest = next;
    recovering = false;
    return snapshotVersion;
  }

  function restore(version) {
    const checkpoint = snapshots.get(version);
    if (!checkpoint) throw new Error('Unknown mock checkpoint');
    for (const key of snapshots.keys()) if (BigInt(key) > BigInt(version)) snapshots.delete(key);
    checkpoint.replacedAt = null;
    latest = checkpoint;
    recovering = true;
  }

  function setCurrent(rows) {
    directories.clear();
    for (const row of structuredClone(rows).sort(ordered)) {
      const parent = posix.dirname(row.path);
      if (!directories.has(parent)) directories.set(parent, []);
      directories.get(parent).push(row);
    }
  }

  function readDirectory(parent) {
    const rows = directories.get(parent) ?? [];
    const byPath = new Map();
    for (let offset = 0, page = 1; ; offset += PAGE_SIZE, page++) {
      reads.set(parent, (reads.get(parent) ?? 0) + 1);
      if (faultPages.get(parent) === page) return null;
      for (const row of rows.slice(offset, offset + PAGE_SIZE)) byPath.set(row.path, row);
      if (offset + PAGE_SIZE >= rows.length) return byPath;
    }
  }

  function snapshotFor(res, version) {
    const snapshot = snapshots.get(version);
    if (snapshot && snapshot.replacedAt !== null &&
        now() - snapshot.replacedAt >= RETENTION_MS) snapshots.delete(version);
    else if (snapshot) return snapshot;
    if (ledger.issued.has(version)) fail(res, 410, 'SNAPSHOT_EXPIRED');
    else if (!latest) fail(res, 503, 'SNAPSHOT_NOT_READY');
    else fail(res, 400, 'INVALID_REQUEST');
    return null;
  }

  const sign = (payload) => createHmac('sha256', token).update(payload).digest('base64url');
  function cursorFor(version, offset) {
    const payload = Buffer.from(JSON.stringify([accountKey, scope, version, offset])).toString('base64url');
    return `${payload}.${sign(payload)}`;
  }

  function cursorOffset(cursor, version, length) {
    const [payload, signature, extra] = cursor.split('.');
    if (!payload || !signature || extra !== undefined ||
        !timingSafeEqual(digest(signature), digest(sign(payload)))) return null;
    try {
      const [account, root, issuedVersion, offset] = JSON.parse(Buffer.from(payload, 'base64url'));
      if (account === accountKey && root === scope && issuedVersion === version &&
          Number.isSafeInteger(offset) && offset > 0 && offset < length) return offset;
    } catch {
      // The cursor is opaque to callers.
    }
    return null;
  }

  function listItems(res, version, query) {
    if (!positive(version) || [...query.keys()].some((key) => key !== 'cursor' && key !== 'limit') ||
        query.getAll('limit').length > 1) return fail(res, 400, 'INVALID_REQUEST');
    const limit = query.get('limit') ?? '200';
    if (!positive(limit) || Number(limit) > 500) return fail(res, 400, 'INVALID_REQUEST');
    const snapshot = snapshotFor(res, version);
    if (!snapshot) return;
    const { rows } = snapshot;
    const offset = query.has('cursor') ? cursorOffset(query.get('cursor'), version, rows.length) : 0;
    if (offset === null || query.getAll('cursor').length > 1) return fail(res, 400, 'INVALID_CURSOR');
    const end = offset + Number(limit);
    return send(res, 200, {
      snapshotVersion: version, items: rows.slice(offset, end),
      nextCursor: end < rows.length ? cursorFor(version, end) : null,
    });
  }

  async function resolve(req, res) {
    let body;
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 1024 * 1024) {
          req.resume();
          return fail(res, 400, 'INVALID_REQUEST');
        }
        chunks.push(chunk);
      }
      body = JSON.parse(Buffer.concat(chunks).toString());
    } catch {
      return fail(res, 400, 'INVALID_REQUEST');
    }

    const { snapshotVersion, paths } = body ?? {};
    if (!body || Object.keys(body).length !== 2 || !positive(snapshotVersion) ||
        !Array.isArray(paths) || !paths.length || paths.length > 100 ||
        paths.some((path) => typeof path !== 'string' || !path.startsWith('/') ||
          /[\\\u0000-\u001f\u007f]/.test(path) ||
          path.slice(1).replace(/\/$/, '').split('/').some((part) => !part || part === '.' || part === '..'))) {
      return fail(res, 400, 'INVALID_REQUEST');
    }
    if (paths.some((path) => !path.startsWith(scope))) return fail(res, 403, 'SCOPE_FORBIDDEN');
    if (paths.some((path) => path.endsWith('/'))) return fail(res, 400, 'INVALID_REQUEST');
    const snapshot = snapshotFor(res, snapshotVersion);
    if (!snapshot) return;

    const cache = new Map();
    const results = paths.map((path) => {
      const status = (name) => ({ path, status: name });
      const expected = snapshot.byPath.get(path);
      if (!expected || expected.isDirectory) return status('snapshot_mismatch');
      const parent = posix.dirname(path);
      if (!cache.has(parent)) cache.set(parent, readDirectory(parent));
      const directory = cache.get(parent);
      if (!directory) return status('temporary_failure');
      if (!positive(expected.fileId)) return status('snapshot_mismatch');
      const current = directory.get(path);
      if (!current) return status('not_found');
      if (current.isDirectory || current.fileId !== expected.fileId ||
          ['byteSize', 'md5'].some((key) => expected[key] !== null && expected[key] !== current[key])) {
        return status('snapshot_mismatch');
      }
      return { path, status: 'resolved', accountKey, fileId: current.fileId,
        byteSize: current.byteSize, md5: current.md5 };
    });
    return send(res, 200, { snapshotVersion, results });
  }

  const server = createServer(async (req, res) => {
    const auth = /^Bearer ([^ ]+)$/i.exec(req.headers.authorization ?? '');
    if (!auth || !timingSafeEqual(tokenHash, digest(auth[1]))) {
      return fail(res, 401, 'UNAUTHORIZED', { 'WWW-Authenticate': 'Bearer' });
    }
    try {
      const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
      const get = req.method === 'GET';
      const latestRoute = get && pathname === `${BASE}/snapshots/latest`;
      const itemsRoute = get && pathname.startsWith(`${BASE}/snapshots/`) &&
        /^([^/]+)\/items$/.exec(pathname.slice(`${BASE}/snapshots/`.length));
      const resolveRoute = req.method === 'POST' && pathname === `${BASE}/resolve`;
      if (!latestRoute && !itemsRoute && !resolveRoute) return fail(res, 404, 'NOT_FOUND');
      if (retryAfter !== null) return fail(res, 429, 'RATE_LIMITED', { 'Retry-After': String(retryAfter) });
      if (itemsRoute) return listItems(res, itemsRoute[1], searchParams);
      if (searchParams.size) return fail(res, 400, 'INVALID_REQUEST');
      if (resolveRoute) return await resolve(req, res);
      return latest && !recovering ? send(res, 200, latest.metadata) : fail(res, 503, 'SNAPSHOT_NOT_READY');
    } catch {
      if (!res.headersSent) fail(res, 400, 'INVALID_REQUEST');
    }
  });
  return { server, publish, restore, setCurrent, reads,
    setFaultPage: (parent, page) => faultPages.set(parent, page) };
}

async function main() {
  const { values } = parseArgs({
    options: {
      port: { type: 'string' },
      scenario: { type: 'string', default: 'ready' },
    },
  });
  const { scenario, port = scenario === 't9-single' ? '43132' : '43123' } = values;
  const scenarios = ['ready', 'expired', 'not-ready', 'rate-limited', 'resolve-mixed', 't9-single'];
  if (!scenarios.includes(scenario) ||
      !/^(0|[1-9]\d*)$/.test(port) || Number(port) > 65535) {
    throw new Error(`Use --port 0..65535 and --scenario ${scenarios.join('|')}`);
  }

  let clock = Date.UTC(2026, 0, 1);
  let mock;
  if (scenario === 't9-single') {
    const { installEgressGuard, tuple } = await import('./mdo-t9-synthetic-upstream.mjs');
    installEgressGuard();
    const token = randomBytes(32).toString('hex');
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'wdm-t9-snapshot-'));
    writeFileSync(join(root, 'snapshot.token'), `${token}\n`, { mode: 0o600, flag: 'wx' });
    mock = createMock({ token, now: () => clock, accountKey: tuple.accountKey, scope: tuple.scope,
      ledger: { confirmed: true, highWater: BigInt(tuple.snapshotVersion) - 1n, issued: new Set() } });
    const items = [{ path: tuple.path, fileId: tuple.fileId, byteSize: tuple.byteSize,
      isDirectory: false, modifiedAt: null, md5: null }];
    mock.publish({ items, coverage: { kind: 'full' } });
    mock.setCurrent(items);
    console.log(`[wdm-t9-snapshot] private state: ${root}`);
  } else {
    const tokenPath = process.env.WDM_MDO_TV_SYNC_TOKEN_FILE;
    if (!tokenPath) throw new Error('Set WDM_MDO_TV_SYNC_TOKEN_FILE to a local mock token file');
    let token;
    try {
      token = readFileSync(tokenPath, 'utf8').trim();
    } catch {
      throw new Error('Cannot read WDM_MDO_TV_SYNC_TOKEN_FILE');
    }
    mock = createMock({ token, now: () => clock, retryAfter: scenario === 'rate-limited' ? 5 : null });
  }

  if (['ready', 'expired', 'resolve-mixed'].includes(scenario)) {
    const items = fixtureRows();
    if (scenario === 'resolve-mixed') {
      items.push({ ...items[1], path: `${SCOPE}Fault/Probe.mkv`, fileId: '9007199254743002' });
      mock.setFaultPage(`${SCOPE}Fault`, 1);
    }
    mock.publish({ items, coverage: { kind: 'full' } });
    if (scenario === 'expired') {
      clock += 1000;
      items[1].fileId = '9007199254743000';
      mock.publish({ items, coverage: { kind: 'partial', prefixes: [], paths: [items[1].path] } });
      clock += RETENTION_MS;
    }
    const current = items.map((row) => row.path === `${SCOPE}Legacy.mkv` ?
      { ...row, fileId: '9007199254743001' } : row);
    mock.setCurrent(scenario === 'resolve-mixed'
      ? current.filter(({ path }) => path !== `${SCOPE}Demo/S01E002.mkv`)
        .map((row) => row.path === `${SCOPE}Demo/S01E003.mkv` ?
          { ...row, fileId: '9007199254743003' } : row)
      : current);
  }
  await new Promise((resolve, reject) => {
    mock.server.once('error', reject);
    mock.server.listen(Number(port), '127.0.0.1', resolve);
  });
  console.log(`http://127.0.0.1:${mock.server.address().port}${BASE} (${scenario})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
