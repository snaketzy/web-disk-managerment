import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, createHmac } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const secret = 'fixture-signing-key'
const bearer = 'Bearer fixture-isolation-token'
const client = 'fixture-123-client'
const cdn = 'https://fixture.cdn.123clouddisk.com/private-fixture'
const ids = ['1'.repeat(19), '2'.repeat(20), '3'.repeat(32), '4'.repeat(33), '5']
const samples = ids.map((fileId, i) => ({
  fileId, episodeId: String(i + 1), bindingRevision: `opaque/rev-${i}`, accountKey: 'fixture',
  targetKey: 'private-fixture', relativePath: `series-1/ep-${i + 1}.strm`,
}))
const uuid = i => `550e8400-e29b-41d4-a716-44665544000${i}`

// Stub the child process's upstream transport; all parent API calls use a real loopback listener.
const preload = `data:text/javascript,${encodeURIComponent(`
  import assert from 'node:assert/strict'
  import fs from 'node:fs'
  import { syncBuiltinESMExports } from 'node:module'
  if (process.env.FIXTURE_KILL_AFTER_LINK === '1') {
    const link = fs.linkSync;
    fs.linkSync = (...args) => {
      link(...args)
      process.kill(process.pid, 'SIGKILL')
    }
    syncBuiltinESMExports()
  }
  globalThis.fetch = async (input, init) => {
    const url = new URL(input)
    if (url.href === 'https://open-api.123pan.com/api/v1/access_token') {
      assert.equal(JSON.parse(init.body).clientID, ${JSON.stringify(client)})
      return Response.json({ code: 0, data: { accessToken: 'fixture-upstream-token' } })
    }
    if (url.origin === 'https://open-api.123pan.com' && url.pathname === '/api/v1/direct-link/url') {
      const id = url.searchParams.get('fileID')
      process.send?.({ fileId: id })
      if (id === '5') return Response.json({ code: 0, data: { url: ${JSON.stringify(cdn + '\t')} } })
      assert.equal(id, ${JSON.stringify(ids[0])})
      return Response.json({ code: 0, data: { url: ${JSON.stringify(cdn)} } })
    }
    if (url.href === ${JSON.stringify(cdn)}) {
      assert.equal(init.headers.Range, 'bytes=0-0')
      assert.equal(init.redirect, 'manual')
      process.send?.({ range: true })
      return new Response(Uint8Array.of(1), { status: 206, headers: { 'Content-Range': 'bytes 0-0/100' } })
    }
    throw new Error('unexpected external request rejected by fixture')
  }
`)}`

async function waitFor(fn) {
  for (let i = 0; i < 150; i++) {
    const value = await fn()
    if (value) return value
    await delay(20)
  }
  throw new Error('fixture did not reach expected state')
}

