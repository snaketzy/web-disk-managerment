import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { posix } from 'node:path';

const BASE = '/api/internal/mdo/pan123-tv';
const SCOPE = '/123pan/tv/';
const HOST = '127.0.0.1';
const BODY_LIMIT = 1024 * 1024;
const STORE_ERRORS = new Map([
  ['INVALID_REQUEST', 400], ['SNAPSHOT_EXPIRED', 410], ['SNAPSHOT_NOT_READY', 503],
]);
const positive = (value) => typeof value === 'string' && /^[1-9]\d*$/.test(value);
const byteSize = (value) => typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value);
const md5 = (value) => typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value);
const digest = (value) => createHash('sha256').update(value).digest();
const canonicalPath = (path) => typeof path === 'string' && path.startsWith('/') &&
  !/[\\\u0000-\u001f\u007f]/.test(path) &&
  path.slice(1).replace(/\/$/, '').split('/').every((part) => part && part !== '.' && part !== '..');
const inScope = (path) => canonicalPath(path) && path.startsWith(SCOPE) && path.length > SCOPE.length;

function send(res, status, body, headers = {}) {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers,
  });
  res.end(json);
}

const fail = (res, status, code, headers) => send(res, status, { code }, headers);
const invalid = (res) => fail(res, 400, 'INVALID_REQUEST');

async function readBody(req) {
  if (Number(req.headers['content-length']) > BODY_LIMIT) return null;
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > BODY_LIMIT) return null;
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function publicItem(row) {
  const { path, isDirectory, byteSize, modifiedAt, md5, fileId } = row;
  return {
    path, isDirectory, byteSize: byteSize ?? null, modifiedAt: modifiedAt ?? null,
    md5: md5 ?? null, fileId: fileId ?? null,
  };
}

function loopbackOnly(server) {
  const listen = server.listen;
  server.listen = function (portOrOptions, hostOrCallback, callback) {
    const options = typeof portOrOptions === 'number' ? {
      port: portOrOptions, host: typeof hostOrCallback === 'string' ? hostOrCallback : HOST,
    } : portOrOptions;
    const onListening = typeof hostOrCallback === 'function' ? hostOrCallback : callback;
    if (!options || Object.keys(options).some((key) => key !== 'port' && key !== 'host') ||
        !Number.isInteger(options.port) || options.port < 0 || options.port > 65535 ||
        (options.host !== undefined && options.host !== HOST) ||
        (hostOrCallback != null && typeof hostOrCallback !== 'string' && typeof hostOrCallback !== 'function')) {
      throw new TypeError('TV HTTP requires a TCP port on 127.0.0.1');
    }
    return listen.call(this, { port: options.port, host: HOST }, onListening);
  };
  return server;
}

/**
 * store and createReader must be scoped to the same configured 123 account.
 * Pass its accountKey so fixed-version reads do not depend on the latest snapshot.
 * createReader is called once per valid resolve request and must return a complete-directory reader.
 */
