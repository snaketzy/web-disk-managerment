import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const client = 'fixture-client'
const token = 'fixture-strm-token'
const cdn = 'https://fixture.cdn.123clouddisk.com/video.mp4'
const job = {
  fileId: '42', episodeId: '1042', bindingRevision: 'fixture-revision',
  accountKey: 'fixture', targetKey: 'fixture', relativePath: 'series-24/ep-1042.strm',
}

// Block repository dotenv and all outbound transport in the child. Parent HTTP is real.
const preload = `data:text/javascript,${encodeURIComponent(`
  import dotenv from ${JSON.stringify(import.meta.resolve('dotenv'))}
  import { Server, Socket } from 'node:net'
  dotenv.config = () => ({ parsed: {} })
  const report = (event, value) => process.send({ event, value })
  report('environment', process.env.NODE_ENV)
  const listen = Server.prototype.listen
  Server.prototype.listen = function (...args) {
    report('listen')
    this.once('listening', () => report('address', this.address()))
    return listen.apply(this, args)
  }
  Socket.prototype.connect = function () {
    report('outbound-socket')
    throw new Error('fixture blocked outbound socket')
  }
  const setTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 10000) report('background-timeout', ms)
    return setTimeout(fn, ms, ...args)
  }
  const setInterval = globalThis.setInterval
  globalThis.setInterval = (...args) => {
    report('background-interval', args[1])
    return setInterval(...args)
  }
  globalThis.fetch = async input => {
    const url = new URL(input)
    report('fetch', url.origin + url.pathname)
    if (url.href === 'https://open-api.123pan.com/api/v1/access_token') {
      return Response.json({ code: 0, data: { accessToken: 'fixture-upstream-token' } })
    }
    if (url.href === 'https://open-api.123pan.com/api/v1/direct-link/url?fileID=42') {
      return Response.json({ code: 0, data: { url: ${JSON.stringify(cdn)} } })
    }
    if (url.href === ${JSON.stringify(cdn)}) {
      return new Response(Uint8Array.of(1), { status: 206, headers: { 'Content-Range': 'bytes 0-0/42' } })
    }
    throw new Error('fixture blocked unexpected upstream request')
  }
`)}`

async function fixture(t, overrides = {}) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'wdm-strm-startup-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'state'), { mode: 0o700 })
  mkdirSync(join(dir, 'artifacts'), { mode: 0o700 })
  writeFileSync(join(dir, 'token'), `${token}\n`, { mode: 0o600 })
  const reserve = async () => {
    const server = createServer()
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return server
  }
  const listeners = await Promise.all([reserve(), reserve()])
  const [port, mainPort] = listeners.map(server => server.address().port)
  await Promise.all(listeners.map(server => new Promise(resolve => server.close(resolve))))
  const proc = spawn(process.execPath, ['--import', preload, fileURLToPath(new URL('./index.mjs', import.meta.url))], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      NODE_ENV: 'production', PORT: String(mainPort), OPENLIST_URL: 'http://127.0.0.1:1',
      OPENLIST_TOKEN: 'fixture-openlist-token', STRM_SIGN_SECRET: 'fixture-signing-key',
      STRM_FILE_ID_ORIGIN: 'https://playback.fixture.invalid',
      PAN123_CLIENT_ID: client, PAN123_CLIENT_SECRET: 'fixture-secret',
      PAN123_PLAYBACK_DB_FILE: join(dir, 'playback.sqlite'),
      PAN123_PLAYBACK_CACHE_FILE: join(dir, 'playback.json'),
      FILE_LOCATION_DB_FILE: join(dir, 'locator.sqlite'), WDM_HOT_DB_PATH: join(dir, 'hot.sqlite'),
      WDM_HOT_COLLECT_ENABLED: '1',
      WDM_MDO_STRM_ONLY: '1', WDM_MDO_STRM_ENABLED: '1', WDM_MDO_STRM_PORT: String(port),
      WDM_MDO_STRM_TOKEN_FILE: join(dir, 'token'), WDM_MDO_STRM_DB_FILE: join(dir, 'state', 'jobs.sqlite'),
      WDM_MDO_STRM_TARGET_ROOT: join(dir, 'artifacts'), WDM_MDO_STRM_TARGET_KEY: job.targetKey,
      WDM_MDO_STRM_ACCOUNT_KEY: job.accountKey,
      WDM_MDO_STRM_PLAYBACK_CLIENT_ID_SHA256: createHash('sha256').update(client).digest('hex'),
      WDM_MDO_STRM_APPROVED_SAMPLES: JSON.stringify([{ fileId: job.fileId, relativePath: job.relativePath }]),
      ...overrides,
    },
  })
  const events = []
  let output = ''
  const closed = once(proc, 'close')
  proc.on('message', event => events.push(event))
  for (const stream of [proc.stdout, proc.stderr]) stream.on('data', chunk => { output += chunk })
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
    await closed
  })
  const request = (path, init) => fetch(`http://127.0.0.1:${port}${path}`, {
    ...init, headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(2000),
  })
  return { proc, closed, events, output: () => output, dir, port, mainPort, request }
}

