import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, openSync, realpathSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const scope = '/123pan/tv/'
const retentionMs = 72 * 60 * 60 * 1000
const positive = /^[1-9][0-9]*$/
const identityPattern = /^[a-f0-9-]{36}$/
const errorWith = (code, message, cause) => Object.assign(new Error(message, { cause }), { code })
const notReady = (cause) => errorWith('SNAPSHOT_NOT_READY', 'TV snapshot is not ready', cause)
const invalid = (message) => errorWith('INVALID_REQUEST', message)
const expired = () => errorWith('SNAPSHOT_EXPIRED', 'TV snapshot is no longer readable')
const sameFile = (a, b) => a && b && a.dev === b.dev && a.ino === b.ino
const isItemPath = (path) => typeof path === 'string' && path.startsWith(scope) &&
  path.slice(scope.length).split('/').every((part) => part && part !== '.' && part !== '..' && !part.includes('\0'))

function validateConfig(ledgerFile, accountKey, sourceKey) {
  if (typeof ledgerFile !== 'string' || !ledgerFile.trim() || ledgerFile === ':memory:' ||
      typeof accountKey !== 'string' || !accountKey.trim() ||
      typeof sourceKey !== 'string') throw invalid('Invalid TV snapshot ledger configuration')
}

function configureWriter(db) {
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA synchronous = EXTRA; PRAGMA fullfsync = ON')
  if (db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
    throw new Error('TV snapshot ledger requires a rollback journal')
  }
}

