import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const transfer = '/api/fs/transfer'
const input = { mode: 'copy', src_dir: '/115', dst_dir: '/aliyun-hk', names: ['video.mkv'] }
const fixtureToken = 'hk-fixture-token'
const metadataCalls = new Set(['/api/fs/list', '/api/admin/storage/list'])

function reply(res, status, json) {
  res.setHeader('Content-Type', 'application/json')
  res.writeHead(status).end(JSON.stringify(json))
}

async function listen(handler) {
  const server = createServer(async (req, res) => {
    try {
      let body = ''
      for await (const chunk of req) body += chunk
      await handler(req, res, body ? JSON.parse(body) : null)
    } catch {
      reply(res, 500, { code: 500 })
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}

const urlOf = (server) => `http://127.0.0.1:${server.address().port}`
async function close(server) {
  if (!server.listening) return
  const closed = once(server, 'close')
  server.close()
  server.closeAllConnections()
  await closed
}

async function eventually(fn) {
  for (let i = 0; i < 100; i++) {
    const actual = fn()
    if (actual) return actual
    await delay(25)
  }
  assert.fail('Timed out waiting for the local fixture')
}

async function fixture(t, workerEnabled = true) {
  const dir = await mkdtemp(join(tmpdir(), 'wdm-hk-routing-'))
  const cleanup = [() => rm(dir, { recursive: true, force: true })]
  t.after(async () => {
    for (const stop of cleanup.reverse()) await stop()
  })
  const legacy = []
  const workerCalls = []
  const jobs = new Map()
  let dropFirst = false
  const openList = await listen((req, res, body) => {
    legacy.push({ url: req.url, body })
    reply(res, 200, { code: 200, data: { content: [] } })
  })
  cleanup.push(() => close(openList))
  const worker = await listen((req, res, body) => {
    assert.equal(req.headers.authorization, `Bearer ${fixtureToken}`)
    workerCalls.push({ url: req.url, body })
    const [, , requestedId, action] = req.url.split('/')
    const id = body?.id ?? requestedId
    if (body && !jobs.has(id)) {
      jobs.set(id, { id, state: 'running', message: 'fixture', processedBytes: 7, totalBytes: 15 })
      if (dropFirst) {
        dropFirst = false
        req.socket.destroy()
        return
      }
    }
    const job = jobs.get(id)
    if (!job) return reply(res, 404, { code: 404 })
    if (action === 'cancel') job.state = 'canceled'
    reply(res, 200, { code: 200, data: job })
  })
  cleanup.push(() => close(worker))
  const child = spawn(process.execPath, [fileURLToPath(new URL('./index.mjs', import.meta.url))], {
    cwd: dir,
    env: {
      NODE_ENV: 'test', PORT: '0', HOME: dir, TMPDIR: dir,
      OPENLIST_URL: urlOf(openList), OPENLIST_ORIGIN: urlOf(openList),
      OPENLIST_TOKEN: 'openlist-fixture', WDM_MDO_TV_SYNC_TEST_123_URL: urlOf(openList),
      FILE_LOCATION_DB_FILE: join(dir, 'locator.sqlite'), WDM_HOT_DB_PATH: join(dir, 'hot.sqlite'),
      PAN123_PLAYBACK_DB_FILE: join(dir, 'playback.sqlite'),
      ...(workerEnabled && { WDM_HK_TRANSFER_URL: urlOf(worker), WDM_HK_TRANSFER_TOKEN: fixtureToken }),
    },
  })
  const stopped = once(child, 'close')
  cleanup.push(async () => {
    child.kill()
    await stopped
  })
  let logs = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { logs += chunk })
  const port = await eventually(() => {
    assert.equal(child.exitCode, null, logs)
    return logs.match(/\[web-disk-managerment\] server on http:\/\/127\.0\.0\.1:(\d+)/)?.[1]
  })
  const request = async (pathname, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      ...(body !== undefined && {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      }),
      signal: AbortSignal.timeout(25_000),
    })
    return { status: res.status, json: await res.json() }
  }
  return { request, worker, workerCalls, legacy, jobs, dropNextResponse: () => { dropFirst = true } }
}

