import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { startRestrictedTv } from './mdo-tv-restricted.mjs'
import { createTvSource, readTvOpenApiPage } from './mdo-tv-source.mjs'

const tv = '/123pan/tv'
const show = `${tv}/A/Season`
const second = `${tv}/B`
const base = '/api/internal/mdo/pan123-tv'
const pullToken = 'isolated-pull-token'
const md5 = 'a'.repeat(32)
const large = '9007199254740993'
const item = (filename, fileId, parentFileId, type = 0) => ({
  filename, fileId, parentFileId, type, trashed: 0, size: large, etag: md5, updateAt: '2026-01-01T00:00:00Z',
})
const page = (fileList = [], lastFileId = -1) => ({ fileList, lastFileId })
const response = (data, code = 0) => Response.json({ code, data })

async function configFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'wdm-w1-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise((done) => probe.close(done))
  const path = join(dir, 'config.json')
  const config = {
    accountKey: 'isolated-w1', rootFolderId: '9', allowedParents: [show, second],
    stateDir: join(dir, 'state'), credentialsFile: join(dir, 'credentials.json'),
    pullTokenFile: join(dir, 'pull-token'), port,
  }
  const write = (overrides) => writeFileSync(path, JSON.stringify({ ...config, ...overrides }))
  write()
  writeFileSync(config.credentialsFile, JSON.stringify({ clientID: 'client', clientSecret: 'secret' }))
  writeFileSync(config.pullTokenFile, `${pullToken}\n`)
  return { config, path, write }
}

const client = ({ port }) => async (route, body, token = pullToken) => {
  const res = await fetch(`http://127.0.0.1:${port}${base}${route}`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
  })
  return { status: res.status, body: await res.json() }
}

