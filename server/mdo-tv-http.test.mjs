import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import { createTvHttpServer } from './mdo-tv-http.mjs';

const TOKEN = 'tv-test-only';
const SCOPE = '/123pan/tv/';
const BASE = '/api/internal/mdo/pan123-tv';
const VERSION = '9007199254740993';
const NEXT = '9007199254740994';
const ACCOUNT = 'test-123';
const MD5 = '0123456789abcdef0123456789abcdef';
const ERR = (code) => Object.assign(new Error('private upstream detail'), { code });
const item = (name, overrides = {}) => ({
  path: SCOPE + name, isDirectory: false, byteSize: '9007199254740995', modifiedAt: null,
  md5: MD5, fileId: '9007199254742204', ...overrides,
});

function fixture(rows = [], overrides = {}) {
  const states = new Map([[VERSION, rows]]);
  const expired = new Set();
  const pageCalls = [];
  const account = overrides.accountKey ?? ACCOUNT;
  let latestVersion = VERSION;
  function snapshot(version) {
    if (expired.has(version)) throw ERR('SNAPSHOT_EXPIRED');
    if (!states.has(version)) throw ERR(latestVersion ? 'INVALID_REQUEST' : 'SNAPSHOT_NOT_READY');
    return states.get(version);
  }
  const store = {
    latest: () => latestVersion === null ? null : ({
      accountKey: account, scope: SCOPE, snapshotVersion: latestVersion,
      updatedAt: '2026-01-01T00:00:00.000Z', coverage: latestVersion === VERSION ?
        { kind: 'full' } : { kind: 'partial', prefixes: [`${SCOPE}Demo/`], paths: [] },
      privateDetail: 'do not expose',
    }),
    items: (version, { after, limit }) => {
      pageCalls.push({ version, after, limit });
      return { items: snapshot(version).filter((row) => after === null || row.path > after).slice(0, limit) };
    },
    rows: (version, paths) => new Map(snapshot(version)
      .filter((row) => paths.includes(row.path)).map((row) => [row.path, row])),
  };
  return {
    store, pageCalls, expire: (version) => expired.add(version),
    publish: (version, entries) => { states.set(version, entries); latestVersion = version; },
    notReady: () => { latestVersion = null; },
    options: { token: TOKEN, accountKey: account, store, createReader: async () => async () => [], ...overrides },
  };
}

