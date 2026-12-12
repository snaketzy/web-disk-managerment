import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, linkSync, mkdtempSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createFileLocation } from './file-location.mjs'
import { createTvSnapshotStore, initializeTvSnapshotLedger } from './mdo-tv-snapshot.mjs'

const root = '/123pan/tv'
const scope = { id: '123:tv', mount: '/123pan', boundaries: [], tvSync: true }
const ordinary = { ...scope, tvSync: false }
const md5 = 'ab'.repeat(16)
const modifiedAt = '2026-12-01T00:00:00.000Z'
const hour = 60 * 60 * 1000
const dir = (name) => ({ name, is_dir: true })
const file = (name, tvFileId = '9') => ({ name, tvFileId, is_dir: false, size: 1024, modified: modifiedAt, md5 })
const contents = (store, version = store.latest().snapshotVersion) => store.items(version, { limit: 501 }).items
const paths = (rows) => rows.map((row) => row.path)

function fixture(t, { initialize = true, sourceKey = '' } = {}) {
  const work = mkdtempSync(join(tmpdir(), 'wdm-tv-snapshot-'))
  const filename = join(work, 'locator.sqlite')
  const backup = join(work, 'locator-backup.sqlite')
  const ledgerFile = join(work, 'high-water.sqlite')
  const config = { ledgerFile, accountKey: 'tv-account', sourceKey }
  const active = new Set()
  t.after(() => {
    for (const close of active) close()
    rmSync(work, { recursive: true, force: true })
  })
  if (initialize) initializeTvSnapshotLedger(config)
  const listings = new Map([['/123pan', [dir('tv'), dir('outside')]], [root, [file('a.mkv')]], ['/123pan/outside', []]])
  let clock = Date.parse(modifiedAt)
  return {
    filename, backup, config, listings,
    addHours: (hours) => { clock += hours * hour },
    open(overrides = {}, wrap = (store) => store) {
      const reads = []
      const store = createTvSnapshotStore({ ...config, now: () => clock, ...overrides })
      const index = createFileLocation({
        filename, tvSnapshots: wrap(store), scanConcurrency: 2,
        listDir(path, requestScope) {
          reads.push([path, requestScope])
          const entries = listings.get(path)
          if (!entries) throw new Error(`Cannot read ${path}`)
          return entries
        },
      })
      const close = () => { active.delete(close); index.close() }
      active.add(close)
      return {
        store, index, reads, close,
        async scan(requestScope = scope, targets = null) {
          assert.equal(index.enqueue(requestScope, targets), true)
          await index.idle()
        },
      }
    },
  }
}

