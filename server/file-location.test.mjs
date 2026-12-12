import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { createFileLocation } from './file-location.mjs'

const file = (name) => ({ name, size: 2048, modified: '2026-12-01T00:00:00Z', is_dir: false })
const folder = (name) => ({ ...file(name), is_dir: true })
const files = (result) => result.rows.map(({ path }) => path)

test('migrates the old snapshot and groups renamed copies without treating missing hashes as duplicates', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'locator-md5-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const filename = join(root, 'legacy.sqlite')
  const legacy = new DatabaseSync(filename)
  legacy.exec(`
    CREATE TABLE locator_mount (mount TEXT PRIMARY KEY, updated TEXT NOT NULL);
    CREATE TABLE locator_entry (mount TEXT, path TEXT, name_key TEXT, size INTEGER,
      modified TEXT NOT NULL, is_dir INTEGER NOT NULL, PRIMARY KEY (mount, path)) WITHOUT ROWID;
    INSERT INTO locator_mount VALUES ('a', 'old');
    INSERT INTO locator_entry VALUES ('a', '/A/legacy', 'legacy', 2048, '', 0);
  `)
  legacy.close()
  const md5 = 'ab'.repeat(16)
  const tagged = (name, size = 2048) => ({ ...file(name), size, hash_info: { md5 } })
  const a = { id: 'a', mount: '/A', boundaries: [] }
  const b = { id: 'b', mount: '/B', boundaries: [] }
  let available = true
  const aRows = [tagged('source'), { ...file('renamed'), hashinfo: { md5: md5.toUpperCase() } },
    tagged('different-size', 42), file('missing'), { ...file('invalid'), hash_info: { md5: 'invalid' } },
    { ...folder('folder'), hash_info: { md5 } }]
  const index = createFileLocation({ filename, listDir(path) {
    if (!available) throw Error('offline')
    return path === '/A' ? aRows : path === '/B' ? [tagged('other-mount')] : []
  } })
  t.after(() => index.close())
  assert.deepEqual(files(index.search('a', '', 1)), ['/A/legacy'])
  assert.deepEqual(index.search('a', '', 1, 'duplicates').coverage, { files: 1, fingerprinted: 0, unknown: 1 })
  index.enqueue(a)
  index.enqueue(b)
  await index.idle()
  const found = index.search('a', 'RENAMED', 1, 'duplicates')
  assert.equal(found.total, 1)
  assert.equal(found.rows[0].copies, 2)
  assert.deepEqual(found.rows[0].members.map(({ path }) => path), ['/A/renamed', '/A/source'])
  assert.deepEqual(found.coverage, { files: 5, fingerprinted: 3, unknown: 2 })
  assert.equal(index.search('a', '', 2, 'duplicates').rows.length, 0)
  assert.equal(index.search('b', '', 1, 'duplicates').total, 0)
  available = false
  index.enqueue(a)
  await index.idle()
  assert.equal(index.search('a', '', 1, 'duplicates').total, 1)
  available = true
  aRows.shift()
  index.enqueue(a, ['/A/source'])
  await index.idle()
  assert.equal(index.search('a', '', 1, 'duplicates').total, 0)
})