export function initializeTvSnapshotLedger({ ledgerFile, accountKey, sourceKey = '' }) {
  validateConfig(ledgerFile, accountKey, sourceKey)
  const filename = resolve(ledgerFile)
  closeSync(openSync(filename, 'wx', 0o600))
  // Leave an incomplete file in place on failure; never silently create a new identity.
  const db = new DatabaseSync(filename)
  try {
    configureWriter(db)
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE tv_ledger (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        identity TEXT NOT NULL, account_key TEXT NOT NULL, source_key TEXT NOT NULL, high_water TEXT NOT NULL
      )`)
    db.prepare('INSERT INTO tv_ledger VALUES (1, ?, ?, ?, ?)').run(randomUUID(), accountKey, sourceKey, '0')
    db.exec('COMMIT')
  } finally {
    db.close()
  }
  const directory = openSync(dirname(filename), 'r')
  try {
    fsyncSync(directory)
  } finally {
    closeSync(directory)
  }
}

export function createTvSnapshotStore({ ledgerFile, accountKey, sourceKey = '', now = Date.now }) {
  validateConfig(ledgerFile, accountKey, sourceKey)
  const filename = resolve(ledgerFile)
  let index
  let indexFilename

  function checkLedgerFile() {
    const ledgerStat = lstatSync(filename, { bigint: true })
    if (!ledgerStat.isFile() || ledgerStat.nlink !== 1n) throw new Error('TV snapshot ledger must be a standalone file')
    if (indexFilename !== ':memory:') {
      const canonicalIndex = realpathSync(indexFilename)
      const canonicalLedger = realpathSync(filename)
      if (sameFile(ledgerStat, statSync(canonicalIndex, { bigint: true })) ||
          ['', '-journal', '-wal', '-shm'].some((suffix) =>
            canonicalLedger + suffix === canonicalIndex || canonicalIndex + suffix === canonicalLedger)) {
        throw new Error('TV snapshot ledger must be separate from the locator database')
      }
    }
    return ledgerStat
  }

  function useLedger(write, fn) {
    let db
    try {
      const before = checkLedgerFile()
      db = new DatabaseSync(filename, { readOnly: !write })
      if (!sameFile(before, checkLedgerFile())) throw new Error('TV snapshot ledger file changed')
      if (write) {
        configureWriter(db)
        db.exec('BEGIN IMMEDIATE')
      }
      const row = db.prepare('SELECT identity, account_key, source_key, high_water FROM tv_ledger WHERE singleton = 1').get()
      const binding = index.prepare('SELECT identity FROM mdo_tv_state WHERE singleton = 1').get()
      if (!row || row.account_key !== accountKey || row.source_key !== sourceKey || !identityPattern.test(row.identity) ||
          (row.high_water !== '0' && !positive.test(row.high_water)) ||
          (binding && binding.identity !== row.identity)) throw new Error('TV snapshot ledger identity or counter is invalid')
      const result = fn(db, row)
      if (!sameFile(before, checkLedgerFile())) throw new Error('TV snapshot ledger file changed')
      if (write) db.exec('COMMIT')
      return result
    } catch (error) {
      throw notReady(error)
    } finally {
      db?.close()
    }
  }

  function attach(db, path) {
    if (index && index !== db) throw new Error('TV snapshot store is already attached')
    db.exec(`
      CREATE TABLE IF NOT EXISTS mdo_tv_state (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), identity TEXT NOT NULL, latest TEXT
      );
      CREATE TABLE IF NOT EXISTS mdo_tv_version (
        version TEXT PRIMARY KEY, updated_at TEXT NOT NULL, coverage TEXT NOT NULL, replaced_at INTEGER
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS mdo_tv_item (
        version TEXT NOT NULL REFERENCES mdo_tv_version(version), path TEXT NOT NULL,
        is_dir INTEGER NOT NULL, byte_size TEXT, modified TEXT, md5 TEXT, file_id TEXT,
        PRIMARY KEY (version, path)
      ) WITHOUT ROWID;
    `)
    index = db
    indexFilename = path === ':memory:' ? path : resolve(path)
    // Pin the ledger identity even before the first publication attempt.
    if (!db.prepare('SELECT 1 FROM mdo_tv_state WHERE singleton = 1').get()) {
      try {
        const identity = useLedger(false, (_ledger, row) => row.identity)
        db.prepare('INSERT OR IGNORE INTO mdo_tv_state VALUES (1, ?, NULL)').run(identity)
      } catch (error) {
        if (error.code !== 'SNAPSHOT_NOT_READY') throw error
        // Ordinary locator operations must not depend on ledger availability.
      }
    }
  }

  function publish(db, { mountId, updatedAt, coverage, boundaries }) {
    if (!index || db !== index || !db.isTransaction) throw new Error('TV snapshot publication requires the locator transaction')
    const timestamp = now()
    const current = db.prepare('SELECT latest FROM mdo_tv_state WHERE singleton = 1').get()?.latest
    return useLedger(true, (ledger, row) => {
      const highWater = BigInt(row.high_water)
      const localVersion = BigInt(current ?? '0')
      if (localVersion > highWater) throw new Error('TV snapshot ledger is behind the locator')
      const version = (highWater + 1n).toString()
      db.prepare('INSERT INTO mdo_tv_version VALUES (?, ?, ?, NULL)').run(version, updatedAt, JSON.stringify(coverage))
      db.prepare(`
        INSERT INTO mdo_tv_item (version, path, is_dir, byte_size, modified, md5, file_id)
        SELECT ?, e.path, e.is_dir,
          CASE WHEN e.is_dir = 0 THEN COALESCE(e.tv_byte_size,
            CASE WHEN typeof(e.size) = 'integer' AND e.size BETWEEN 0 AND 9007199254740991
              THEN CAST(e.size AS TEXT) END) END,
          NULLIF(e.modified, ''), e.md5, e.tv_file_id
        FROM locator_entry e
        WHERE e.mount = ? AND e.path > ? AND e.path < ?
          AND NOT EXISTS (SELECT 1 FROM json_each(?) b
            WHERE e.path = b.value OR instr(e.path, b.value || '/') = 1)
      `).run(version, mountId, scope, '/123pan/tv0', JSON.stringify(boundaries))
      // A restored head has no reliable replacement time; start its retention here.
      if (current) db.prepare('UPDATE mdo_tv_version SET replaced_at = ? WHERE version = ?').run(timestamp, current)
      db.prepare(`
        INSERT INTO mdo_tv_state VALUES (1, ?, ?)
        ON CONFLICT (singleton) DO UPDATE SET latest = excluded.latest
      `).run(row.identity, version)
      const cutoff = timestamp - retentionMs
      db.prepare('DELETE FROM mdo_tv_item WHERE version IN (SELECT version FROM mdo_tv_version WHERE replaced_at <= ?)').run(cutoff)
      db.prepare('DELETE FROM mdo_tv_version WHERE replaced_at <= ?').run(cutoff)
      // The ledger commits before the caller commits the locator transaction.
      ledger.prepare('UPDATE tv_ledger SET high_water = ? WHERE singleton = 1').run(version)
      return version
    })
  }

  const versionRow = (version) => index.prepare('SELECT * FROM mdo_tv_version WHERE version = ?').get(version)

  function readState() {
    if (!index) throw notReady()
    return useLedger(false, (_ledger, row) => ({
      highWater: row.high_water,
      current: index.prepare('SELECT latest FROM mdo_tv_state WHERE singleton = 1').get()?.latest,
    }))
  }

  function readIndex(fn) {
    if (!index) throw notReady()
    index.exec('BEGIN')
    try {
      const result = fn()
      index.exec('COMMIT')
      return result
    } catch (error) {
      index.exec('ROLLBACK')
      throw error
    }
  }

  function latest() {
    try {
      return readIndex(() => {
        const { current, highWater } = readState()
        if (!current || current !== highWater) return null
        const row = versionRow(current)
        return row ? {
          accountKey, scope, snapshotVersion: current, updatedAt: row.updated_at, coverage: JSON.parse(row.coverage),
        } : null
      })
    } catch (error) {
      if (error.code === 'SNAPSHOT_NOT_READY') return null
      throw error
    }
  }

  function requireVersion(version) {
    if (typeof version !== 'string' || !positive.test(version)) throw invalid('Invalid TV snapshot version')
    const { current, highWater } = readState()
    if (BigInt(version) > BigInt(highWater)) {
      if (current && current === highWater) throw invalid('Unknown TV snapshot version')
      throw notReady()
    }
    // A restored index can also carry stale retention metadata.
    if (!current || current !== highWater) throw expired()
    const row = versionRow(version)
    if (!row || (row.replaced_at !== null && now() - row.replaced_at >= retentionMs)) throw expired()
  }

  const toItem = (row) => ({
    path: row.path, isDirectory: row.is_dir === 1, byteSize: row.byte_size,
    modifiedAt: row.modified, md5: row.md5, fileId: row.file_id,
  })

  function items(version, { after = null, limit } = {}) {
    if ((after !== null && !isItemPath(after)) || !Number.isInteger(limit) || limit < 1 || limit > 501) {
      throw invalid('Invalid TV snapshot page')
    }
    return readIndex(() => {
      requireVersion(version)
      const page = index.prepare(`
        SELECT * FROM mdo_tv_item WHERE version = ? AND path > ? ORDER BY path LIMIT ?
      `).all(version, after ?? scope, limit)
      return { items: page.map(toItem) }
    })
  }

  function rows(version, paths) {
    if (!Array.isArray(paths) || paths.length > 100 || !paths.every(isItemPath)) throw invalid('Invalid TV snapshot paths')
    return readIndex(() => {
      requireVersion(version)
      const found = index.prepare(`
        SELECT * FROM mdo_tv_item WHERE version = ? AND path IN (SELECT value FROM json_each(?))
      `).all(version, JSON.stringify(paths))
      return new Map(found.map((row) => [row.path, toItem(row)]))
    })
  }

  return { attach, publish, latest, items, rows, close: () => { index = undefined; indexFilename = undefined } }
}