async function serve(t, options) {
  const server = createTvHttpServer(options);
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  server.listen(0);
  await once(server, 'listening');
  assert.equal(server.address().address, '127.0.0.1');
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    async call(path, { token = TOKEN, body, method = body === undefined ? 'GET' : 'POST' } = {}) {
      const headers = token === null ? {} : { Authorization: `Bearer ${token}` };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const res = await fetch(`http://127.0.0.1:${server.address().port}${BASE}${path}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: await res.json(), headers: res.headers };
    },
  };
}

function error(response, status, code) {
  assert.equal(response.status, status);
  assert.deepEqual(response.body, { code });
}

test('factory accepts only loopback TCP listener forms', async () => {
  const server = createTvHttpServer(fixture().options);
  assert.throws(() => server.listen(0, '0.0.0.0'), /127\.0\.0\.1/);
  assert.throws(() => server.listen({ port: 0, host: '::' }), /127\.0\.0\.1/);
  assert.throws(() => server.listen('/tmp/mdo-tv-http.test.sock'), /127\.0\.0\.1/);
  assert.throws(() => server.listen({ fd: 3, port: 0 }), /127\.0\.0\.1/);
  await new Promise((resolve) => server.listen({ port: 0, host: '127.0.0.1' }, resolve));
  assert.equal(server.address().address, '127.0.0.1');
  await new Promise((resolve) => server.close(resolve));
});

test('latest uses dedicated Bearer and only exposes read-only routes and public fields', async (t) => {
  const { call } = await serve(t, fixture().options);
  const unauthorized = await call('/snapshots/latest', { token: null });
  error(unauthorized, 401, 'UNAUTHORIZED');
  assert.equal(unauthorized.headers.get('www-authenticate'), 'Bearer');
  error(await call('/snapshots/latest', { token: 'wrong' }), 401, 'UNAUTHORIZED');
  error(await call('/snapshots/latest', { method: 'PUT' }), 404, 'NOT_FOUND');
  error(await call('/resolve'), 404, 'NOT_FOUND');
  error(await call('/snapshots/latest?scope=other'), 400, 'INVALID_REQUEST');
  const latest = await call('/snapshots/latest');
  assert.equal(latest.status, 200);
  assert.equal(latest.headers.get('cache-control'), 'no-store');
  assert.deepEqual(latest.body, {
    accountKey: ACCOUNT, scope: SCOPE, snapshotVersion: VERSION,
    updatedAt: '2026-01-01T00:00:00.000Z', coverage: { kind: 'full' },
  });
});

test('keyset pagination uses limit plus one and signed account/scope/version cursors', async (t) => {
  const entries = Array.from({ length: 207 }, (_, n) => item(`Demo/${String(n).padStart(3, '0')}.mkv`));
  const f = fixture(entries.map((entry) => ({ ...entry, secret: 'do not expose' })));
  const { call } = await serve(t, f.options);
  const first = await call(`/snapshots/${VERSION}/items`);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.items, entries.slice(0, 200));
  const { nextCursor } = first.body;
  assert.ok(nextCursor);
  f.publish(NEXT, [item('Demo/New.mkv')]);
  assert.deepEqual((await call('/snapshots/latest')).body.coverage,
    { kind: 'partial', prefixes: [`${SCOPE}Demo/`], paths: [] });
  const second = await call(`/snapshots/${VERSION}/items?cursor=${nextCursor}`);
  assert.deepEqual(second.body, { snapshotVersion: VERSION, items: entries.slice(200), nextCursor: null });
  const max = await call(`/snapshots/${VERSION}/items?limit=500`);
  assert.equal(max.body.nextCursor, null);
  assert.deepEqual(f.pageCalls, [
    { version: VERSION, after: null, limit: 201 },
    { version: VERSION, after: entries[199].path, limit: 201 },
    { version: VERSION, after: null, limit: 501 },
  ]);
  const wrongSignature = nextCursor.slice(0, -1) + (nextCursor.endsWith('a') ? 'b' : 'a');
  for (const path of [
    `/snapshots/${NEXT}/items?cursor=${nextCursor}`,
    `/snapshots/${VERSION}/items?cursor=${wrongSignature}`,
    `/snapshots/${VERSION}/items?cursor=${nextCursor}&cursor=${nextCursor}`,
  ]) error(await call(path), 400, 'INVALID_CURSOR');
  const other = await serve(t, fixture(entries, { accountKey: 'different-account' }).options);
  error(await other.call(`/snapshots/${VERSION}/items?cursor=${nextCursor}`), 400, 'INVALID_CURSOR');
});

test('resolve caches complete directories per request and returns all four item statuses', async (t) => {
  const good = item('Demo/204.mkv');
  const gone = item('Demo/Gone.mkv');
  const replaced = item('Demo/Replaced.mkv');
  const legacy = item('Demo/Legacy.mkv', { fileId: null });
  const badSize = item('Demo/Size.mkv');
  const badHash = item('Demo/Hash.mkv');
  const foreign = item('Demo/Foreign.mkv');
  const fault = item('Broken/01.mkv');
  const fault2 = item('Broken/02.mkv');
  const absentDir = item('Absent/01.mkv');
  const notInSnapshot = item('Demo/NotInSnapshot.mkv');
  const reads = [];
  let factories = 0;
  const entries = [good, gone, replaced, legacy, badSize, badHash, foreign, fault, fault2, absentDir];
  const f = fixture(entries, {
    createReader: async () => {
      factories++;
      return async (parent) => {
        reads.push(parent);
        if (parent === `${SCOPE}Broken`) throw ERR('INCOMPLETE_DIRECTORY');
        if (parent === `${SCOPE}Absent`) return [];
        return [
          ...Array.from({ length: 204 }, (_, n) => item(`Demo/${n}.mkv`)),
          { ...good, md5: MD5.toUpperCase() }, { ...replaced, fileId: '9007199254742205' },
          { ...badSize, byteSize: null }, { ...badHash, md5: 'f'.repeat(32) },
          { ...legacy, fileId: good.fileId }, { ...foreign, accountKey: 'another' },
        ];
      };
    },
  });
  const { call } = await serve(t, f.options);
  const check = (row, status) => ({ path: row.path, status });
  const paths = [...entries, notInSnapshot, good].map(({ path }) => path);
  const response = await call('/resolve', { body: { snapshotVersion: VERSION, paths } });
  const resolved = {
    ...check(good, 'resolved'), accountKey: ACCOUNT, fileId: good.fileId,
    byteSize: good.byteSize, md5: MD5.toUpperCase(),
  };
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { snapshotVersion: VERSION, results: [
    resolved, check(gone, 'not_found'), check(replaced, 'snapshot_mismatch'),
    check(legacy, 'snapshot_mismatch'), check(badSize, 'snapshot_mismatch'),
    check(badHash, 'snapshot_mismatch'), check(foreign, 'snapshot_mismatch'),
    check(fault, 'temporary_failure'), check(fault2, 'temporary_failure'),
    check(absentDir, 'not_found'), check(notInSnapshot, 'snapshot_mismatch'), resolved,
  ] });
  assert.deepEqual(reads, [`${SCOPE}Demo`, `${SCOPE}Broken`, `${SCOPE}Absent`]);
  assert.equal(factories, 1);
  assert.equal((await call('/resolve', { body: { snapshotVersion: VERSION, paths: [good.path] } }))
    .body.results[0].status, 'resolved');
  assert.equal(factories, 2);
  assert.equal(reads.at(-1), `${SCOPE}Demo`);
});

test('resolve does not bind across configured accounts or treat invalid listings as absence', async (t) => {
  const row = item('Demo/01.mkv', { accountKey: ACCOUNT });
  let reads = 0;
  const f = fixture([row], { createReader: () => async () => {
    reads++;
    return [item('Different/02.mkv')];
  } });
  const body = { snapshotVersion: VERSION, paths: [row.path] };
  const otherAccount = await serve(t, { ...f.options, accountKey: 'other-configured-account' });
  assert.deepEqual((await otherAccount.call('/resolve', { body })).body.results,
    [{ path: row.path, status: 'snapshot_mismatch' }]);
  error(await otherAccount.call('/snapshots/latest'), 503, 'SNAPSHOT_NOT_READY');
  assert.equal(reads, 0);
  const sameAccount = await serve(t, f.options);
  assert.deepEqual((await sameAccount.call('/resolve', { body })).body.results,
    [{ path: row.path, status: 'temporary_failure' }]);
  const failing = await serve(t, { ...f.options, createReader: async () => { throw ERR('FAIL'); } });
  assert.deepEqual((await failing.call('/resolve', { body })).body.results,
    [{ path: row.path, status: 'temporary_failure' }]);
});

test('validated requests honor 400/403, retention and snapshot readiness envelopes', async (t) => {
  const row = item('Demo/01.mkv');
  const f = fixture([row]);
  const { call } = await serve(t, f.options);
  const resolve = (paths, snapshotVersion = VERSION) => call('/resolve', { body: { snapshotVersion, paths } });
  for (const path of [
    `/snapshots/${VERSION}/items?limit=501`, `/snapshots/${VERSION}/items?limit=1&limit=2`,
    `/snapshots/${VERSION}/items?scope=other`, '/snapshots/0001/items', `/snapshots/${NEXT}/items`,
  ]) error(await call(path), 400, 'INVALID_REQUEST');
  error(await resolve(['/123pan/movies/probe.mkv']), 403, 'SCOPE_FORBIDDEN');
  error(await resolve([`${SCOPE}../probe.mkv`]), 400, 'INVALID_REQUEST');
  error(await resolve([`${SCOPE}Demo/`]), 400, 'INVALID_REQUEST');
  error(await resolve([row.path], 1), 400, 'INVALID_REQUEST');
  error(await resolve(Array(101).fill(row.path)), 400, 'INVALID_REQUEST');
  assert.equal((await resolve(Array(100).fill(row.path))).body.results.length, 100);
  f.publish(NEXT, []);
  f.expire(VERSION);
  error(await call(`/snapshots/${VERSION}/items`), 410, 'SNAPSHOT_EXPIRED');
  error(await resolve([row.path]), 410, 'SNAPSHOT_EXPIRED');
  f.notReady();
  error(await call('/snapshots/latest'), 503, 'SNAPSHOT_NOT_READY');
  error(await call(`/snapshots/${VERSION}/items`), 410, 'SNAPSHOT_EXPIRED');
  error(await resolve([row.path]), 410, 'SNAPSHOT_EXPIRED');
  error(await call('/snapshots/999/items'), 503, 'SNAPSHOT_NOT_READY');
  error(await resolve([row.path], '999'), 503, 'SNAPSHOT_NOT_READY');
  assert.equal((await call(`/snapshots/${NEXT}/items`)).status, 200);
  const fallback = await serve(t, { ...f.options, accountKey: undefined });
  error(await fallback.call(`/snapshots/${VERSION}/items`), 503, 'SNAPSHOT_NOT_READY');
});

test('bounds declared and chunked bodies and scrubs unexpected store errors', async (t) => {
  const f = fixture();
  f.store.items = () => { throw ERR('PRIVATE_DATABASE_DETAIL'); };
  const { call, origin } = await serve(t, f.options);
  error(await call(`/snapshots/${VERSION}/items`), 500, 'INTERNAL_ERROR');
  error(await call('/resolve', { body: { paths: ['x'.repeat(1024 * 1024)], snapshotVersion: VERSION } }),
    400, 'INVALID_REQUEST');
  const chunked = await new Promise((resolve, reject) => {
    const req = request(`${origin}${BASE}/resolve`, {
      method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` },
    }, async (res) => {
      try {
        res.setEncoding('utf8');
        let raw = '';
        for await (const chunk of res) raw += chunk;
        resolve({ status: res.statusCode, body: JSON.parse(raw), headers: res.headers });
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
    req.write(Buffer.alloc(1024 * 1024, 0x20));
    req.end(' ');
  });
  error(chunked, 400, 'INVALID_REQUEST');
  assert.equal(chunked.headers.connection, 'close');
});

test('only authenticated contract requests consume rate budget, with Retry-After on 429', async (t) => {
  const f = fixture([], { rateLimit: { maxRequests: 1, windowMs: 5000 } });
  const { call } = await serve(t, f.options);
  error(await call('/snapshots/latest', { token: 'wrong' }), 401, 'UNAUTHORIZED');
  error(await call('/other'), 404, 'NOT_FOUND');
  assert.equal((await call('/snapshots/latest')).status, 200);
  const rejected = await call('/snapshots/latest');
  error(rejected, 429, 'RATE_LIMITED');
  assert.match(rejected.headers.get('retry-after'), /^[1-5]$/);
});