export function createTvHttpServer({
  token, store, createReader, accountKey,
  rateLimit = { maxRequests: 120, windowMs: 60_000 }, maxInFlight = 8,
} = {}) {
  if (typeof token !== 'string' || !/^[\x21-\x7e]+$/.test(token) ||
      !store || !['latest', 'items', 'rows'].every((key) => typeof store[key] === 'function') ||
      typeof createReader !== 'function' ||
      (accountKey !== undefined && (typeof accountKey !== 'string' || !accountKey)) ||
      !Number.isSafeInteger(rateLimit?.maxRequests) || rateLimit.maxRequests < 1 ||
      !Number.isSafeInteger(rateLimit?.windowMs) || rateLimit.windowMs < 1 ||
      !Number.isSafeInteger(maxInFlight) || maxInFlight < 1) {
    throw new TypeError('Invalid TV HTTP configuration');
  }
  const tokenHash = digest(token);
  const { maxRequests, windowMs } = rateLimit;
  let windowEnd = 0;
  let requests = 0;
  let inFlight = 0;

  async function latest() {
    const metadata = await store.latest();
    if (metadata === null) throw Object.assign(new Error(), { code: 'SNAPSHOT_NOT_READY' });
    if (metadata.scope !== SCOPE) throw new Error('Unexpected snapshot scope');
    if (typeof metadata.accountKey !== 'string' || !metadata.accountKey ||
        (accountKey !== undefined && accountKey !== metadata.accountKey)) {
      throw Object.assign(new Error(), { code: 'SNAPSHOT_NOT_READY' });
    }
    return metadata;
  }

  const sign = (payload) => createHmac('sha256', token)
    .update('wdm:mdo:pan123-tv:cursor:v1:').update(payload).digest('base64url');
  function createCursor(account, version, after) {
    const payload = Buffer.from(JSON.stringify([account, SCOPE, version, after])).toString('base64url');
    return `${payload}.${sign(payload)}`;
  }
  function cursorAfter(cursor, account, version) {
    const match = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(cursor);
    if (!match || !timingSafeEqual(Buffer.from(match[2]), Buffer.from(sign(match[1])))) return null;
    try {
      const [cursorAccount, scope, cursorVersion, after] = JSON.parse(Buffer.from(match[1], 'base64url'));
      return cursorAccount === account && scope === SCOPE && cursorVersion === version && inScope(after)
        ? after : null;
    } catch {
      return null;
    }
  }

  async function listItems(res, version, query) {
    const limit = query.get('limit') ?? '200';
    if (!positive(version) || !positive(limit) || Number(limit) > 500 ||
        query.getAll('limit').length > 1 ||
        [...query.keys()].some((key) => key !== 'limit' && key !== 'cursor')) return invalid(res);
    if (query.getAll('cursor').length > 1) return fail(res, 400, 'INVALID_CURSOR');
    const account = accountKey ?? (await latest()).accountKey;
    const after = query.has('cursor') ? cursorAfter(query.get('cursor'), account, version) : null;
    if (query.has('cursor') && after === null) return fail(res, 400, 'INVALID_CURSOR');
    const { items } = await store.items(version, { after, limit: Number(limit) + 1 });
    if (!Array.isArray(items) || items.some((row) => !inScope(row.path) ||
        (row.accountKey !== undefined && row.accountKey !== account))) throw new Error('Invalid snapshot page');
    const page = items.slice(0, Number(limit));
    return send(res, 200, {
      snapshotVersion: version, items: page.map(publicItem),
      nextCursor: items.length > page.length ? createCursor(account, version, page.at(-1).path) : null,
    });
  }

  async function resolve(req, res) {
    let body;
    try {
      body = await readBody(req);
    } catch {
      return invalid(res);
    }
    if (body === null) {
      req.resume();
      return fail(res, 400, 'INVALID_REQUEST', { Connection: 'close' });
    }
    const { snapshotVersion, paths } = body ?? {};
    if (Object.keys(body).length !== 2 || !positive(snapshotVersion) ||
        !Array.isArray(paths) || !paths.length || paths.length > 100 ||
        !paths.every(canonicalPath)) return invalid(res);
    if (paths.some((path) => !path.startsWith(SCOPE))) return fail(res, 403, 'SCOPE_FORBIDDEN');
    if (paths.some((path) => path.endsWith('/'))) return invalid(res);

    const account = accountKey ?? (await latest()).accountKey;
    const expectedRows = await store.rows(snapshotVersion, paths);
    if (!(expectedRows instanceof Map)) throw new Error('Invalid snapshot rows');
    let readDirectory;
    try {
      readDirectory = await createReader();
    } catch {
      // The reader is unavailable for this request.
    }
    const directories = new Map();
    async function loadDirectory(parent) {
      try {
        const rows = await readDirectory(parent);
        if (!Array.isArray(rows)) return null;
        const byPath = new Map();
        for (const row of rows) {
          if (!inScope(row.path) || posix.dirname(row.path) !== parent) return null;
          const key = row.path.replace(/\/$/, '');
          if (byPath.has(key) || typeof row.isDirectory !== 'boolean') return null;
          byPath.set(key, row);
        }
        return byPath;
      } catch {
        return null;
      }
    }

    const results = [];
    for (const path of paths) {
      const expected = expectedRows.get(path);
      const status = (name) => ({ path, status: name });
      let result;
      if (expected?.path !== path || expected.isDirectory !== false || !positive(expected.fileId) ||
          (expected.accountKey !== undefined && expected.accountKey !== account) ||
          (expected.byteSize != null && !byteSize(expected.byteSize)) ||
          (expected.md5 != null && !md5(expected.md5)) ||
          (readDirectory?.accountKey !== undefined && readDirectory.accountKey !== account)) {
        result = status('snapshot_mismatch');
      } else {
        const parent = posix.dirname(path);
        if (!directories.has(parent)) directories.set(parent, await loadDirectory(parent));
        const directory = directories.get(parent);
        const current = directory?.get(path);
        if (!directory) result = status('temporary_failure');
        else if (!current) result = status('not_found');
        else if (current.path !== path || current.isDirectory || current.fileId !== expected.fileId ||
            (current.accountKey !== undefined && current.accountKey !== account) ||
            (current.byteSize != null && !byteSize(current.byteSize)) ||
            (current.md5 != null && !md5(current.md5)) ||
            (expected.byteSize != null && expected.byteSize !== current.byteSize) ||
            (expected.md5 != null && expected.md5.toLowerCase() !== current.md5?.toLowerCase())) {
          result = status('snapshot_mismatch');
        } else {
          result = { ...status('resolved'), accountKey: account, fileId: current.fileId,
            byteSize: current.byteSize ?? null, md5: current.md5 ?? null };
        }
      }
      results.push(result);
    }
    return send(res, 200, { snapshotVersion, results });
  }

  const server = createServer({
    maxHeaderSize: 16 * 1024, headersTimeout: 10_000, requestTimeout: 15_000,
    connectionsCheckingInterval: 1_000,
  }, async (req, res) => {
    const auth = /^Bearer ([\x21-\x7e]+)$/i.exec(req.headers.authorization ?? '');
    if (!auth || !timingSafeEqual(tokenHash, digest(auth[1]))) {
      return fail(res, 401, 'UNAUTHORIZED', { 'WWW-Authenticate': 'Bearer', Connection: 'close' });
    }
    const target = req.url;
    if (!target.startsWith('/') || target.startsWith('//') || target.includes('#')) return invalid(res);
    const separator = target.indexOf('?');
    const path = separator < 0 ? target : target.slice(0, separator);
    const query = new URLSearchParams(separator < 0 ? '' : target.slice(separator + 1));
    const isGet = req.method === 'GET';
    const isLatest = isGet && path === `${BASE}/snapshots/latest`;
    const itemsPrefix = `${BASE}/snapshots/`;
    const itemsRoute = isGet && path.startsWith(itemsPrefix) &&
      /^([^/]+)\/items$/.exec(path.slice(itemsPrefix.length));
    const isResolve = req.method === 'POST' && path === `${BASE}/resolve`;
    if (!isLatest && !itemsRoute && !isResolve) return fail(res, 404, 'NOT_FOUND', { Connection: 'close' });
    if (isGet && (req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0)) {
      return fail(res, 400, 'INVALID_REQUEST', { Connection: 'close' });
    }
    const now = performance.now();
    if (now >= windowEnd) {
      windowEnd = now + windowMs;
      requests = 0;
    }
    if (requests >= maxRequests || inFlight >= maxInFlight) {
      const delay = requests >= maxRequests ? Math.max(1, Math.ceil((windowEnd - now) / 1000)) : 1;
      return fail(res, 429, 'RATE_LIMITED', { 'Retry-After': String(delay), Connection: 'close' });
    }
    requests++;
    inFlight++;
    try {
      if (itemsRoute) return await listItems(res, itemsRoute[1], query);
      if (query.size) return invalid(res);
      if (isResolve) return await resolve(req, res);
      const { accountKey: account, scope, snapshotVersion, updatedAt, coverage } = await latest();
      const { kind, prefixes, paths } = coverage;
      return send(res, 200, {
        accountKey: account, scope, snapshotVersion, updatedAt,
        coverage: kind === 'partial' ? { kind, prefixes, paths } : { kind },
      });
    } catch (error) {
      const status = STORE_ERRORS.get(error?.code);
      return status ? fail(res, status, error.code) : fail(res, 500, 'INTERNAL_ERROR');
    } finally {
      inFlight--;
    }
  });
  return loopbackOnly(server);
}
