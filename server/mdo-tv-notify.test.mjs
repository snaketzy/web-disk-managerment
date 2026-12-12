import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { createFileLocation } from './file-location.mjs'
import { createTvNotifier } from './mdo-tv-notify.mjs'
import { createTvSnapshotStore, initializeTvSnapshotLedger } from './mdo-tv-snapshot.mjs'

const pullToken = 'fixture-pull'
const notifyToken = 'fixture-notify'
const accountKey = 'fixture-account'
const updatedAt = '2026-01-01T00:00:00.000Z'
const scope = '/123pan/tv/'
const payload = (snapshotVersion = '1') => ({ scope, snapshotVersion, updatedAt })

async function until(check) {
  for (let i = 0; i < 200; i++) {
    const result = await check()
    if (result) return result
    await delay(25)
  }
  assert.fail('Timed out waiting for local fixture')
}

async function listen(t, handler) {
  const errors = []
  const server = createServer(async (req, res) => {
    try { await handler(req, res) } catch (error) {
      errors.push(error)
      res.destroy()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t?.after(async () => {
    await close(server)
    assert.deepEqual(errors, [])
  })
  return server
}

async function close(server) {
  const closed = once(server, 'close')
  server.close()
  server.closeAllConnections()
  await closed
}

const base = (server) => `http://127.0.0.1:${server.address().port}`
const rawBody = async (req) => {
  let body = ''
  for await (const chunk of req) body += chunk
  return body
}
async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wdm-tv-notify-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const tokenFile = join(dir, 'notify-token')
  await writeFile(tokenFile, `${notifyToken}\n`, { mode: 0o600 })
  return { dir, tokenFile }
}

const config = (server, tokenFile) => ({
  WDM_MDO_TV_NOTIFY_URL: `${base(server)}/notify`,
  WDM_MDO_TV_NOTIFY_TOKEN_FILE: tokenFile,
})

test('disabled by default; unsafe endpoints never send, and redirects are not followed', async (t) => {
  const { tokenFile } = await sandbox(t)
  const requests = []
  const server = await listen(t, (req, res) => {
    requests.push(req.url)
    res.writeHead(307, { Location: `${base(server)}/must-not-follow` }).end('ignored')
  })
  const logs = []
  const options = { pullToken, warn: (msg) => logs.push(msg) }
  const env = config(server, tokenFile)
  assert.equal(createTvNotifier({ ...options, env: {} }), null)
  assert.equal(createTvNotifier({ ...options, env: { WDM_MDO_TV_NOTIFY_URL: env.WDM_MDO_TV_NOTIFY_URL } }), null)
  assert.equal(createTvNotifier({ ...options, env, pullToken: notifyToken }), null)
  for (const address of [
    `${base(server)}/notify?secret=value`, `${base(server)}/notify#fragment`, 'http://user@127.0.0.1/',
    'https://127.0.0.1/', 'http://localhost/', 'http://127.1/', 'http://[::1]/', 'http://192.0.2.1/',
  ]) {
    assert.equal(createTvNotifier({ ...options, env: { ...env, WDM_MDO_TV_NOTIFY_URL: address } }), null)
  }
  assert.deepEqual(requests, [])
  const notifier = createTvNotifier({ ...options, env })
  notifier.notify(payload())
  await notifier.idle()
  assert.deepEqual(requests, ['/notify'])
  assert.equal(logs.at(-1), 'delivery failed: HTTP 307')
  assert.doesNotMatch(logs.join('\n'), /fixture-|\/notify|secret=value|127\.0\.0\.1/)
})

test('429, 5xx and a dropped socket retry the identical payload and then stop', async (t) => {
  const { tokenFile } = await sandbox(t)
  const bodies = []
  const server = await listen(t, async (req, res) => {
    bodies.push(await rawBody(req))
    if (bodies.length === 1) res.writeHead(429, { 'Retry-After': '600' }).end('ignored')
    else if (bodies.length === 2) res.writeHead(503).end('ignored')
    else req.socket.destroy()
  })
  const logs = []
  const notifier = createTvNotifier({ pullToken, env: config(server, tokenFile), warn: (msg) => logs.push(msg) })
  notifier.notify(payload())
  await notifier.idle()
  assert.deepEqual(bodies, Array(3).fill(JSON.stringify(payload())))
  assert.deepEqual(logs, ['delivery failed: network error'])
})

test('header timeouts abort each socket and stop after three attempts', { timeout: 12_000 }, async (t) => {
  const { tokenFile } = await sandbox(t)
  const bodies = []
  const sockets = []
  const server = await listen(t, async (req) => {
    sockets.push(once(req.socket, 'close'))
    bodies.push(await rawBody(req))
  })
  const logs = []
  const notifier = createTvNotifier({ pullToken, env: config(server, tokenFile), warn: (msg) => logs.push(msg) })
  notifier.notify(payload())
  await notifier.idle()
  await Promise.all(sockets)
  assert.deepEqual(bodies, Array(3).fill(JSON.stringify(payload())))
  assert.deepEqual(logs, ['delivery failed: timeout'])
})

test('coalesces a burst to one highest pending version without interrupting the active send', async (t) => {
  const { tokenFile } = await sandbox(t)
  const bodies = []
  const gate = Promise.withResolvers()
  const server = await listen(t, async (req, res) => {
    bodies.push(JSON.parse(await rawBody(req)))
    if (bodies.length === 1) await gate.promise
    res.writeHead(204).end()
  })
  const notifier = createTvNotifier({ pullToken, env: config(server, tokenFile) })
  notifier.notify(payload('9007199254740992'))
  await until(() => bodies.length)
  for (const version of ['9007199254740993', '9007199254740995', '9007199254740994']) notifier.notify(payload(version))
  assert.equal(bodies.length, 1)
  gate.resolve()
  await notifier.idle()
  assert.deepEqual(bodies, [payload('9007199254740992'), payload('9007199254740995')])
})

test('locator only dispatches committed TV versions without waiting for HTTP acceptance', { timeout: 12_000 }, async (t) => {
  const { dir, tokenFile } = await sandbox(t)
  const filename = join(dir, 'index.sqlite')
  const settings = { ledgerFile: join(dir, 'ledger.sqlite'), accountKey }
  initializeTvSnapshotLedger(settings)
  const mount = { id: 'fixture-mount', mount: '/123pan', boundaries: [], tvSync: true }
  let scanFails = false
  const rootEntries = [{ name: 'tv', is_dir: true }, { name: 'outside', is_dir: true }]
  const fixtureFile = { name: 'movie.mkv', is_dir: false, size: 42, tvFileId: '11' }
  const logs = []
  const requests = []
  const gate = Promise.withResolvers()
  const server = await listen(t, async (req, res) => {
    const notice = JSON.parse(await rawBody(req))
    const reader = new DatabaseSync(filename, { readOnly: true })
    try {
      const row = reader.prepare('SELECT version, updated_at FROM mdo_tv_version WHERE version = ?').get(notice.snapshotVersion)
      assert.deepEqual(notice, { scope, snapshotVersion: row.version, updatedAt: row.updated_at })
      assert.equal(reader.prepare('SELECT latest FROM mdo_tv_state').get().latest, row.version)
      assert.equal(reader.prepare('SELECT file_id FROM mdo_tv_item WHERE version = ?').get(row.version).file_id, '11')
      requests.push(notice)
    } finally {
      reader.close()
    }
    await gate.promise
    res.writeHead(400).end('private response body')
  })
  const notifier = createTvNotifier({ pullToken, env: config(server, tokenFile), warn: (msg) => logs.push(msg) })
  const openLocator = () => createFileLocation({
    filename, tvSnapshots: createTvSnapshotStore(settings), onTvSnapshot: notifier.notify,
    listDir: async (path) => {
      if (scanFails) throw new Error('fixture scan failure')
      return path === '/123pan' ? rootEntries : path === '/123pan/tv' ? [fixtureFile] : []
    },
  })
  let locator = openLocator()
  t.after(() => locator.close())
  assert.ok(locator.enqueue(mount))
  const notice = await until(() => requests[0])
  await locator.idle()
  assert.deepEqual(locator.status(mount.id), { updatedAt: notice.updatedAt, busy: false, error: '', progress: null })
  gate.resolve()
  await notifier.idle()
  assert.deepEqual(logs, ['delivery failed: HTTP 400'])

  const external = new DatabaseSync(filename)
  t.after(() => external.close())
  const run = async (paths) => {
    assert.ok(locator.enqueue(mount, paths))
    await locator.idle()
    return locator.status(mount.id)
  }
  const baseline = await run(['/123pan/outside'])
  scanFails = true
  assert.match((await run()).error, /fixture scan failure/)
  scanFails = false
  external.exec("CREATE TRIGGER reject_publish BEFORE INSERT ON mdo_tv_version BEGIN SELECT RAISE(ABORT, 'fixture'); END")
  assert.match((await run()).error, /TV snapshot is not ready/)
  external.exec('DROP TRIGGER reject_publish')
  locator.close()
  locator = openLocator()
  await locator.idle()
  assert.equal(locator.status(mount.id).updatedAt, baseline.updatedAt)

  // A competing reader allows BEGIN IMMEDIATE and publish, but prevents COMMIT.
  external.exec('BEGIN')
  external.prepare('SELECT latest FROM mdo_tv_state').get()
  try {
    assert.match((await run()).error, /database is locked/)
    assert.equal(locator.status(mount.id).updatedAt, baseline.updatedAt)
    assert.equal(external.prepare('SELECT latest FROM mdo_tv_state').get().latest, notice.snapshotVersion)
  } finally {
    external.exec('ROLLBACK')
  }
  await notifier.idle()
  assert.deepEqual(requests, [notice])
})

const fetchLocal = (url, init) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(4000) })
const locatorRoute = '/api/file-location'
const snapshotsRoute = '/api/internal/mdo/pan123-tv/snapshots'

