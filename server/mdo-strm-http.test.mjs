import assert from 'node:assert/strict'
import { once } from 'node:events'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createStrmHttpServer, readStrmConfig } from './mdo-strm-http.mjs'

const id = '550e8400-e29b-41d4-a716-446655440000'
const auth = 'Bearer test-secret'
const body = {
  episodeId: '42', bindingRevision: 'opaque / revision', accountKey: 'test', fileId: '12345678901234567890123456789012',
  targetKey: 'private', relativePath: 'series-4294967295/ep-42.strm',
}
const prefix = '/api/internal/mdo/strm/v1/jobs/'

function configFixture(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wdm-http-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const token = join(dir, 'bearer')
  const root = join(dir, 'target')
  const dbPath = join(dir, 'state', 'jobs.sqlite')
  mkdirSync(root, { mode: 0o700 })
  mkdirSync(join(dir, 'state'), { mode: 0o700 })
  writeFileSync(token, 'test-secret\n', { mode: 0o600 })
  return { dir, token, env: {
    WDM_MDO_STRM_ENABLED: '1', WDM_MDO_STRM_TOKEN_FILE: token,
    WDM_MDO_STRM_DB_FILE: dbPath, WDM_MDO_STRM_TARGET_ROOT: root,
    WDM_MDO_STRM_ACCOUNT_KEY: body.accountKey, WDM_MDO_STRM_TARGET_KEY: body.targetKey,
    WDM_MDO_STRM_APPROVED_SAMPLES: JSON.stringify([{ fileId: body.fileId, relativePath: body.relativePath }]),
  } }
}

async function httpFixture(t) {
  const { env } = configFixture(t)
  let stored
  let submits = 0
  const config = readStrmConfig(env)
  const server = createStrmHttpServer(config, {
    submit(jobId, payload) {
      if (!stored) {
        const errorCode = config.admit(payload)
        if (errorCode) return { status: 400, body: { errorCode } }
      }
      submits++
      if (payload.bindingRevision === 'fail') throw new Error(`upstream ${auth} ?sign=sensitive`)
      const result = { jobId, state: 'queued', episodeId: payload.episodeId, fileId: payload.fileId,
        accountKey: payload.accountKey, bindingRevision: payload.bindingRevision }
      if (!stored) {
        stored = result
        return { status: 202, body: stored }
      }
      return payload.bindingRevision === stored.bindingRevision
        ? { status: 200, body: stored } : { status: 409, body: { errorCode: 'JOB_CONFLICT' } }
    },
    get(jobId) { return stored?.jobId === jobId ? stored : undefined },
  })
  server.listen(0)
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  assert.equal(server.address().address, '127.0.0.1')
  return { submits: () => submits, async request({ path = id, authorization = auth, payload } = {}) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${prefix}${path}`, {
      method: payload === undefined ? 'GET' : 'PUT',
      headers: authorization ? { Authorization: authorization } : {},
      body: payload === undefined ? undefined : JSON.stringify(payload),
    })
    assert.equal(res.headers.get('cache-control'), 'no-store')
    return [res.status, await res.json()]
  } }
}

test('only a private independent file configures the default-off listener', t => {
  const { env, token, dir } = configFixture(t)
  assert.equal(readStrmConfig({ ...env, WDM_MDO_STRM_ENABLED: '0', WDM_MDO_STRM_TOKEN_FILE: '/missing' }), null)
  assert.equal(readStrmConfig(env).token.toString(), auth)
  chmodSync(token, 0o644)
  assert.throws(() => readStrmConfig(env), /Invalid private T-9 configuration/)
  chmodSync(token, 0o600)
  const link = join(dir, 'link')
  symlinkSync(token, link)
  assert.throws(() => readStrmConfig({ ...env, WDM_MDO_STRM_TOKEN_FILE: link }), /Invalid private T-9 configuration/)
})

test('frozen HTTP statuses, replay and redacted acceptance failure', async t => {
  const { request } = await httpFixture(t)
  assert.deepEqual(await request({ authorization: '' }), [401, { errorCode: 'UNAUTHORIZED' }])
  assert.deepEqual(await request({ authorization: 'Bearer wrong' }), [401, { errorCode: 'UNAUTHORIZED' }])
  assert.deepEqual(await request(), [404, { errorCode: 'NOT_FOUND' }])
  const [status, queued] = await request({ payload: body })
  assert.equal(status, 202)
  assert.equal(queued.fileId, body.fileId)
  assert.deepEqual(await request(), [200, queued])
  assert.deepEqual(await request({ payload: Object.fromEntries(Object.entries(body).reverse()) }), [200, queued])
  assert.deepEqual(await request({ payload: { ...body, bindingRevision: 'changed' } }), [409, { errorCode: 'JOB_CONFLICT' }])
  assert.deepEqual(await request({ payload: { ...body, bindingRevision: 'fail' } }), [503, { errorCode: 'STORAGE_UNAVAILABLE' }])
})

test('IDs are strict strings and only the exact approved tuple reaches storage', async t => {
  const { request, submits } = await httpFixture(t)
  for (const suffix of ['\r', '\n', '\r\n', '\u2028']) {
    assert.deepEqual(await request({ path: `${id}${encodeURIComponent(suffix)}` }), [400, { errorCode: 'INVALID_REQUEST' }])
    for (const field of ['episodeId', 'fileId', 'relativePath']) {
      assert.deepEqual(await request({ payload: { ...body, [field]: body[field] + suffix } }), [400, { errorCode: 'INVALID_REQUEST' }])
    }
  }
  for (const changes of [
    { fileId: 42 }, { fileId: '1'.repeat(33) },
    { relativePath: 'series-4294967296/ep-42.strm' }, { relativePath: 'series-1/ep-43.strm' },
    { relativePath: 'series-01/ep-42.strm' }, { relativePath: '../ep-42.strm' }, { sourcePath: '/secret' },
    { url: 'https://fixture.invalid/?sign=hidden' },
  ]) {
    assert.deepEqual(await request({ payload: { ...body, ...changes } }), [400, { errorCode: 'INVALID_REQUEST' }])
  }
  for (const [changes, errorCode] of [
    [{ accountKey: 'wrong' }, 'ACCOUNT_UNSUPPORTED'], [{ targetKey: 'wrong' }, 'TARGET_UNSUPPORTED'],
    [{ fileId: '42' }, 'SAMPLE_UNAPPROVED'], [{ relativePath: 'series-1/ep-42.strm' }, 'SAMPLE_UNAPPROVED'],
  ]) {
    assert.deepEqual(await request({ payload: { ...body, ...changes } }), [400, { errorCode }])
  }
  assert.equal(submits(), 0)
})