test('migrates a legacy index, never guesses IDs and does not call a first partial scan full', async (t) => {
  const f = fixture(t)
  const legacy = new DatabaseSync(f.filename)
  legacy.exec(`
    CREATE TABLE locator_mount (mount TEXT PRIMARY KEY, updated TEXT NOT NULL);
    CREATE TABLE locator_entry (mount TEXT NOT NULL, path TEXT NOT NULL, name_key TEXT NOT NULL,
      size INTEGER, modified TEXT NOT NULL, is_dir INTEGER NOT NULL, PRIMARY KEY (mount, path)) WITHOUT ROWID;
    INSERT INTO locator_mount VALUES ('123:tv', 'legacy');
    INSERT INTO locator_entry VALUES ('123:tv', '/123pan/tv/legacy.mkv', 'legacy.mkv', 5, '', 0);
  `)
  legacy.close()
  const { store, index, scan, reads } = f.open()
  assert.equal(store.latest(), null)
  assert.throws(() => store.items('1', { limit: 1 }), { code: 'SNAPSHOT_NOT_READY' })
  const large = '9007199254740993'
  const giant = '9223372036854775808'
  f.listings.set(root, [
    { ...file('a.mkv', '9007199254740995'), size: null, tvByteSize: large },
    { ...file('b.mkv'), size: large, tvByteSize: null },
    { ...file('giant.mkv'), size: null, tvByteSize: giant },
  ])
  await scan(scope, [`${root}/a.mkv`, `${root}/b.mkv`, `${root}/giant.mkv`])
  assert.deepEqual(reads, [[root, scope]])
  assert.deepEqual(store.latest().coverage, {
    kind: 'partial', prefixes: [], paths: [`${root}/a.mkv`, `${root}/b.mkv`, `${root}/giant.mkv`],
  })
  const rows = store.rows('1', [`${root}/a.mkv`, `${root}/legacy.mkv`, `${root}/absent.mkv`, `${root}/giant.mkv`])
  assert.deepEqual(rows.get(`${root}/a.mkv`), {
    path: `${root}/a.mkv`, isDirectory: false, byteSize: large, modifiedAt, md5, fileId: '9007199254740995',
  })
  assert.equal(rows.get(`${root}/legacy.mkv`).fileId, null)
  assert.equal(rows.get(`${root}/giant.mkv`).byteSize, giant)
  assert.equal(rows.has(`${root}/absent.mkv`), false)
  assert.equal(typeof index.search(scope.id, 'a.mkv', 1).rows[0].size, 'number')
  assert.equal(index.search(scope.id, '', 1, 'duplicates').rows[0].copies, 2)

  f.listings.set(root, [file('untrusted.mkv')])
  await scan(ordinary)
  assert.equal(store.latest().snapshotVersion, '1')
  f.listings.set(root, [file('untrusted.mkv'), file('start.mkv')])
  await scan(scope, [`${root}/start.mkv`])
  assert.equal(store.rows('2', [`${root}/untrusted.mkv`]).get(`${root}/untrusted.mkv`).fileId, null)
})

test('coverage excludes nested mounts, publishes only relevant refreshes, and preserves success on scan failure', async (t) => {
  const f = fixture(t)
  const show = `${root}/Show`
  const nested = `${show}/OtherMount`
  const safe = `${show}/Season`
  f.listings.set(root, [dir('Show'), file('a.mkv')])
  f.listings.set(show, [dir('OtherMount'), dir('Season'), file('special.mkv')])
  f.listings.set(nested, [file('foreign.mkv')])
  f.listings.set(safe, [file('episode.mkv')])
  const { store, index, scan, reads } = f.open()
  await scan()
  assert.deepEqual(store.latest().coverage, { kind: 'full' })
  assert.ok(paths(contents(store)).includes(`${nested}/foreign.mkv`))
  const bounded = { ...scope, boundaries: [nested] }
  await scan(bounded, [`${root}/a.mkv`])
  assert.deepEqual(store.latest().coverage, { kind: 'partial', prefixes: [], paths: [`${root}/a.mkv`] })
  assert.ok(!paths(contents(store)).some((path) => path.startsWith(nested)))
  reads.length = 0
  await scan(bounded, [show])
  assert.deepEqual(store.latest().coverage, {
    kind: 'partial', prefixes: [`${safe}/`], paths: [`${show}/special.mkv`],
  })
  await scan(bounded, ['/123pan/outside', nested])
  assert.equal(store.latest().snapshotVersion, '3')
  assert.ok(!reads.some(([path]) => path === nested))

  f.listings.delete(safe)
  const before = index.status(scope.id).updatedAt
  await scan(bounded)
  assert.match(index.status(scope.id).error, /Cannot read/)
  assert.equal(index.status(scope.id).updatedAt, before)
  assert.equal(store.latest().snapshotVersion, '3')
  f.listings.set(root, [])
  await scan(bounded, [`${root}/a.mkv`])
  assert.deepEqual(store.latest().coverage, { kind: 'partial', prefixes: [], paths: [`${root}/a.mkv`] })
  assert.ok(!paths(contents(store)).includes(`${root}/a.mkv`))
})