async function refused(port) {
  const socket = createConnection({ host: '127.0.0.1', port, timeout: 1000 })
  socket.once('timeout', () => socket.destroy(new Error('fixture TCP probe timed out')))
  try { await assert.rejects(once(socket, 'connect'), { code: 'ECONNREFUSED' }) }
  finally { socket.destroy() }
}

test('T-9 only in production listens on loopback and shuts down without Web or background work', { timeout: 10000 }, async t => {
  const f = await fixture(t)
  for (let i = 0; i < 150 && !f.output().includes('[mdo-strm] listening'); i++) await delay(20)
  assert.match(f.output(), /\[mdo-strm\] listening/)
  const path = '/api/internal/mdo/strm/v1/jobs/550e8400-e29b-41d4-a716-446655440000'
  assert.equal((await f.request(path)).status, 404)
  assert.equal((await f.request(path, { method: 'PUT', body: JSON.stringify(job) })).status, 202)
  let receipt
  for (let i = 0; i < 100; i++) {
    receipt = await (await f.request(path)).json()
    if (['succeeded', 'failed'].includes(receipt.state)) break
    await delay(20)
  }
  assert.equal(receipt.state, 'succeeded', JSON.stringify(receipt))
  assert.equal((await f.request('/api/config')).status, 404)
  assert.equal((await f.request('/')).status, 404)
  assert.equal((await f.request('/api/internal/mdo/pan123-tv/snapshots/latest')).status, 404)
  await refused(f.mainPort)
  f.proc.kill('SIGTERM')
  assert.deepEqual(await f.closed, [0, null])
  await refused(f.port)
  assert.deepEqual(f.events, [
    { event: 'environment', value: 'production' },
    { event: 'listen' },
    { event: 'address', value: { address: '127.0.0.1', family: 'IPv4', port: f.port } },
    { event: 'fetch', value: 'https://open-api.123pan.com/api/v1/access_token' },
    { event: 'fetch', value: 'https://open-api.123pan.com/api/v1/direct-link/url' },
    { event: 'fetch', value: cdn },
  ])
  assert.deepEqual(readdirSync(f.dir).sort(), ['artifacts', 'state', 'token'])
})

test('contradictory T-9 only modes fail before state, listeners or upstream preflight', { timeout: 10000 }, async t => {
  for (const [env, message] of [
    [{ WDM_MDO_STRM_ENABLED: '0' }, /requires WDM_MDO_STRM_ENABLED=1/],
    [{ WDM_MDO_TV_SYNC_PORT: '43128' }, /cannot be combined with TV sync or notification/],
    [{ WDM_MDO_TV_NOTIFY_URL: 'http://127.0.0.1:1/notify' }, /cannot be combined with TV sync or notification/],
    [{ WDM_MDO_TV_NOTIFY_TOKEN_FILE: '/fixture-notification-token' }, /cannot be combined with TV sync or notification/],
  ]) {
    const f = await fixture(t, { PAN123_CLIENT_ID: '', PAN123_CLIENT_SECRET: '', ...env })
    assert.deepEqual(await f.closed, [1, null])
    assert.match(f.output(), message)
    assert.deepEqual(f.events, [{ event: 'environment', value: 'production' }])
    assert.deepEqual(readdirSync(f.dir).sort(), ['artifacts', 'state', 'token'])
    assert.deepEqual(readdirSync(join(f.dir, 'state')), [])
    await refused(f.port)
    await refused(f.mainPort)
  }
})
