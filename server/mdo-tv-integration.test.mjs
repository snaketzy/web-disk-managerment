import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { initializeTvSnapshotLedger } from './mdo-tv-snapshot.mjs'

const accountKey = 'fixture-account'
const bearer = 'fixture-bearer'
const openListToken = 'fixture-openlist-token'
const clientId = 'fixture-client'
const clientSecret = 'fixture-secret'
const sourceToken = 'fixture-source-token'
const rootFolderId = '700'
const sourceHash = createHash('sha256').update(JSON.stringify([clientId, rootFolderId])).digest('hex')
const md5 = '0123456789abcdef0123456789abcdef'
const size = '9007199254740993'
const modifiedAt = '2026-01-01T00:00:00.000Z'
const api = '/api/internal/mdo/pan123-tv'
const locatorPath = '/api/file-location'
const mountQuery = '?mount=%2F123pan'
const tvRoot = '/123pan/tv'
const lastFile = `${tvRoot}/f104.mkv`
const nestedFile = `${tvRoot}/nested/local.mkv`

function reply(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(data))
}

async function body(req) {
  let data = ''
  for await (const chunk of req) data += chunk
  return JSON.parse(data)
}

async function listen(handler) {
  const server = createServer((req, res) => {
    Promise.resolve().then(() => handler(req, res))
      .catch((error) => reply(res, 500, { code: 500, message: error.message }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}

const portOf = (server) => server.address().port
const baseOf = (server) => `http://127.0.0.1:${portOf(server)}`
async function close(server) {
  const closed = once(server, 'close')
  server.close()
  server.closeAllConnections()
  await closed
}

async function request(base, route, { token, data } = {}) {
  const res = await fetch(base + route, {
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(data ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(data ? { method: 'POST', body: JSON.stringify(data) } : {}),
    redirect: 'error', signal: AbortSignal.timeout(8000),
  })
  const text = await res.text()
  return { status: res.status, json: res.headers.get('content-type')?.includes('application/json') ? JSON.parse(text) : null }
}

async function eventually(check, diagnostic) {
  for (let i = 0; i < 200; i++) {
    const result = await check()
    if (result) return result
    await delay(60)
  }
  assert.fail(diagnostic())
}

function row(filename, fileId, parentFileId, type = 0, bytes = '42') {
  return { filename, fileId, parentFileId, type, size: bytes, updateAt: modifiedAt, etag: md5, trashed: 0 }
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'wdm-mdo-tv-'))
  const cleanup = []
  t.after(async () => {
    for (const dispose of cleanup.reverse()) await dispose()
    await rm(dir, { recursive: true, force: true })
  })
  const filename = join(dir, 'index.sqlite')
  const ledgerFile = join(dir, 'ledger.sqlite')
  const tokenFile = join(dir, 'bearer')
  await writeFile(tokenFile, `${bearer}\n`, { mode: 0o600 })
  initializeTvSnapshotLedger({ ledgerFile, accountKey, sourceKey: sourceHash })

  const state = { clientId, atEndId: '1104', omitEnd: false, failPage: false, redirect: false, boundaries: [] }
  const calls = { openList: [], source: [], redirects: 0, token: 0 }
  const openList = await listen(async (req, res) => {
    assert.equal(req.headers.authorization, openListToken)
    if (req.url === '/api/admin/storage/list') {
      const addition = JSON.stringify({ ClientID: state.clientId, ClientSecret: clientSecret, root_folder_id: rootFolderId })
      return reply(res, 200, { code: 200, data: { content: [
        { id: 1, mount_path: '/123pan', driver: '123 Open', addition, disabled: false },
        ...state.boundaries.map((mount_path) => ({ mount_path, driver: 'Other', disabled: false })),
      ] } })
    }
    assert.equal(req.url, '/api/fs/list')
    const { path, refresh } = await body(req)
    assert.equal(refresh, true)
    calls.openList.push(path)
    const content = path === '/123pan' ? [{ name: 'tv', is_dir: true }, { name: 'ordinary', is_dir: true }]
      : path === '/123pan/ordinary' ? [{ name: 'regular.mkv', is_dir: false, size: 21 }]
        : path === tvRoot ? [{ name: 'openlist-only.mkv', is_dir: false, size: 9 }] : []
    reply(res, 200, { code: 200, data: { content, total: content.length } })
  })
  cleanup.push(() => close(openList))
  const upstream = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    if (url.pathname === '/must-not-follow') {
      calls.redirects++
      return reply(res, 500, { code: 500 })
    }
    assert.equal(req.headers.platform, 'open_platform')
    if (url.pathname === '/api/v1/access_token') {
      assert.equal(req.method, 'POST')
      assert.deepEqual(await body(req), { clientID: clientId, clientSecret })
      calls.token++
      return reply(res, 200, { code: 0, data: { accessToken: sourceToken } })
    }
    assert.equal(req.method, 'GET')
    assert.equal(req.headers.authorization, `Bearer ${sourceToken}`)
    assert.equal(url.pathname, '/api/v2/file/list')
    assert.equal(url.searchParams.get('limit'), '100')
    const parent = url.searchParams.get('parentFileId')
    const cursor = url.searchParams.get('lastFileId')
    calls.source.push([parent, cursor])
    if (state.redirect) return res.writeHead(302, { Location: '/must-not-follow' }).end()
    if (state.failPage && parent === '710' && cursor) return reply(res, 502, { code: 502, message: clientSecret })
    let fileList
    let lastFileId = -1
    if (parent === rootFolderId) fileList = [row('tv', '710', parent, 1), row('outside', '711', parent, 1)]
    else if (parent === '712') fileList = [row('local.mkv', '713', parent)]
    else {
      assert.equal(parent, '710')
      const files = Array.from({ length: state.omitEnd ? 104 : 105 }, (_, i) =>
        row(`f${String(i).padStart(3, '0')}.mkv`, i === 104 ? state.atEndId : String(1000 + i), parent,
          0, i === 104 ? size : '42'))
      if (cursor === null) {
        fileList = files.slice(0, 100)
        lastFileId = '1099'
      } else {
        assert.equal(cursor, '1099')
        fileList = [...files.slice(100), row('nested', '712', parent, 1)]
      }
    }
    reply(res, 200, { code: 0, data: { fileList, lastFileId } })
  })
  cleanup.push(() => close(upstream))
  return { dir, filename, ledgerFile, tokenFile, openList, upstream, state, calls, cleanup }
}

async function start(f, { enabled = true, pin = sourceHash } = {}) {
  const reservation = await listen((_req, res) => res.end())
  const tvPort = portOf(reservation)
  await close(reservation)
  const entry = fileURLToPath(new URL('./index.mjs', import.meta.url))
  const child = spawn(process.execPath, [entry], {
    cwd: f.dir,
    env: {
      NODE_ENV: 'test', PORT: '0', HOME: f.dir, TMPDIR: f.dir,
      OPENLIST_URL: baseOf(f.openList), OPENLIST_ORIGIN: baseOf(f.openList), OPENLIST_TOKEN: openListToken,
      FILE_LOCATION_DB_FILE: f.filename, WDM_HOT_COLLECT_ENABLED: '0',
      WDM_HOT_DB_PATH: join(f.dir, 'hot.sqlite'), PAN123_PLAYBACK_DB_FILE: join(f.dir, 'playback.sqlite'),
      PAN123_PLAYBACK_CACHE_FILE: join(f.dir, 'playback.json'),
      WDM_MDO_TV_SYNC_PORT: enabled ? String(tvPort) : '',
      WDM_MDO_TV_SYNC_TOKEN_FILE: enabled ? f.tokenFile : join(f.dir, 'missing-token'),
      WDM_MDO_TV_SYNC_LEDGER_FILE: f.ledgerFile, WDM_MDO_TV_SYNC_ACCOUNT_KEY: accountKey,
      WDM_MDO_TV_SYNC_SOURCE_SHA256: pin, WDM_MDO_TV_SYNC_TEST_123_URL: baseOf(f.upstream),
      PAN123_CLIENT_ID: 'not-the-bound-mount', PAN123_CLIENT_SECRET: 'not-the-bound-secret',
    },
  })
  let logs = ''
  for (const pipe of [child.stdout, child.stderr]) pipe.on('data', (chunk) => { logs += chunk })
  const terminated = once(child, 'close')
  const stop = async () => {
    child.kill()
    await terminated
  }
  f.cleanup.push(stop)
  const port = await eventually(() => {
    assert.equal(child.exitCode, null, logs)
    return logs.match(/\[web-disk-managerment\] server on http:\/\/127\.0\.0\.1:(\d+)/)?.[1]
  }, () => logs)
  return {
    stop, logs: () => logs, main: `http://127.0.0.1:${port}`, tv: `http://127.0.0.1:${tvPort}`,
  }
}

async function refresh(wdm, action) {
  const { status, json } = await request(wdm.main, locatorPath, { data: { mount: '/123pan', action } })
  assert.equal(status, 202, JSON.stringify(json))
  return eventually(async () => {
    const info = await request(wdm.main, locatorPath + mountQuery)
    assert.equal(info.status, 200)
    return !info.json.data.busy && info.json.data
  }, () => wdm.logs())
}

const tv = (wdm, route, data) => request(wdm.tv, api + route, { token: bearer, data })
const latest = (wdm) => tv(wdm, '/snapshots/latest')
const items = (wdm, version, query = '') => tv(wdm, `/snapshots/${version}/items${query}`)
const resolve = (wdm, snapshotVersion, ...paths) => tv(wdm, '/resolve', { snapshotVersion, paths })
const error = (status, code) => ({ status, json: { code } })

test('default-off WDM never opens the TV listener or reads its token, and retains OpenList listing', { timeout: 20_000 }, async (t) => {
  const f = await fixture(t)
  const wdm = await start(f, { enabled: false })
  await assert.rejects(request(wdm.tv, api + '/snapshots/latest', { token: bearer }))
  assert.equal((await refresh(wdm, 'initialize')).error, '')
  assert.deepEqual(f.calls.openList.sort(), ['/123pan', '/123pan/ordinary', tvRoot])
  assert.deepEqual(f.calls.source, [])
})

test('real WDM index drives TV routes, rejects unsafe sources, and recovers above ledger high water', { timeout: 65_000 }, async (t) => {
  const f = await fixture(t)
  let wdm = await start(f)
  assert.deepEqual(await request(wdm.tv, api + '/snapshots/latest'), error(401, 'UNAUTHORIZED'))
  assert.notEqual((await request(wdm.tv, locatorPath + mountQuery, { token: bearer })).status, 200)
  assert.notEqual((await request(wdm.main, api + '/snapshots/latest', { token: bearer })).json?.scope, `${tvRoot}/`)
  assert.deepEqual(await latest(wdm), error(503, 'SNAPSHOT_NOT_READY'))
  assert.deepEqual(await resolve(wdm, '1', '/123pan/ordinary/regular.mkv'), error(403, 'SCOPE_FORBIDDEN'))
  assert.deepEqual(await resolve(wdm, '1', `${tvRoot}/../ordinary/regular.mkv`), error(400, 'INVALID_REQUEST'))
  assert.equal((await refresh(wdm, 'initialize')).error, '')
  assert.deepEqual(f.calls.openList.sort(), ['/123pan', '/123pan/ordinary'])
  assert.deepEqual(f.calls.source, [[rootFolderId, null], ['710', null], ['710', '1099'], ['712', null]])
  assert.equal(f.calls.token, 1)

  const first = await latest(wdm)
  assert.equal(first.status, 200)
  const v1 = first.json.snapshotVersion
  assert.deepEqual(first.json, {
    accountKey, scope: `${tvRoot}/`, snapshotVersion: v1, updatedAt: first.json.updatedAt, coverage: { kind: 'full' },
  })
  assert.equal(new Date(first.json.updatedAt).toISOString(), first.json.updatedAt)
  const page = await items(wdm, v1, '?limit=100')
  assert.equal(page.status, 200)
  assert.equal(page.json.items.length, 100)
  assert.ok(page.json.nextCursor)
  const original = { path: lastFile, status: 'resolved', accountKey, fileId: '1104', byteSize: size, md5 }
  const readsBeforeResolve = f.calls.source.length
  assert.deepEqual((await resolve(wdm, v1, lastFile, lastFile)).json.results, [original, original])
  assert.deepEqual(f.calls.source.slice(readsBeforeResolve), [[rootFolderId, null], ['710', null], ['710', '1099']])

  await wdm.stop()
  const backup = join(f.dir, 'before.sqlite')
  await copyFile(f.filename, backup)
  wdm = await start(f)
  assert.deepEqual(await latest(wdm), first)
  f.state.atEndId = '9999'
  assert.deepEqual((await resolve(wdm, v1, lastFile)).json.results, [{ path: lastFile, status: 'snapshot_mismatch' }])
  assert.equal((await refresh(wdm, 'update')).error, '')
  const second = await latest(wdm)
  const v2 = second.json.snapshotVersion
  assert.ok(BigInt(v2) > BigInt(v1))
  const previousPage = await items(wdm, v1, `?limit=100&cursor=${encodeURIComponent(page.json.nextCursor)}`)
  assert.equal(previousPage.status, 200)
  assert.equal(previousPage.json.nextCursor, null)
  assert.equal(previousPage.json.items.length, 7)
  assert.deepEqual(previousPage.json.items.find((row) => row.path === lastFile), {
    path: lastFile, isDirectory: false, fileId: '1104', byteSize: size, modifiedAt, md5,
  })
  assert.equal((await resolve(wdm, v2, lastFile)).json.results[0].fileId, '9999')

  f.state.omitEnd = true
  assert.deepEqual((await resolve(wdm, v2, lastFile)).json.results, [{ path: lastFile, status: 'not_found' }])
  f.state.omitEnd = false
  f.state.failPage = true
  assert.deepEqual((await resolve(wdm, v2, lastFile)).json.results, [{ path: lastFile, status: 'temporary_failure' }])
  const failed = await refresh(wdm, 'update')
  assert.match(failed.error, /TV sync 123 request failed/)
  assert.equal(failed.updatedAt, second.json.updatedAt)
  assert.deepEqual(await latest(wdm), second)
  f.state.failPage = false
  f.state.redirect = true
  assert.deepEqual((await resolve(wdm, v2, lastFile)).json.results, [{ path: lastFile, status: 'temporary_failure' }])
  assert.equal(f.calls.redirects, 0)
  f.state.redirect = false

  f.state.clientId = 'changed-mount'
  const count = f.calls.source.length
  assert.deepEqual((await resolve(wdm, v2, lastFile)).json.results, [{ path: lastFile, status: 'temporary_failure' }])
  assert.equal(f.calls.source.length, count)
  f.state.clientId = clientId
  f.state.boundaries = [tvRoot]
  assert.deepEqual((await resolve(wdm, v2, lastFile)).json.results, [{ path: lastFile, status: 'temporary_failure' }])
  assert.equal(f.calls.source.length, count)
  f.state.boundaries = [`${tvRoot}/nested`]
  assert.deepEqual((await resolve(wdm, v2, nestedFile)).json.results, [{ path: nestedFile, status: 'temporary_failure' }])
  assert.equal(f.calls.source.length, count)
  f.state.boundaries = [lastFile]
  const neighbor = `${tvRoot}/f103.mkv`
  const shadowed = await resolve(wdm, v2, lastFile, neighbor)
  assert.deepEqual(shadowed.json.results, [
    { path: lastFile, status: 'snapshot_mismatch' },
    { ...original, path: neighbor, fileId: '1103', byteSize: '42' },
  ])
  f.state.boundaries = []
  for (const secret of [bearer, openListToken, clientSecret, sourceToken]) assert.ok(!wdm.logs().includes(secret))

  await wdm.stop()
  await copyFile(backup, f.filename)
  wdm = await start(f)
  assert.deepEqual(await latest(wdm), error(503, 'SNAPSHOT_NOT_READY'))
  assert.deepEqual(await items(wdm, v2), error(410, 'SNAPSHOT_EXPIRED'))
  assert.equal((await refresh(wdm, 'update')).error, '')
  const recovered = await latest(wdm)
  assert.ok(BigInt(recovered.json.snapshotVersion) > BigInt(v2))

  await rename(f.ledgerFile, `${f.ledgerFile}.missing`)
  assert.deepEqual(await latest(wdm), error(503, 'SNAPSHOT_NOT_READY'))
  assert.notEqual((await refresh(wdm, 'update')).error, '')
  await rename(`${f.ledgerFile}.missing`, f.ledgerFile)
  assert.deepEqual(await latest(wdm), recovered)

  await wdm.stop()
  wdm = await start(f, { pin: 'f'.repeat(64) })
  assert.deepEqual(await latest(wdm), error(503, 'SNAPSHOT_NOT_READY'))
  assert.deepEqual(await items(wdm, recovered.json.snapshotVersion), error(503, 'SNAPSHOT_NOT_READY'))
})