test('versions do not mix across pages and expire 72 hours after replacement, not creation', async (t) => {
  const f = fixture(t)
  const { store, scan } = f.open()
  f.listings.set(root, [file('a.mkv'), file('b.mkv'), file('z.mkv')])
  await scan()
  const first = store.items('1', { limit: 1 }).items
  assert.deepEqual(paths(first), [`${root}/a.mkv`])
  assert.equal(store.latest().accountKey, f.config.accountKey)
  assert.equal(store.latest().scope, `${root}/`)
  assert.equal(typeof store.latest().updatedAt, 'string')
  f.addHours(100)
  assert.equal(store.latest().snapshotVersion, '1')
  assert.equal(contents(store).length, 3)
  f.listings.set(root, [file('x.mkv')])
  await scan()
  const rest = store.items('1', { after: first[0].path, limit: 3 }).items
  assert.deepEqual(paths(rest), [`${root}/b.mkv`, `${root}/z.mkv`])
  assert.deepEqual(paths(contents(store)), [`${root}/x.mkv`])
  assert.throws(() => store.items('3', { limit: 1 }), { code: 'INVALID_REQUEST' })
  assert.throws(() => store.items('02', { limit: 1 }), { code: 'INVALID_REQUEST' })
  assert.throws(() => store.items('2', { after: '/123pan/outside', limit: 1 }), { code: 'INVALID_REQUEST' })
  f.addHours(71)
  assert.equal(contents(store, '1').length, 3)
  f.addHours(1)
  assert.throws(() => contents(store, '1'), { code: 'SNAPSHOT_EXPIRED' })
  assert.equal(store.latest().snapshotVersion, '2')
})

test('real process restarts and restored SQLite copies cannot reuse versions above Number.MAX_SAFE_INTEGER', async (t) => {
  const f = fixture(t)
  const ledger = new DatabaseSync(f.config.ledgerFile)
  ledger.prepare('UPDATE tv_ledger SET high_water = ?').run('9007199254740992')
  ledger.close()
  const initial = f.open()
  await initial.scan()
  const first = initial.store.latest().snapshotVersion
  assert.equal(first, '9007199254740993')
  initial.close()
  copyFileSync(f.filename, f.backup)

  const reopened = f.open()
  assert.deepEqual(paths(contents(reopened.store, first)), [`${root}/a.mkv`])
  f.listings.set(root, [file('b.mkv')])
  await reopened.scan()
  const second = reopened.store.latest().snapshotVersion
  assert.equal(second, '9007199254740994')
  reopened.close()

  const childRead = () => JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning',
    '--input-type=module', '-e', `
      import {createTvSnapshotStore} from ${JSON.stringify(new URL('./mdo-tv-snapshot.mjs', import.meta.url).href)}
      import {createFileLocation} from ${JSON.stringify(new URL('./file-location.mjs', import.meta.url).href)}
      const [filename, config, first, timestamp] = process.argv.slice(1)
      const store = createTvSnapshotStore({...JSON.parse(config), now: () => Date.parse(timestamp)})
      const index = createFileLocation({filename, tvSnapshots: store, listDir: () => []})
      const result = { latest: store.latest()?.snapshotVersion ?? null }
      try { result.fixed = store.items(first, {limit: 1}).items[0]?.path }
      catch (error) { result.fixed = error.code }
      console.log(JSON.stringify(result))
      index.close()
    `, f.filename, JSON.stringify(f.config), first, modifiedAt], { encoding: 'utf8' }))
  assert.deepEqual(childRead(), { latest: second, fixed: `${root}/a.mkv` })
  copyFileSync(f.backup, f.filename)
  assert.deepEqual(childRead(), { latest: null, fixed: 'SNAPSHOT_EXPIRED' })
  f.addHours(100)
  const restored = f.open()
  await restored.scan()
  assert.equal(restored.store.latest().snapshotVersion, '9007199254740995')
  assert.throws(() => contents(restored.store, second), { code: 'SNAPSHOT_EXPIRED' })
  f.addHours(71)
  assert.deepEqual(paths(contents(restored.store, first)), [`${root}/a.mkv`])
  f.addHours(1)
  assert.throws(() => contents(restored.store, first), { code: 'SNAPSHOT_EXPIRED' })
})