test('local index matches names, isolates mounts, and preserves the last successful snapshot', async () => {
  const mount = { id: 'a', mount: '/123', boundaries: ['/123/other'] }
  const maps = {
    '/123': [folder('movie'), folder('tv'), folder('other')],
    '/123/movie': [file('Movie.mkv')],
    '/123/tv': [file('Ｍovie.mkv')],
  }
  const calls = []
  const index = createFileLocation({
    filename: ':memory:',
    listDir(dir) {
      calls.push(dir)
      if (!maps[dir]) throw new Error('offline')
      return maps[dir]
    },
  })
  try {
    assert.equal(index.enqueue(mount, ['/123/movie']), false)
    assert.equal(index.enqueue(mount), true)
    assert.equal(index.enqueue(mount), false)
    await index.idle()
    assert.deepEqual(files(index.search('a', 'movie.mkv', 1)), ['/123/movie/Movie.mkv', '/123/tv/Ｍovie.mkv'])
    assert.deepEqual(files(index.search('another account', 'movie', 1)), [])
    assert.equal(index.search('a', 'movie.mkv', 1).rows[0].size, 2048)
    assert.ok(!calls.includes('/123/other'))
    const stamp = index.status('a').updatedAt
    delete maps['/123/movie']
    index.enqueue(mount)
    await index.idle()
    assert.equal(index.status('a').updatedAt, stamp)
    assert.equal(index.status('a').error, 'offline')
    assert.equal(index.search('a', 'movie.mkv', 1).rows.length, 2)
    maps['/123'] = [folder('tv'), folder('other')]
    calls.length = 0
    index.enqueue(mount, ['/123/movie'])
    await index.idle()
    assert.deepEqual(calls, ['/123'])
    assert.deepEqual(files(index.search('a', 'movie.mkv', 1)), ['/123/tv/Ｍovie.mkv'])
  } finally {
    index.close()
  }
})

test('directory capacity includes descendants, survives reopening, and follows incremental changes', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wdm-locator-leaf-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const filename = join(root, 'locator.sqlite')
  const mount = { id: 'a', mount: '/123', boundaries: ['/123/other'] }
  const extra = Array.from({ length: 101 }, (_, i) => `extra-${String(i).padStart(3, '0')}`)
  const maps = {
    '/123': [folder('one'), folder('one-more'), folder('other'), file('loose.mkv'), ...extra.map(folder)],
    '/123/one': [folder('nested'), file('ordinary.txt')],
    '/123/one/nested': [file('clip.mkv'), { ...file('cover.jpg'), size: 512 }],
    '/123/one-more': [],
    ...Object.fromEntries(extra.map((name) => [`/123/${name}`, []])),
    '/123/extra-100': [file('known.mkv'), { ...file('unknown.mkv'), size: null }],
  }
  const options = { filename, scanConcurrency: 4, listDir: (path) => maps[path] }
  const first = createFileLocation(options)
  try {
    assert.equal(first.enqueue(mount), true)
    await first.idle()
    assert.equal(first.status('a').error, '')
  } finally {
    first.close()
  }
  const index = createFileLocation(options)
  try {
    const search = (term = '', page = 1) => index.search('a', term, page, 'leaf')
    const directorySize = (name, path) => index.search('a', name, 1).rows.find((row) => row.path === path)?.size
    assert.deepEqual(files(search('one')), ['/123/one-more'])
    assert.deepEqual(files(search('nested')), ['/123/one/nested'])
    assert.equal(search('one').rows[0].size, 0)
    assert.equal(search('nested').rows[0].size, 2560)
    assert.equal(directorySize('one', '/123/one'), 4608)
    assert.equal(directorySize('one', '/123/one-more'), 0)
    assert.equal(directorySize('nested', '/123/one/nested'), 2560)
    assert.equal(index.search('a', 'clip', 1).rows[0].size, 2048)
    assert.deepEqual(files(search('clip')), [])
    assert.deepEqual(files(search('other')), [])
    assert.equal(search().total, 103)
    assert.equal(search().rows.length, 100)
    assert.equal(search().hasMore, true)
    assert.equal(search('', 2).rows.length, 3)
    assert.equal(search('', 2).hasMore, false)
    assert.equal(search('', 2).rows[0].size, null)
    maps['/123/one/nested'] = [file('clip.mkv')]
    index.enqueue(mount, ['/123/one/nested/cover.jpg'])
    await index.idle()
    assert.equal(search('nested').rows[0].size, 2048)
    assert.equal(directorySize('one', '/123/one'), 4096)
    maps['/123/one/nested'].push({ ...file('unknown.mkv'), size: null })
    index.enqueue(mount, ['/123/one/nested/unknown.mkv'])
    await index.idle()
    assert.equal(directorySize('one', '/123/one'), null)
    maps['/123/one'] = [file('ordinary.txt')]
    index.enqueue(mount, ['/123/one/nested'])
    await index.idle()
    assert.deepEqual(files(search('one')), ['/123/one', '/123/one-more'])
    assert.deepEqual(search('one').rows.map((row) => row.size), [2048, 0])
    maps['/123/one'].push(folder('nested'))
    index.enqueue(mount, ['/123/one/nested'])
    await index.idle()
    assert.deepEqual(files(search('one')), ['/123/one-more'])
    assert.deepEqual(files(search('nested')), ['/123/one/nested'])
  } finally {
    index.close()
  }
})

