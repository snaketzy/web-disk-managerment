import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyHkDestination, createHkTransferClient } from './hk-transfer-client.mjs';

const baseUrl = 'http://127.0.0.1:8471';
const token = 'synthetic-worker-token';
const payload = {
  id: 'job_1',
  mode: 'copy',
  src_dir: '/source',
  dst_dir: '/aliyun-hk',
  names: ['movie.mkv'],
};
const workerJob = {
  id: payload.id,
  state: 'running',
  message: 'worker message',
  processedBytes: 2,
  totalBytes: 5,
};
const reply = (fields) => Response.json({ code: 200, data: { ...workerJob, ...fields } });

test('classifies only the exact Hong Kong mount and its canonical descendants', () => {
  for (const path of ['/aliyun-hk', '/aliyun-hk/folder/sub folder', '/aliyun-hk/50% complete']) {
    assert.equal(classifyHkDestination(path), true, path);
  }
  for (const path of ['/', '/aliyun-hk-old', '/aliyun-hk2/file', '/other/aliyun-hk']) {
    assert.equal(classifyHkDestination(path), false, path);
  }
  for (const path of [
    null, '', 'aliyun-hk', '//aliyun-hk', '/aliyun-hk/', '/aliyun-hk//sub',
    '/other/../aliyun-hk', '/aliyun-hk/.', '/aliyun-hk\\sub', '/%61liyun-hk',
    '/other%252f..%252faliyun-hk', '/aliyun-hk%2Fsub', '/aliyun-hk?x',
    '/aliyun-hk#x', '/aliyun-hk /sub', '/aliyun-hk/\0name',
  ]) {
    assert.throws(() => classifyHkDestination(path), { code: 'HK_TRANSFER_INPUT' }, String(path));
  }
});

test('sends only the contract fields for copy and move; get and cancel use the same ID', async () => {
  const calls = [];
  const client = createHkTransferClient({ baseUrl: `${baseUrl}/`, token, fetchImpl: async (url, options) => {
    calls.push([url, options]);
    return reply();
  } });
  await client.start({ ...payload, credentials: 'secret', raw_url: 'https://example.test', stream: {} });
  const move = { ...payload, mode: 'move', dst_dir: '/aliyun-hk/folder' };
  await client.start(move);
  await client.get(payload.id);
  await client.cancel(payload.id);
  assert.deepEqual(calls.map(([url, opt]) => [url, opt.method, opt.body && JSON.parse(opt.body)]), [
    [`${baseUrl}/jobs`, 'POST', payload],
    [`${baseUrl}/jobs`, 'POST', move],
    [`${baseUrl}/jobs/job_1`, 'GET', undefined],
    [`${baseUrl}/jobs/job_1/cancel`, 'POST', undefined],
  ]);
  for (const [, opt] of calls) {
    assert.equal(opt.headers.Authorization, `Bearer ${token}`);
    assert.equal(opt.headers['Content-Type'], opt.body ? 'application/json' : undefined);
    assert.equal(opt.redirect, 'error');
    assert.ok(opt.signal instanceof AbortSignal);
  }
});

test('returns sanitized progress and partial-publish information', async () => {
  const client = createHkTransferClient({ baseUrl, token, fetchImpl: async () => reply({
    state: 'error',
    message: `Bearer ${token} https://cdn.example.test/private`,
    published: true,
    cancelable: false,
    files: ['movies/movie.mkv', 'https://cdn.example.test/private', token],
    undeleted: ['/source/movie.mkv', '../outside'],
    authorization: token,
    url: 'https://cdn.example.test/private',
  }) });
  assert.deepEqual(await client.get(payload.id), {
    id: payload.id,
    state: 'error',
    message: 'Hong Kong files were published; some source removals were not confirmed',
    processedBytes: 2,
    totalBytes: 5,
    published: true,
    cancelable: false,
    files: ['movies/movie.mkv'],
    undeleted: ['/source/movie.mkv'],
  });
});

test('shows a known rejection reason without forwarding upstream diagnostic text', async () => {
  const client = createHkTransferClient({ baseUrl, token, fetchImpl: async () => reply({
    state: 'error', reason: 'move_unsupported', message: `secret ${token}`,
  }) });
  const result = await client.get(payload.id);
  assert.match(result.message, /不支持按版本安全删除/);
  assert.equal(result.message.includes(token), false);
});

test('rejects missing or non-loopback configuration and unsafe inputs before fetch', async () => {
  const fetchImpl = () => assert.fail('must not fetch');
  for (const url of [
    undefined, 'https://worker.example.test', 'http://127.1', 'http://localhost',
    'http://127.0.0.1:99999', 'http://127.0.0.1:8471/path',
    'http://127.0.0.1@worker.example.test', 'http://127.0.0.1?x',
  ]) {
    assert.throws(() => createHkTransferClient({ baseUrl: url, token, fetchImpl }), { code: 'HK_TRANSFER_CONFIG' });
  }
  for (const missingToken of [undefined, '', ' ', 'token\nheader']) {
    assert.throws(() => createHkTransferClient({ baseUrl, token: missingToken, fetchImpl }), { code: 'HK_TRANSFER_CONFIG' });
  }
  const client = createHkTransferClient({ baseUrl: 'http://[::1]:8471', token, fetchImpl });
  for (const overrides of [
    { dst_dir: '/aliyun-hk-other' }, { src_dir: '/source/..' }, { src_dir: '/', mode: 'move' },
    { mode: 'link' }, { names: [] }, { names: ['folder/file'] }, { names: ['..'] }, { names: Array(1) },
  ]) {
    await assert.rejects(client.start({ ...payload, ...overrides }), { code: 'HK_TRANSFER_INPUT' });
  }
  await assert.rejects(client.get('../job'), { code: 'HK_TRANSFER_INPUT' });
  await assert.rejects(client.cancel('job%2fcancel'), { code: 'HK_TRANSFER_INPUT' });
});

test('reports only HTTP response statuses and never retries or falls back', async () => {
  for (const status of [401, 404, 409, 503, undefined]) {
    let attempts = 0;
    const client = createHkTransferClient({ baseUrl, token, fetchImpl: async () => {
      attempts++;
      if (status === undefined) throw Object.assign(new Error(token), { status: 500 });
      return new Response(token, { status });
    } });
    await assert.rejects(client.cancel(payload.id), (error) => {
      assert.equal(error.code, status ? 'HK_TRANSFER_HTTP' : 'HK_TRANSFER_TRANSPORT');
      assert.equal(error.status, status);
      assert.equal(error.message.includes(token), false);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(attempts, 1);
  }
});

test('rejects malformed or mismatched job responses without exposing their contents', async () => {
  for (const response of [
    new Response(token),
    Response.json({ code: 409, message: token }),
    reply({ id: 'another_job' }),
    reply({ state: 'queued' }),
    reply({ processedBytes: -1 }),
    reply({ totalBytes: '5' }),
    reply({ published: 'true' }),
    reply({ cancelable: null }),
    reply({ files: [{ url: 'https://cdn.example.test/private' }] }),
  ]) {
    const client = createHkTransferClient({ baseUrl, token, fetchImpl: async () => response });
    await assert.rejects(client.get(payload.id), (error) => {
      assert.equal(error.code, 'HK_TRANSFER_PROTOCOL');
      assert.equal(error.status, undefined);
      assert.equal(error.message.includes(token), false);
      return true;
    });
  }
});