test('a durable reservation followed by locator rollback is never reused', async (t) => {
  const f = fixture(t)
  let abort = false
  const { store, index, scan } = f.open({}, (actual) => ({
    ...actual,
    publish(db, metadata) {
      actual.publish(db, metadata)
      if (abort) throw new Error('interrupted before locator commit')
    },
  }))
  await scan()
  const firstUpdatedAt = index.status(scope.id).updatedAt
  abort = true
  f.listings.set(root, [file('b.mkv')])
  await scan()
  assert.match(index.status(scope.id).error, /interrupted/)
  assert.equal(index.status(scope.id).updatedAt, firstUpdatedAt)
  assert.equal(index.search(scope.id, 'a.mkv', 1).total, 1)
  assert.equal(store.latest(), null)
  assert.throws(() => contents(store, '2'), { code: 'SNAPSHOT_EXPIRED' })
  abort = false
  await scan()
  assert.equal(store.latest().snapshotVersion, '3')
  assert.throws(() => contents(store, '2'), { code: 'SNAPSHOT_EXPIRED' })
})

test('missing, replaced, symlinked and hardlinked ledgers fail closed without blocking unrelated scans', async (t) => {
  const f = fixture(t, { initialize: false })
  const { ledgerFile } = f.config
  const { store, index, scan } = f.open()
  await scan()
  assert.equal(store.latest(), null)
  assert.equal(index.status(scope.id).updatedAt, null)
  initializeTvSnapshotLedger(f.config)
  assert.throws(() => initializeTvSnapshotLedger(f.config), { code: 'EEXIST' })
  await scan()
  assert.equal(store.latest().snapshotVersion, '1')
  const realLedger = `${ledgerFile}.saved`
  renameSync(ledgerFile, realLedger)
  async function refusesPublication() {
    await scan()
    assert.equal(store.latest(), null)
    assert.match(index.status(scope.id).error, /not ready/)
    assert.throws(() => contents(store, '1'), { code: 'SNAPSHOT_NOT_READY' })
  }
  await refusesPublication()
  await scan({ id: 'other', mount: '/123pan/outside', boundaries: [], tvSync: true })
  assert.ok(index.status('other').updatedAt)
  for (const alias of [symlinkSync, linkSync]) {
    alias(f.filename, ledgerFile)
    await refusesPublication()
    rmSync(ledgerFile)
  }
  initializeTvSnapshotLedger(f.config)
  await refusesPublication()
  rmSync(ledgerFile)
  renameSync(realLedger, ledgerFile)
  assert.equal(store.latest().snapshotVersion, '1')
  await scan()
  assert.equal(store.latest().snapshotVersion, '2')
})

test('same account but a different source key cannot read or publish against an existing ledger', async (t) => {
  const f = fixture(t, { sourceKey: 'source-a' })
  const first = f.open()
  await first.scan()
  assert.equal(first.store.latest().snapshotVersion, '1')
  const updatedAt = first.index.status(scope.id).updatedAt
  first.close()
  const mismatched = f.open({ sourceKey: 'source-b' })
  assert.equal(mismatched.store.latest(), null)
  assert.throws(() => contents(mismatched.store, '1'), { code: 'SNAPSHOT_NOT_READY' })
  await mismatched.scan()
  assert.match(mismatched.index.status(scope.id).error, /not ready/)
  assert.equal(mismatched.index.status(scope.id).updatedAt, updatedAt)
  mismatched.close()
  const matching = f.open()
  await matching.scan()
  assert.equal(matching.store.latest().snapshotVersion, '2')
})