async function fixture(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wdm-t9-integration-'))
  const root = join(dir, 'private')
  const state = join(dir, 'state')
  mkdirSync(root, { mode: 0o700 })
  mkdirSync(state, { mode: 0o700 })
  writeFileSync(join(dir, 'token'), `${bearer.slice(7)}\n`, { mode: 0o600 })
  const reservation = createServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const port = reservation.address().port
  await new Promise(resolve => reservation.close(resolve))
  const db = join(state, 'jobs.sqlite')
  const children = []
  t.after(async () => {
    for (const { proc, exited } of children) {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
      await exited
    }
    rmSync(dir, { recursive: true, force: true })
  })
  function start(extra = {}) {
    const proc = spawn(process.execPath, ['--import', preload, fileURLToPath(new URL('./index.mjs', import.meta.url))], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        NODE_ENV: 'test', PORT: '0', OPENLIST_URL: 'http://127.0.0.1:1',
        // The existing T-8 test switch prevents loading repository .env files without enabling T-8.
        WDM_MDO_TV_SYNC_TEST_123_URL: 'http://127.0.0.1:1',
        WDM_HOT_DB_PATH: join(state, 'hot.sqlite'), FILE_LOCATION_DB_FILE: join(state, 'location.sqlite'),
        PAN123_PLAYBACK_DB_FILE: join(state, 'playback.sqlite'), PAN123_PLAYBACK_CACHE_FILE: join(state, 'legacy.json'),
        PAN123_CLIENT_ID: client, PAN123_CLIENT_SECRET: 'fixture-private-client-secret',
        STRM_SIGN_SECRET: secret, STRM_FILE_ID_ORIGIN: 'https://playback.fixture.invalid',
        WDM_MDO_STRM_ENABLED: '1', WDM_MDO_STRM_PORT: String(port), WDM_MDO_STRM_DB_FILE: db,
        WDM_MDO_STRM_TOKEN_FILE: join(dir, 'token'), WDM_MDO_STRM_TARGET_ROOT: root,
        WDM_MDO_STRM_ACCOUNT_KEY: 'fixture', WDM_MDO_STRM_TARGET_KEY: 'private-fixture',
        WDM_MDO_STRM_PLAYBACK_CLIENT_ID_SHA256: createHash('sha256').update(client).digest('hex'),
        WDM_MDO_STRM_APPROVED_SAMPLES: JSON.stringify(samples.filter((_, i) => i !== 3)
          .map(({ fileId, relativePath }) => ({ fileId, relativePath }))),
        ...extra,
      },
    })
    const instance = { proc, exited: once(proc, 'exit'), output: '', messages: [] }
    for (const stream of [proc.stdout, proc.stderr]) stream.on('data', chunk => { instance.output += chunk })
    proc.on('message', message => instance.messages.push(message))
    children.push(instance)
    return { ...instance, publicPort: () => waitFor(() =>
      Number(/\[web-disk-managerment\] server on http:\/\/127\.0\.0\.1:(\d+)/.exec(instance.output)?.[1])),
    output: () => instance.output }
  }
  async function request(i, body) {
    const res = await fetch(`http://127.0.0.1:${port}/api/internal/mdo/strm/v1/jobs/${uuid(i)}`, {
      method: body === undefined ? 'GET' : 'PUT', headers: { Authorization: bearer },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return [res.status, await res.json()]
  }
  return { start, request, root, db, port }
}

test('default-off index does not listen or touch T-9 state', { timeout: 15000 }, async t => {
  const f = await fixture(t)
  const child = f.start({ WDM_MDO_STRM_ENABLED: '', WDM_MDO_STRM_TOKEN_FILE: '/does-not-exist' })
  const port = await child.publicPort()
  await assert.rejects(f.request(0), /fetch failed/)
  assert.equal(existsSync(f.db), false)
  assert.deepEqual(readdirSync(f.root), [])
  const res = await fetch(`http://127.0.0.1:${port}/api/stream/pan123/${ids[0]}`)
  assert.equal(res.status, 403)
  assert.deepEqual(child.messages, [])
})

test('account identity or unsafe origin prevents T-9 startup before listening', { timeout: 15000 }, async t => {
  const f = await fixture(t)
  for (const env of [
    { WDM_MDO_STRM_PLAYBACK_CLIENT_ID_SHA256: '0'.repeat(64) },
    { STRM_FILE_ID_ORIGIN: 'https://playback.fixtu\tre.invalid' },
  ]) {
    const child = f.start(env)
    assert.deepEqual(await child.exited, [1, null])
    assert.match(child.output(), /Cannot start private T-9 service/)
    assert.doesNotMatch(child.output(), /fixture-private-client-secret|fixture-isolation-token|fixture-signing-key/)
    await assert.rejects(f.request(0), /fetch failed/)
  }
})

test('loopback T-9 recovers after SIGKILL and preserves the existing ID playback contract', { timeout: 15000 }, async t => {
  const f = await fixture(t)
  const child = f.start({ FIXTURE_KILL_AFTER_LINK: '1' })
  await child.publicPort()
  const terminal = i => waitFor(async () => {
    const [, receipt] = await f.request(i)
    return ['failed', 'succeeded'].includes(receipt.state) && receipt
  })
  const failures = new Map()
  for (const i of [1, 2, 4]) {
    assert.equal((await f.request(i, samples[i]))[0], 202)
    const failure = await terminal(i)
    assert.equal(failure.fileId, ids[i])
    assert.deepEqual([failure.state, failure.errorCode, failure.retryable, failure.artifact],
      ['failed', 'SOURCE_UNAVAILABLE', false, undefined])
    assert.equal(existsSync(join(f.root, samples[i].relativePath)), false)
    failures.set(i, failure)
  }
  assert.deepEqual(await f.request(3, samples[3]), [400, { errorCode: 'INVALID_REQUEST' }])
  assert.deepEqual(await f.request(3), [404, { errorCode: 'NOT_FOUND' }])
  assert.deepEqual(child.messages, [{ fileId: ids[4] }])
  assert.equal((await f.request(0, samples[0]))[0], 202)
  assert.deepEqual(await child.exited, [null, 'SIGKILL'])
  const restart = f.start()
  const port = await restart.publicPort()
  const done = await terminal(0)
  assert.equal(done.artifact.disposition, 'recovered')
  assert.deepEqual(await f.request(0, samples[0]), [200, done])
  for (const [i, failure] of failures) {
    assert.deepEqual(await f.request(i), [200, failure])
    assert.deepEqual(await f.request(i, samples[i]), [200, failure])
  }
  assert.deepEqual(restart.messages, [])
  assert.deepEqual(readdirSync(join(f.root, 'series-1')), ['ep-1.strm'])
  const sign = createHmac('sha256', secret).update(`pan123:file:${ids[0]}`).digest('hex')
  const path = `/api/stream/pan123/${ids[0]}?sign=${sign}`
  assert.equal(readFileSync(join(f.root, samples[0].relativePath), 'utf8'), `https://playback.fixture.invalid${path}\n`)
  assert.equal(readFileSync(f.db).includes(Buffer.from(sign)), false)
  const playback = await fetch(`http://127.0.0.1:${port}${path}`, { redirect: 'manual' })
  assert.equal(playback.status, 302)
  assert.equal(playback.headers.get('location'), cdn)
  for (const i of [1, 2, 3]) {
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stream/pan123/${ids[i]}`)).status, 400)
  }
  restart.proc.kill('SIGTERM')
  assert.deepEqual(await restart.exited, [0, null])
  await assert.rejects(f.request(0), /fetch failed/)
})