test('scan reports progress and overlaps reads without exceeding the start rate or concurrency', { timeout: 3000 }, async () => {
  const started = []
  const active = new Set()
  const saturated = Promise.withResolvers()
  const release = Promise.withResolvers()
  const mount = { id: 'a', mount: '/123', boundaries: [] }
  const other = { id: 'b', mount: '/other', boundaries: [] }
  const index = createFileLocation({
    filename: ':memory:', scanConcurrency: 2, readIntervalMs: 20,
    async listDir(path) {
      started.push(performance.now())
      if (path === '/123') return [folder('a'), folder('b'), folder('c')]
      if (path === '/other') return []
      active.add(path)
      if (active.size === 2) saturated.resolve()
      try {
        await release.promise
        return []
      } finally {
        active.delete(path)
      }
    },
  })
  try {
    assert.equal(index.enqueue(mount), true)
    assert.equal(index.enqueue(other), true)
    const queued = { phase: 'queued', scanned: 0, discovered: 0 }
    assert.deepEqual(index.status('a').progress, queued)
    await saturated.promise
    assert.equal(started.length, 3)
    assert.deepEqual(index.search('a', '', 1).progress, { phase: 'scanning', scanned: 1, discovered: 4 })
    assert.deepEqual(index.status('b').progress, queued)
    assert.equal(index.status('a').updatedAt, null)
    release.resolve()
    await index.idle()
    assert.equal(started.length, 5)
    assert.ok(started.slice(1).every((time, i) => time - started[i] >= 19))
    assert.equal(index.status('a').progress, null)
    assert.equal(index.search('a', '', 1, 'leaf').total, 3)
    assert.ok(index.status('b').updatedAt)
  } finally {
    release.resolve()
    await index.idle()
    index.close()
  }
})