test('W1 scans only approved direct files; real HTTP versions and SQLite survive failed scans', async (t) => {
  const { config, path, write } = await configFixture(t)
  const listings = new Map([
    ['9:', page([item('tv', 10, 9, 1), item('Unrelated', 80, 9, 1)])],
    ['10:', page([item('A', 20, 10, 1), item('B', 30, 10, 1), item('Neighbor', 81, 10, 1)])],
    ['20:', page([item('Season', 40, 20, 1), item('OtherSeason', 82, 20, 1), item('ancestor-file', 60, 20)])],
    ['40:', page([item('first.mp4', 100, 40), item('Child', 83, 40, 1)], 100)],
    ['40:100', page([item('second.mp4', large, 40)])],
    ['30:', page([item('cross.mp4', 101, 30)])],
  ])
  const calls = []
  const options = { requestIntervalMs: 0, async fetchImpl(url, init) {
    const { origin, pathname, searchParams } = new URL(url)
    assert.equal(origin, 'https://open-api.123pan.com')
    assert.equal(init.redirect, 'error')
    assert.equal(init.headers.Platform, 'open_platform')
    if (pathname === '/api/v1/access_token') {
      assert.equal(init.method, 'POST')
      assert.deepEqual(JSON.parse(init.body), { clientID: 'client', clientSecret: 'secret' })
      return response({ accessToken: 'fixture' })
    }
    assert.equal(pathname, '/api/v2/file/list')
    assert.equal(init.method, 'GET')
    assert.equal(init.headers.Authorization, 'Bearer fixture')
    assert.equal(searchParams.get('limit'), '100')
    const key = `${searchParams.get('parentFileId')}:${searchParams.get('lastFileId') ?? ''}`
    calls.push(key)
    assert(listings.has(key), `unexpected upstream listing: ${key}`)
    return listings.get(key) ? response(listings.get(key)) : response(null, 429)
  } }
  const instance = await startRestrictedTv(path, options)
  try {
    const request = client(config)
    const paths = [`${show}/first.mp4`, `${show}/second.mp4`, `${second}/cross.mp4`]
    assert.equal(instance.server.address().address, '127.0.0.1')
    assert.equal((await instance.ready).error, '')
    assert.deepEqual(calls, ['9:', '10:', '20:', '40:', '40:100', '30:'])
    assert.equal((await request('/snapshots/latest', null, 'wrong')).status, 401)
    const latest = await request('/snapshots/latest')
    assert.equal(latest.status, 200)
    assert.equal(latest.body.accountKey, config.accountKey)
    assert.deepEqual(latest.body.coverage, { kind: 'partial', prefixes: [], paths })
    const snapshotVersion = latest.body.snapshotVersion
    const first = await request(`/snapshots/${snapshotVersion}/items?limit=1`)
    assert.deepEqual(first.body.items.map(({ path }) => path), paths.slice(0, 1))
    const rest = await request(`/snapshots/${snapshotVersion}/items?limit=2&cursor=${first.body.nextCursor}`)
    assert.deepEqual(rest.body.items.map(({ path }) => path), paths.slice(1))
    assert.equal(rest.body.items[0].fileId, large)
    assert.equal(rest.body.items[0].byteSize, large)
    assert.equal(rest.body.nextCursor, null)

    calls.length = 0
    const denied = [`${tv}/A/ancestor-file`, `${tv}/Neighbor/file`, `${show}/Child/file`, `${show}Extra/file`]
    const resolved = await request('/resolve', { snapshotVersion, paths: [paths[2], ...denied, paths[1]] })
    assert.deepEqual(resolved.body.results.map(({ status }) => status),
      ['resolved', ...denied.map(() => 'snapshot_mismatch'), 'resolved'])
    assert.equal(resolved.body.results.at(-1).fileId, large)
    assert.deepEqual(calls, ['9:', '10:', '30:', '20:', '40:', '40:100'])
    assert.equal((await request('/resolve', { snapshotVersion, paths: ['/123pan/outside/file'] })).status, 403)
    assert.equal(calls.length, 6)

    const db = new DatabaseSync(join(config.stateDir, 'w1-locator.sqlite'), { readOnly: true })
    const ledger = new DatabaseSync(join(config.stateDir, 'w1-ledger.sqlite'), { readOnly: true })
    try {
      const rows = db.prepare('SELECT path, is_dir FROM locator_entry ORDER BY path')
      assert.deepEqual(rows.all().map(({ path, is_dir }) => [path, is_dir]), paths.map((path) => [path, 0]))
      listings.set('40:100', null)
      calls.length = 0
      assert.match((await instance.refresh()).error, /OpenAPI request failed/)
      assert.deepEqual(calls, ['9:', '10:', '20:', '40:', '40:100'])
      assert.deepEqual(await request('/snapshots/latest'), latest)
      assert.equal(rows.all().length, 3)
      assert.equal(ledger.prepare('SELECT high_water FROM tv_ledger').get().high_water, snapshotVersion)
      listings.set('40:', page([item('Child', 83, 40, 1)]))
      listings.set('30:', page())
      assert.equal((await instance.refresh()).error, '')
      const empty = (await request('/snapshots/latest')).body
      assert.deepEqual(empty.coverage, { kind: 'unknown' })
      assert.notEqual(empty.snapshotVersion, snapshotVersion)
      assert.deepEqual(rows.all(), [])
      assert.deepEqual(await request(`/snapshots/${snapshotVersion}/items?limit=1`), first)
    } finally {
      db.close()
      ledger.close()
    }
  } finally {
    await instance.close()
  }
  write({ rootIsTv: false })
  const legacy = await startRestrictedTv(path, options)
  try { assert.equal((await legacy.ready).error, '') } finally { await legacy.close() }
  write({ rootIsTv: true })
  await assert.rejects(startRestrictedTv(path, { fetchImpl: assert.fail }), /different scope/)
  write({ allowedParents: [second] })
  await assert.rejects(startRestrictedTv(path, { fetchImpl: assert.fail }), /different scope/)
  write({ allowedParents: [`${second}/`] })
  await assert.rejects(startRestrictedTv(path, { fetchImpl: assert.fail }), /Invalid W1 configuration/)
})

