import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ACCOUNT, BASE, createMock, FIRST_VERSION, fixtureRows, RETENTION_MS, SCOPE } from './mdo-pan123-tv-mock.mjs';

const TOKEN = 'mdo-mock-test-token';
const full = { kind: 'full' };
const latest = '/snapshots/latest';
const items = (v) => `/snapshots/${v}/items`;
const pathFor = (episode) => `${SCOPE}Demo/S01E${String(episode).padStart(3, '0')}.mkv`;
const parent = `${SCOPE}Demo`;
const legacy = `${SCOPE}Legacy.mkv`;

async function harness(t, options) {
  const mock = createMock({ token: TOKEN, ...options });
  mock.server.listen(0, '127.0.0.1');
  await once(mock.server, 'listening');
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));
  const base = `http://127.0.0.1:${mock.server.address().port}${BASE}`;
  return { ...mock, ...client(base),
    publishFull: (rows = fixtureRows()) => mock.publish({ items: rows, coverage: full }) };
}

function client(base) {
  async function request(route, { auth = TOKEN, ...options } = {}) {
    const response = await fetch(base + route, {
      ...options, headers: { ...(auth && { Authorization: `Bearer ${auth}` }), ...options.headers },
    });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }
  const post = (body) => request('/resolve', { method: 'POST',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { request, post, resolve: (snapshotVersion, paths) => post({ snapshotVersion, paths }) };
}

function error(response, status, code) {
  assert.equal(response.status, status);
  assert.deepEqual(response.body, { code });
}

test('latest and fixed HTTP pages keep order, precision and version across publication', async (t) => {
  const h = await harness(t, { now: () => Date.UTC(2026, 0, 1) });
  const rows = fixtureRows();
  const v1 = h.publishFull([...rows].reverse());
  assert.equal(v1, FIRST_VERSION);
  assert.deepEqual((await h.request(latest)).body, {
    accountKey: ACCOUNT, scope: SCOPE, snapshotVersion: FIRST_VERSION,
    updatedAt: '2026-01-01T00:00:00.000Z', coverage: full,
  });
  const first = await h.request(items(v1));
  assert.equal(first.status, 200);
  assert.equal(first.body.items.length, 200);
  assert.deepEqual(first.body.items[1], {
    path: pathFor(1), isDirectory: false, byteSize: '9007199254740995',
    modifiedAt: null, md5: '0123456789abcdef0123456789abcdef', fileId: '9007199254742000',
  });
  assert.equal((await h.request(`${items(v1)}?limit=500`)).body.items.length, 207);

  const newRows = rows.filter((row) => row.path !== pathFor(205));
  const v2 = h.publishFull(newRows);
  const query = `?cursor=${encodeURIComponent(first.body.nextCursor)}`;
  const second = await h.request(items(v1) + query);
  assert.equal(second.status, 200);
  assert.equal(second.body.snapshotVersion, v1);
  assert.equal(second.body.nextCursor, null);
  assert.deepEqual([...first.body.items, ...second.body.items], rows);
  assert.equal((await h.request(latest)).body.snapshotVersion, v2);
  error(await h.request(items(v2) + query), 400, 'INVALID_CURSOR');
  for (const overrides of [{ accountKey: 'other-account' }, { scope: '/123pan/other/' }]) {
    const other = await harness(t, overrides);
    assert.equal(other.publishFull(), v1);
    error(await other.request(items(v1) + query), 400, 'INVALID_CURSOR');
  }
});

test('R3 synthetic single-record switch keeps file identity while changing only its path', async (t) => {
  const accountKey = 'r3-local-fixture';
  const h = await harness(t, { accountKey,
    ledger: { confirmed: true, highWater: 0n, issued: new Set() } });
  const original = { path: `${SCOPE}Demo/S01E013.mkv`, isDirectory: false, fileId: '42',
    byteSize: '42', modifiedAt: null, md5: null };
  const moved = { ...original, path: `${SCOPE}Demo/S01E013-renamed.mkv` };
  const resolved = (row) => ({ path: row.path, status: 'resolved', accountKey,
    fileId: row.fileId, byteSize: row.byteSize, md5: row.md5 });
  assert.equal(h.publishFull([original]), '1');
  h.setCurrent([original]);
  assert.deepEqual((await h.resolve('1', [original.path])).body.results, [resolved(original)]);

  assert.equal(h.publishFull([moved]), '2');
  h.setCurrent([moved]);
  assert.equal((await h.request(latest)).body.snapshotVersion, '2');
  assert.deepEqual((await h.request(items('1'))).body.items, [original]);
  assert.deepEqual((await h.request(items('2'))).body.items, [moved]);
  assert.deepEqual((await h.resolve('2', [moved.path])).body.results, [resolved(moved)]);
  assert.deepEqual((await h.resolve('1', [original.path])).body.results,
    [{ path: original.path, status: 'not_found' }]);
});

test('skipping a version exposes only this publication coverage and no deletion assertion', async (t) => {
  const h = await harness(t);
  const rows = fixtureRows();
  const v1 = h.publishFull(rows);
  const oldPage = await h.request(`${items(v1)}?limit=500`);
  const current = rows.filter((row) => row.path !== pathFor(1));
  const skipped = h.publish({ items: current,
    coverage: { kind: 'partial', prefixes: [], paths: [pathFor(1)] } });
  const coverage = { kind: 'partial', prefixes: [`${SCOPE}Other/`], paths: [pathFor(200)] };
  const next = h.publish({ items: current, coverage });
  h.setCurrent(current);
  assert.equal(BigInt(next) - BigInt(skipped), 1n);
  assert.equal(BigInt(next) - BigInt(v1), 2n);
  assert.equal((await h.request(latest)).body.snapshotVersion, next);
  assert.deepEqual((await h.request(latest)).body.coverage, coverage);
  const page = (await h.request(`${items(next)}?limit=500`)).body;
  assert.deepEqual(page, { snapshotVersion: next, items: current, nextCursor: null });
  assert(oldPage.body.items.some((row) => row.path === pathFor(1)));
  assert.deepEqual((await h.resolve(v1, [pathFor(1)])).body,
    { snapshotVersion: v1, results: [{ path: pathFor(1), status: 'not_found' }] });
  h.publish({ items: current, coverage: { kind: 'unknown' } });
  assert.deepEqual((await h.request(latest)).body.coverage, { kind: 'unknown' });
});

test('retention counts from replacement, expired pages and resolves require a fresh pull', async (t) => {
  let clock = Date.UTC(2026, 0, 1);
  const h = await harness(t, { now: () => clock });
  const v1 = h.publishFull();
  const { nextCursor } = (await h.request(items(v1))).body;
  const oldNext = `${items(v1)}?cursor=${nextCursor}`;
  clock += 5 * RETENTION_MS;
  assert.equal((await h.request(oldNext)).status, 200);
  const v2 = h.publishFull();
  clock += RETENTION_MS - 1;
  assert.equal((await h.request(oldNext)).status, 200);
  clock += 1;
  error(await h.request(oldNext), 410, 'SNAPSHOT_EXPIRED');
  error(await h.resolve(v1, [pathFor(1)]), 410, 'SNAPSHOT_EXPIRED');
  clock += 5 * RETENTION_MS;
  const head = (await h.request(latest)).body;
  assert.equal(head.snapshotVersion, v2);
  const first = await h.request(items(head.snapshotVersion));
  assert.equal(first.status, 200);
  assert.equal(first.body.items[0].path, parent);
  assert.notEqual(first.body.nextCursor, nextCursor);
});

test('resolution verifies identity and evidence and reads each parent once per request', async (t) => {
  const h = await harness(t);
  const rows = fixtureRows();
  const version = h.publishFull(rows);
  const current = rows.filter((row) => row.path !== pathFor(2)).map((row) => {
    if (row.path === pathFor(3) || row.path === legacy) return { ...row, fileId: '9007199254749000' };
    if (row.path === pathFor(4)) return { ...row, byteSize: '9' };
    return row;
  });
  h.setCurrent(current);
  const paths = [pathFor(205), pathFor(2), pathFor(3), legacy, pathFor(4), pathFor(205), pathFor(999)];
  const resolved = { path: pathFor(205), status: 'resolved', accountKey: ACCOUNT,
    fileId: '9007199254742204', byteSize: '9007199254740995', md5: rows[205].md5 };
  const response = await h.resolve(version, paths);
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { snapshotVersion: version, results: [
    resolved, { path: pathFor(2), status: 'not_found' },
    ...[pathFor(3), legacy, pathFor(4)].map((path) => ({ path, status: 'snapshot_mismatch' })),
    resolved, { path: pathFor(999), status: 'snapshot_mismatch' },
  ] });
  assert.equal(h.reads.get(parent), 3);
  assert.equal(h.reads.get(SCOPE.slice(0, -1)), 1);

  h.reads.clear();
  h.setFaultPage(parent, 2);
  assert.deepEqual((await h.resolve(version, [pathFor(1), pathFor(2), pathFor(205), legacy])).body.results, [
    ...[1, 2, 205].map((episode) => ({ path: pathFor(episode), status: 'temporary_failure' })),
    { path: legacy, status: 'snapshot_mismatch' },
  ]);
  assert.equal(h.reads.get(parent), 2);
  h.setFaultPage(parent, null);
  const next = h.publishFull(current);
  assert.equal((await h.resolve(next, [pathFor(3)])).body.results[0].fileId, '9007199254749000');
});

test('auth, scope, snapshot existence and request bounds use contract errors', async (t) => {
  const h = await harness(t);
  for (const auth of [null, 'wrong']) error(await h.request(latest, { auth }), 401, 'UNAUTHORIZED');
  error(await h.request(latest), 503, 'SNAPSHOT_NOT_READY');
  error(await h.request(items(FIRST_VERSION)), 503, 'SNAPSHOT_NOT_READY');
  error(await h.resolve(FIRST_VERSION, [pathFor(1)]), 503, 'SNAPSHOT_NOT_READY');
  const v = h.publishFull();
  h.setCurrent(fixtureRows());
  const unknown = String(BigInt(v) - 1n);
  error(await h.request(items(unknown)), 400, 'INVALID_REQUEST');
  error(await h.resolve(unknown, [pathFor(1)]), 400, 'INVALID_REQUEST');
  for (const query of ['?limit=501', '?limit=0', '?limit=1.1', '?limit=2&limit=1', '?other=1']) {
    error(await h.request(items(v) + query), 400, 'INVALID_REQUEST');
  }
  for (const query of ['?cursor=', '?cursor=bogus', '?cursor=a&cursor=b']) {
    error(await h.request(items(v) + query), 400, 'INVALID_CURSOR');
  }
  error(await h.request(items('0')), 400, 'INVALID_REQUEST');
  error(await h.request('/resolve', { method: 'POST', body: '{' }), 400, 'INVALID_REQUEST');
  error(await h.resolve(v, [pathFor(1), '/123pan/tv-other/S01E001.mkv']), 403, 'SCOPE_FORBIDDEN');
  assert.equal(h.reads.size, 0);
  for (const body of [null, [], { snapshotVersion: Number(v), paths: [pathFor(1)] },
    { snapshotVersion: v, paths: [] }, { snapshotVersion: v, paths: '/file' },
    { snapshotVersion: v, paths: [`${SCOPE}../else.mkv`] },
    { snapshotVersion: v, paths: [`${SCOPE}/else.mkv`] },
    { snapshotVersion: v, paths: [false] },
    { snapshotVersion: v, paths: Array(101).fill(pathFor(1)) }]) {
    error(await h.post(body), 400, 'INVALID_REQUEST');
  }
  const bounded = await h.resolve(v, Array(100).fill(pathFor(1)));
  assert.equal(bounded.status, 200);
  assert.equal(bounded.body.results.length, 100);
  assert.equal(h.reads.get(parent), 3);
});

test('restored snapshot store uses independent high water and stalls when unconfirmed', async (t) => {
  const ledger = { confirmed: true, highWater: BigInt(FIRST_VERSION) - 1n, issued: new Set() };
  const h = await harness(t, { ledger });
  const checkpoint = h.publishFull();
  const previouslyIssued = h.publishFull();
  h.restore(checkpoint);
  error(await h.request(latest), 503, 'SNAPSHOT_NOT_READY');
  assert.equal((await h.request(items(checkpoint))).status, 200);
  error(await h.request(items(previouslyIssued)), 410, 'SNAPSHOT_EXPIRED');
  ledger.confirmed = false;
  assert.equal(h.publishFull(), null);
  error(await h.request(latest), 503, 'SNAPSHOT_NOT_READY');
  assert.equal(ledger.highWater, BigInt(previouslyIssued));
  ledger.confirmed = true;
  error(await h.request(latest), 503, 'SNAPSHOT_NOT_READY');
  const resumed = h.publishFull();
  assert.equal(resumed, String(BigInt(previouslyIssued) + 1n));
  assert.equal((await h.request(latest)).body.snapshotVersion, resumed);
});

test('CLI starts deterministic fixtures on loopback using only the token file', { timeout: 10000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'mdo-pan123-tv-mock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tokenFile = join(dir, 'token');
  await writeFile(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
  const script = fileURLToPath(new URL('./mdo-pan123-tv-mock.mjs', import.meta.url));
  for (const scene of ['ready', 'expired', 'not-ready', 'rate-limited', 'resolve-mixed']) {
    await t.test(scene, async (t) => {
      const child = spawn(process.execPath, [script, '--port', '0', '--scenario', scene], {
        cwd: dir, env: { WDM_MDO_TV_SYNC_TOKEN_FILE: tokenFile }, stdio: ['ignore', 'pipe', 'inherit'],
      });
      const exited = once(child, 'exit');
      t.after(async () => { child.kill(); await exited; });
      const line = await Promise.race([
        once(child.stdout, 'data').then(([chunk]) => String(chunk).trim()),
        exited.then(([code]) => { throw new Error(`Mock exited before listening: ${code}`); }),
      ]);
      const [base] = line.split(' ');
      assert.match(base, /^http:\/\/127\.0\.0\.1:\d+\//);
      assert(!line.includes(TOKEN));
      const h = client(base);
      const head = await h.request(latest);
      if (scene === 'ready') {
        assert.equal(head.body.snapshotVersion, FIRST_VERSION);
        const result = await h.resolve(FIRST_VERSION, [pathFor(205), legacy]);
        assert.deepEqual(result.body.results.map(({ status }) => status), ['resolved', 'snapshot_mismatch']);
        const unchanged = await h.resolve(FIRST_VERSION, [pathFor(2), pathFor(3)]);
        assert.deepEqual(unchanged.body.results.map(({ status }) => status), ['resolved', 'resolved']);
      } else if (scene === 'resolve-mixed') {
        assert.equal(head.status, 200);
        assert.equal(head.body.snapshotVersion, FIRST_VERSION);
        const paths = [pathFor(205), pathFor(2), `${SCOPE}Fault/Probe.mkv`, pathFor(3)];
        const snapshot = await h.request(`${items(FIRST_VERSION)}?limit=500`);
        assert(paths.every((path) => snapshot.body.items.some((row) => row.path === path && row.fileId)));
        const result = await h.resolve(FIRST_VERSION, paths);
        assert.equal(result.status, 200);
        assert.deepEqual(result.body, { snapshotVersion: FIRST_VERSION, results: [
          { path: paths[0], status: 'resolved', accountKey: ACCOUNT, fileId: '9007199254742204',
            byteSize: '9007199254740995', md5: '0123456789abcdef0123456789abcdef' },
          { path: paths[1], status: 'not_found' },
          { path: paths[2], status: 'temporary_failure' },
          { path: paths[3], status: 'snapshot_mismatch' },
        ] });
      } else if (scene === 'expired') {
        assert.equal(head.body.snapshotVersion, '9007199254740994');
        error(await h.request(items(FIRST_VERSION)), 410, 'SNAPSHOT_EXPIRED');
        assert.equal((await h.request(items(head.body.snapshotVersion))).status, 200);
      } else if (scene === 'not-ready') {
        error(head, 503, 'SNAPSHOT_NOT_READY');
      } else {
        for (const response of [head, await h.request(items(FIRST_VERSION)), await h.resolve(FIRST_VERSION, [pathFor(1)])]) {
          error(response, 429, 'RATE_LIMITED');
          assert.equal(response.headers.get('retry-after'), '5');
        }
      }
    });
  }
});