test('real index env wiring rejects equal token files and sends to the local fixture with a distinct token', {
  timeout: 20_000,
}, async (t) => {
  const { dir, tokenFile } = await sandbox(t)
  const pullFile = join(dir, 'pull-token')
  const duplicateFile = join(dir, 'duplicate-notify-token')
  await writeFile(pullFile, `${pullToken}\n`, { mode: 0o600 })
  await writeFile(duplicateFile, `${pullToken}\n`, { mode: 0o600 })
  const ledgerFile = join(dir, 'ledger.sqlite')
  const sourceKey = createHash('sha256').update(JSON.stringify(['fixture-client', '7'])).digest('hex')
  initializeTvSnapshotLedger({ ledgerFile, accountKey, sourceKey })
  const notices = []
  let tvBase
  const server = await listen(t, async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const json = (data) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    if (url.pathname === '/api/admin/storage/list') {
      const addition = JSON.stringify({ ClientID: 'fixture-client', ClientSecret: 'fixture-secret', root_folder_id: '7' })
      return json({ code: 200, data: { content: [{ id: 1, mount_path: '/123pan', driver: '123 Open', addition }] } })
    }
    if (url.pathname === '/api/fs/list') {
      assert.equal(JSON.parse(await rawBody(req)).path, '/123pan')
      return json({ code: 200, data: { content: [{ name: 'tv', is_dir: true }] } })
    }
    if (url.pathname === '/api/v1/access_token') return json({ code: 0, data: { accessToken: 'fixture-source' } })
    if (url.pathname === '/api/v2/file/list') {
      const parentFileId = url.searchParams.get('parentFileId')
      assert.ok(['7', '8'].includes(parentFileId))
      const fileList = parentFileId === '7'
        ? [{ filename: 'tv', type: 1, fileId: '8', parentFileId, trashed: 0 }]
        : [{ filename: 'movie.mkv', type: 0, fileId: '9', parentFileId, size: '42', trashed: 0 }]
      return json({ code: 0, data: { fileList, lastFileId: -1 } })
    }
    assert.equal(req.url, '/notify')
    assert.equal(req.method, 'POST')
    assert.equal(req.headers.authorization, `Bearer ${notifyToken}`)
    assert.equal(req.headers['content-type'], 'application/json')
    const notice = JSON.parse(await rawBody(req))
    const latest = await fetchLocal(tvBase + snapshotsRoute + '/latest', { headers: { Authorization: `Bearer ${pullToken}` } })
    assert.equal(latest.status, 200)
    const snapshot = await latest.json()
    assert.deepEqual(notice, { scope: snapshot.scope, snapshotVersion: snapshot.snapshotVersion, updatedAt: snapshot.updatedAt })
    notices.push(notice)
    res.writeHead(204).end()
  })
  async function refresh(notifyFile, action) {
    const reservation = await listen(null, (_req, res) => res.end())
    const port = reservation.address().port
    await close(reservation)
    tvBase = `http://127.0.0.1:${port}`
    const child = spawn(process.execPath, [fileURLToPath(new URL('./index.mjs', import.meta.url))], {
      cwd: dir,
      env: {
        NODE_ENV: 'test', PORT: '0', HOME: dir, TMPDIR: dir,
        OPENLIST_URL: base(server), OPENLIST_ORIGIN: base(server), OPENLIST_TOKEN: 'fixture-openlist',
        FILE_LOCATION_DB_FILE: join(dir, 'index.sqlite'), WDM_HOT_DB_PATH: join(dir, 'hot.sqlite'),
        WDM_MDO_TV_SYNC_PORT: String(port), WDM_MDO_TV_SYNC_TOKEN_FILE: pullFile,
        WDM_MDO_TV_SYNC_LEDGER_FILE: ledgerFile, WDM_MDO_TV_SYNC_ACCOUNT_KEY: accountKey,
        WDM_MDO_TV_SYNC_SOURCE_SHA256: sourceKey, WDM_MDO_TV_SYNC_TEST_123_URL: base(server),
        ...config(server, notifyFile),
      },
    })
    const stopped = once(child, 'close')
    const stop = async () => { child.kill(); await stopped }
    t.after(stop)
    let logs = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { logs += chunk })
    const mainPort = await until(() => {
      assert.equal(child.exitCode, null, logs)
      return logs.match(/\[web-disk-managerment\] server on http:\/\/127\.0\.0\.1:(\d+)/)?.[1]
    })
    const route = `http://127.0.0.1:${mainPort}${locatorRoute}`
    const response = await fetchLocal(route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mount: '/123pan', action }),
    })
    assert.equal(response.status, 202)
    await response.body.cancel()
    await until(async () => {
      const info = await fetchLocal(route + '?mount=%2F123pan')
      const { data } = await info.json()
      assert.equal(info.status, 200)
      assert.equal(data.error, '')
      return !data.busy
    })
    return { stop, logs }
  }

  const disabled = await refresh(duplicateFile, 'initialize')
  assert.match(disabled.logs, /notification token must differ from pull token/)
  await disabled.stop()
  assert.deepEqual(notices, [])
  await refresh(tokenFile, 'update')
  const notice = await until(() => notices[0])
  assert.equal(notice.snapshotVersion, '2')
  assert.equal(notices.length, 1)
})