test('physical TV root scans and resolves only the approved parent over isolated HTTP and SQLite', async (t) => {
  const { config, path, write } = await configFixture(t)
  write({ rootFolderId: '10', rootIsTv: true, allowedParents: [second] })
  const calls = []
  const upstream = createHttpServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1')
    const reply = (data) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 0, data }))
    if (pathname === '/api/v1/access_token' && req.method === 'POST') {
      req.resume()
      return reply({ accessToken: 'fixture' })
    }
    const parent = searchParams.get('parentFileId')
    calls.push(parent)
    if (pathname !== '/api/v2/file/list' || req.method !== 'GET') return res.writeHead(404).end()
    if (parent === '10') return reply(page([
      item('A', 20, 10, 1), item('B', 30, 10, 1), item('root.mp4', 70, 10),
    ]))
    if (parent === '30') return reply(page([item('keep.mp4', 101, 30), item('Child', 83, 30, 1)]))
    res.writeHead(403).end()
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  t.after(() => new Promise((done) => upstream.close(done)))
  const instance = await startRestrictedTv(path, { requestIntervalMs: 0, fetchImpl(input, init) {
    const { origin, pathname, search } = new URL(input)
    assert.equal(origin, 'https://open-api.123pan.com')
    return fetch(`http://127.0.0.1:${upstream.address().port}${pathname}${search}`, init)
  } })
  try {
    assert.equal((await instance.ready).error, '')
    assert.deepEqual(calls, ['10', '30'])
    const request = client(config)
    const kept = `${second}/keep.mp4`
    const { status, body } = await request('/snapshots/latest')
    assert.equal(status, 200)
    assert.deepEqual(body.coverage, { kind: 'partial', prefixes: [], paths: [kept] })

    const db = new DatabaseSync(join(config.stateDir, 'w1-locator.sqlite'), { readOnly: true })
    try {
      assert.deepEqual(db.prepare('SELECT path FROM locator_entry').all().map(({ path }) => path), [kept])
    } finally {
      db.close()
    }

    const { snapshotVersion } = body
    calls.length = 0
    const resolved = await request('/resolve', {
      snapshotVersion,
      paths: [`${tv}/root.mp4`, `${tv}/A/sibling.mp4`, kept, `${second}/Child/child.mp4`],
    })
    assert.equal(resolved.status, 200)
    assert.deepEqual(resolved.body.results.map(({ status }) => status),
      ['snapshot_mismatch', 'snapshot_mismatch', 'resolved', 'snapshot_mismatch'])
    assert.equal(resolved.body.results[2].fileId, '101')
    assert.equal((await request('/resolve', { snapshotVersion, paths: ['/123pan/outside.mp4'] })).status, 403)
    assert.deepEqual(calls, ['10', '30'])
  } finally {
    await instance.close()
  }
  write({ rootFolderId: '10', allowedParents: [second] })
  await assert.rejects(startRestrictedTv(path, { fetchImpl: assert.fail }), /different scope/)
  write({ rootIsTv: 'true' })
  await assert.rejects(startRestrictedTv(path, { fetchImpl: assert.fail }), /Invalid W1 configuration/)
})

test('restricted source rejects unapproved, missing, and aliased directory paths before reading their IDs', async () => {
  const calls = []
  const listings = new Map([
    ['9', page([item('tv', 10, 9, 1)])],
    ['10', page([item('A', 20, 10, 1), item('B', 30, 10, 1), item('File', 70, 10)])],
    ['20', page([item('Season', 40, 20, 1)])],
    ['30', page([item('Alias', 40, 30, 1)])],
    ['40', page()],
  ])
  const { listDirectory } = createTvSource({
    rootFolderId: '9', allowedParents: [show, `${second}/Alias`, `${tv}/Missing`, `${tv}/File`],
    readPage: (args) => readTvOpenApiPage({ ...args, token: 'fixture', read() {
      calls.push(args.parentId)
      return listings.get(args.parentId)
    } }),
  })
  for (const path of [tv, second, `${show}/`, `${show}/Child`, '/123pan/outside', `${show}/../B`]) {
    await assert.rejects(listDirectory(path), /not an approved TV parent/)
  }
  assert.deepEqual(calls, [])
  await assert.rejects(listDirectory(`${tv}/Missing`), /missing or not a directory/)
  await assert.rejects(listDirectory(`${tv}/File`), /missing or not a directory/)
  assert.deepEqual(await listDirectory(show), [])
  await assert.rejects(listDirectory(`${second}/Alias`), /ID reused/)
  assert.deepEqual(calls, ['9', '10', '20', '40', '30'])
})