test('Hong Kong copy and move are control-only, support progress and cancellation, and retry with the same ID', async (t) => {
  const f = await fixture(t)
  const copy = await f.request(transfer, { ...input, ignored: 'not forwarded' })
  assert.equal(copy.status, 200)
  const { jobId, route } = copy.json.data
  assert.equal(route, 'hk')
  assert.deepEqual(f.workerCalls[0].body, { ...input, id: jobId })
  const status = await f.request(`${transfer}/${jobId}`)
  assert.equal(status.json.data.processedBytes, 7)
  const cancel = await f.request(`${transfer}/${jobId}/cancel`, {})
  assert.equal(cancel.json.data.state, 'canceled')

  f.dropNextResponse()
  const move = await f.request(transfer, { ...input, mode: 'move', dst_dir: '/aliyun-hk/archive' })
  assert.equal(move.status, 200)
  const moveId = move.json.data.jobId
  assert.equal(f.workerCalls.filter((call) => call.body?.id === moveId).length, 2)
  assert.deepEqual(f.legacy, [])
  Object.assign(f.jobs.get(moveId), { state: 'error', published: true, undeleted: ['/115/video.mkv'] })
  const failed = await f.request(`${transfer}/${moveId}`)
  assert.deepEqual(failed.json.data.undeleted, ['/115/video.mkv'])
  await eventually(() => f.legacy.some((call) => call.url === '/api/fs/list' && call.body.path === '/aliyun-hk/archive'))
  assert.ok(f.legacy.every((call) => metadataCalls.has(call.url)), JSON.stringify(f.legacy))
})

test('Non-Hong Kong destinations use legacy; ambiguous and unreachable Hong Kong destinations never do', async (t) => {
  const f = await fixture(t)
  const ordinary = await f.request(transfer, { ...input, dst_dir: '/aliyun-hk-backup' })
  assert.equal(ordinary.status, 200)
  await eventually(() => f.legacy.length)
  assert.equal(f.legacy[0].url, '/api/fs/copy')
  const rclone = await f.request('/api/rclone/transfer', { ...input, dst_mount: '/aliyun-hk' })
  assert.equal(rclone.status, 400)
  assert.equal((await f.request(transfer, { ...input, dst_dir: '/other/../aliyun-hk' })).status, 400)
  await close(f.worker)
  assert.equal((await f.request(transfer, input)).status, 502)
  assert.deepEqual(f.legacy.filter((call) => !metadataCalls.has(call.url)).map((call) => call.url), ['/api/fs/copy'])
})

test('A missing worker configuration never submits a legacy copy or move', async (t) => {
  const f = await fixture(t, false)
  for (const mode of ['copy', 'move']) assert.equal((await f.request(transfer, { ...input, mode })).status, 502)
  assert.deepEqual(f.legacy, [])
  assert.deepEqual(f.workerCalls, [])
})

test('Only the seven accepted source mounts can submit Hong Kong jobs', async (t) => {
  const f = await fixture(t)
  for (const src_dir of ['/123pan', '/123pan/TV', '/115-backup', '/wdm-health', '/']) {
    assert.equal((await f.request(transfer, { ...input, src_dir })).status, 409, src_dir)
  }
  assert.deepEqual(f.workerCalls, [])
  assert.deepEqual(f.legacy, [])
  for (const src_dir of ['/115', '/cos', '/r2', '/feral', '/Emby-strm', '/baidu', '/quark']) {
    const res = await f.request(transfer, { ...input, src_dir: `${src_dir}/archive` })
    assert.equal(res.json.data?.route, 'hk', src_dir)
  }
  assert.equal(f.workerCalls.length, 7)
  assert.deepEqual(f.legacy, [])
})