test('WDM waits for OpenList transfer completion and refreshes both sides of a move', { timeout: 25000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'wdm-locator-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const contents = { '/A': [file('film.mkv'), file('other.mkv'), folder('empty')], '/A/empty': [], '/B': [] }
  const done = { copy: [], move: [] }
  const reads = []
  let omitListing = false
  const mock = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}
    let data
    if (req.url === '/api/admin/storage/list') {
      data = { content: [
        { id: 1, driver: '123 Open', mount_path: '/A' },
        { id: 2, driver: '123 Open', mount_path: '/B' },
        { id: 3, driver: '115 Cloud', mount_path: '/C' },
      ] }
    } else if (req.url === '/api/fs/list') {
      reads.push(body.path)
      assert.equal(body.refresh, true)
      if (!omitListing) data = { content: contents[body.path], total: contents[body.path].length }
    } else if (req.url === '/api/fs/copy') {
      data = { tasks: [{ id: 'copy-1' }] }
    } else if (req.url === '/api/fs/move') {
      data = { tasks: [{ id: 'move-1' }] }
    } else if (req.url === '/api/task/copy/done') {
      data = done.copy
    } else if (req.url === '/api/task/move/done') {
      data = done.move
    } else if (req.url === '/api/fs/remove') {
      contents[body.dir] = contents[body.dir].filter((entry) => !body.names.includes(entry.name))
    } else if (req.url === '/api/fs/mkdir' || req.url === '/api/fs/rename') {
      const separator = body.path.lastIndexOf('/')
      const dir = body.path.slice(0, separator)
      const old = body.path.slice(separator + 1)
      if (req.url.endsWith('/mkdir')) {
        contents[dir].push(folder(old))
        contents[body.path] = []
      } else {
        contents[dir].find((entry) => entry.name === old).name = body.name
        contents[`${dir}/${body.name}`] = contents[body.path]
        delete contents[body.path]
      }
    } else {
      res.writeHead(404).end(JSON.stringify({ code: 404, message: req.url }))
      return
    }
    res.end(JSON.stringify({ code: 200, data }))
  }).listen(0, '127.0.0.1')
  await once(mock, 'listening')
  t.after(() => { mock.close(); mock.closeAllConnections() })
  const reserve = createServer().listen(0, '127.0.0.1')
  await once(reserve, 'listening')
  const port = reserve.address().port
  await new Promise((resolve) => reserve.close(resolve))
  const server = spawn(process.execPath, ['server/index.mjs'], {
    env: {
      ...process.env, NODE_ENV: 'test', PORT: String(port), OPENLIST_TOKEN: 'test',
      OPENLIST_URL: `http://127.0.0.1:${mock.address().port}`, OPENLIST_ORIGIN: '',
      FILE_LOCATION_DB_FILE: join(root, 'locator.sqlite'), WDM_HOT_DB_PATH: join(root, 'hot.sqlite'),
      FILE_LOCATION_ACCESS_NAME: 'ExamplePerson', FILE_LOCATION_REQUIRE_ACCESS: '1',
      PAN123_PLAYBACK_DB_FILE: join(root, 'playback.sqlite'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  t.after(() => server.kill())
  const base = `http://127.0.0.1:${port}/api`
  let cookie
  const jsonPost = (body) => ({
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  async function call(path, body) {
    const init = body ? jsonPost(body) : { headers: {} }
    if (cookie) init.headers.Cookie = cookie
    const response = await fetch(base + path, init)
    const json = await response.json()
    assert.equal(json.code, 200, json.message)
    return json.data
  }
  async function until(read, match) {
    for (let attempt = 0; attempt < 120; attempt++) {
      const value = await read()
      if (match(value)) return value
      await delay(100)
    }
    throw new Error('Timed out waiting for expected state')
  }
  await until(() => fetch(`${base}/config`).catch(() => null), (response) => response?.ok)
  const mountsUrl = `${base}/file-location/mounts`
  const unlockUrl = `${base}/file-location/unlock`
  const denied = await fetch(mountsUrl)
  assert.equal(denied.status, 401)
  assert.match(denied.headers.get('cache-control'), /no-store/)
  assert.equal((await fetch(`${base}/file-location?mount=%2FA`)).status, 401)
  assert.equal((await fetch(`${base}/file-location?mount=%2FA&mode=duplicates`)).status, 401)
  assert.equal((await fetch(`${base}/file-location`, jsonPost({ mount: '/A', action: 'initialize' }))).status, 401)
  assert.equal((await fetch(unlockUrl, jsonPost({ name: 'wrong' }))).status, 401)
  const allowed = await fetch(unlockUrl, jsonPost({ name: ' exampleperson ' }))
  assert.equal(allowed.status, 200)
  const setCookie = allowed.headers.get('set-cookie')
  assert.match(setCookie, /Path=\/api\/file-location/)
  assert.match(setCookie, /HttpOnly; Secure; SameSite=Strict/)
  cookie = setCookie.split(';')[0]
  assert.equal((await fetch(mountsUrl, { headers: { Cookie: `${cookie}0` } })).status, 401)
  assert.deepEqual(await call('/file-location/mounts'), [{ path: '/A' }, { path: '/B' }])
  const query = (mount, q = 'film') => call(`/file-location?${new URLSearchParams({ mount, q })}`)
  const refreshDirectory = (path) => fetch(`${base}/file-location`, {
    ...jsonPost({ mount: '/A', action: 'update-directory', path }),
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
  })
  assert.equal((await refreshDirectory('/A/empty')).status, 409)
  for (const mount of ['/A', '/B']) {
    await call('/file-location', { mount, action: 'initialize' })
    await until(() => query(mount), (result) => !!result.updatedAt && !result.busy)
  }
  assert.deepEqual(files(await query('/A')), ['/A/film.mkv'])
  const leaf = await call('/file-location?mount=%2FA&mode=leaf')
  assert.deepEqual(files(leaf), ['/A/empty'])
  assert.equal(leaf.total, 1)
  assert.equal((await call('/file-location?mount=%2FA&mode=duplicates')).coverage.fingerprinted, 0)
  assert.equal((await fetch(`${base}/file-location?mount=%2FA&mode=invalid`, { headers: { Cookie: cookie } })).status, 400)
  const initialReads = reads.length
  async function transfer(mode, name) {
    const { jobId } = await call('/fs/transfer', { mode, src_dir: '/A', dst_dir: '/B', names: [name] })
    await until(() => call(`/fs/transfer/${jobId}`), (job) => job.state === 'done')
  }
  await transfer('copy', 'film.mkv')
  assert.deepEqual(files(await query('/B')), [])
  assert.equal(reads.length, initialReads)
  contents['/B'].push(file('film.mkv'))
  done.copy.push({ id: 'copy-1', state: 2 })
  await until(() => query('/B'), (result) => result.rows.length === 1)
  assert.deepEqual(reads.slice(initialReads), ['/B'])

  await transfer('move', 'other.mkv')
  contents['/A'] = contents['/A'].filter((entry) => entry.name !== 'other.mkv')
  contents['/B'].push(file('other.mkv'))
  done.move.push({ id: 'move-1', state: 2 })
  await until(() => query('/A', 'other'), (result) => !result.rows.length)
  await until(() => query('/B', 'other'), (result) => result.rows.length === 1)

  await call('/fs/remove', { dir: '/B', names: ['film.mkv'] })
  await until(() => query('/B'), (result) => !result.rows.length)
  assert.deepEqual(files(await query('/A')), ['/A/film.mkv'])

  const leaves = () => call('/file-location?mount=%2FA&mode=leaf')
  await call('/fs/mkdir', { path: '/A/empty/created' })
  await until(leaves, (result) => files(result).join() === '/A/empty/created')
  await call('/fs/rename', { path: '/A/empty/created', name: 'renamed' })
  await until(leaves, (result) => files(result).join() === '/A/empty/renamed')
  const { updatedAt } = await leaves()
  omitListing = true
  const queued = await call('/file-location', { mount: '/A', action: 'update' })
  assert.equal(queued.progress.phase, 'queued')
  const failed = await until(leaves, (result) => !result.busy && !!result.error)
  assert.equal(failed.progress, null)
  assert.equal(failed.updatedAt, updatedAt)
  assert.deepEqual(files(failed), ['/A/empty/renamed'])
  omitListing = false
  const beforeLocal = reads.length
  for (const path of ['/A', '/B', '/A/film.mkv', '/A/missing', '/A/empty/../empty']) {
    assert.equal((await refreshDirectory(path)).status, 400, path)
  }
  assert.equal(reads.length, beforeLocal)
  contents['/A/empty/renamed'].push(file('new.mkv'))
  contents['/A'].push(file('not-refreshed.mkv'))
  const localRefresh = await refreshDirectory('/A/empty')
  assert.equal(localRefresh.status, 202)
  assert.equal((await localRefresh.json()).data.busy, true)
  assert.equal((await refreshDirectory('/A/empty')).status, 409)
  const refreshed = await until(() => query('/A', 'new'), (result) => !result.busy)
  assert.equal(refreshed.error, '')
  assert.deepEqual(files(refreshed), ['/A/empty/renamed/new.mkv'])
  assert.deepEqual(files(await query('/A', 'not-refreshed')), [])
  assert.deepEqual(reads.slice(beforeLocal), ['/A', '/A/empty', '/A/empty/renamed'])
  for (let attempt = 0; attempt < 4; attempt++) {
    assert.equal((await fetch(unlockUrl, jsonPost({ name: 'wrong' }))).status, 401)
  }
  assert.equal((await fetch(unlockUrl, jsonPost({ name: 'wrong' }))).status, 429)
  assert.ok(await fetch(mountsUrl, { headers: { Cookie: cookie } }).then((response) => response.ok))
})