function seedFetch(input) {
  const url = new URL(input)
  if (url.origin !== 'https://open-api.123pan.com') throw new Error('Unexpected fixture URL')
  const json = (data) => Response.json({ code: 0, data })
  if (url.pathname === '/api/v1/access_token') return json({ accessToken: 'fixture' })
  if (url.pathname !== '/api/v2/file/list') throw new Error('Unexpected fixture endpoint')
  const parent = url.searchParams.get('parentFileId')
  if (parent !== '10') throw new Error('Unexpected fixture parent')
  const row = { filename: 'sample.mp4', fileId: '11', type: 0 }
  return json({ fileList: [{ ...row, parentFileId: parent, trashed: 0, size: '1' }], lastFileId: -1 })
}

test('CLI reuses restricted state with opt-in notification and refreshes on SIGHUP', async (t) => {
  const { config, path, write } = await configFixture(t)
  write({ rootFolderId: '10', rootIsTv: true, allowedParents: [tv] })
  const seed = await startRestrictedTv(path, { fetchImpl: seedFetch, requestIntervalMs: 0 })
  try { assert.equal((await seed.ready).error, '') } finally { await seed.close() }

  const receive = createHttpServer(async (req, res) => {
    const parts = []
    for await (const part of req) parts.push(part)
    const body = JSON.parse(Buffer.concat(parts))
    receive.emit('notification', { auth: req.headers.authorization, url: req.url, body })
    res.writeHead(204).end()
  }).listen(0, '127.0.0.1')
  await once(receive, 'listening')
  const noticeToken = 'different-notify-token'
  const noticeFile = join(config.stateDir, '..', 'notification-token')
  writeFileSync(noticeFile, `${noticeToken}\n`)
  const notice = () => once(receive, 'notification', { signal: AbortSignal.timeout(8_000) })
  const first = notice()
  const preload = `data:text/javascript,${encodeURIComponent(`globalThis.fetch = ${seedFetch}`)}`
  const entry = fileURLToPath(new URL('./mdo-tv-restricted.mjs', import.meta.url))
  const child = spawn(process.execPath, ['--import', preload, entry, '--config', path], {
    env: { PATH: process.env.PATH,
      WDM_MDO_TV_NOTIFY_URL: `http://127.0.0.1:${receive.address().port}/notify`,
      WDM_MDO_TV_NOTIFY_TOKEN_FILE: noticeFile },
    stdio: 'ignore',
  })
  const exit = once(child, 'exit')
  try {
    const [sent] = await first
    const request = client(config)
    assert.equal(sent.auth, `Bearer ${noticeToken}`)
    assert.equal(sent.url, '/notify')
    assert.deepEqual(sent.body, { scope: `${tv}/`, snapshotVersion: '2', updatedAt: (await request('/snapshots/latest')).body.updatedAt })
    const next = notice()
    assert.equal(child.kill('SIGHUP'), true)
    const [reloaded] = await next
    assert.equal(reloaded.body.snapshotVersion, '3')
    assert.equal((await request('/snapshots/latest')).body.snapshotVersion, '3')
    assert.equal((await request('/snapshots/1/items')).body.items[0].path, `${tv}/sample.mp4`)
  } finally {
    child.kill('SIGTERM')
    await exit
    await new Promise((done) => receive.close(done))
  }
})
