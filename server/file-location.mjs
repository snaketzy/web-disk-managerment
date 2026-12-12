import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

const within = (root, path) => path === root || path.startsWith(`${root}/`)
const parentOf = (path) => path.slice(0, path.lastIndexOf('/'))
const leafOf = (path) => path.slice(path.lastIndexOf('/') + 1)
const isName = (name) => typeof name === 'string' && name && !name.includes('/') && !name.includes('\0') && name !== '.' && name !== '..'
const key = (name) => name.normalize('NFKC').toLowerCase()
const pageSize = 100
const duplicatePageSize = 25
const tvRoot = '/123pan/tv'
const maxSqliteInteger = 9223372036854775807n
const positive = /^[1-9][0-9]*$/
const safeSize = (size) => Number.isSafeInteger(size) && size >= 0
const decimalSize = (size) => {
  if (safeSize(size) || (typeof size === 'bigint' && size >= 0n)) return String(size)
  return typeof size === 'string' && /^(0|[1-9][0-9]*)$/.test(size) ? size : null
}
const sqliteSize = (size) => size && size.length <= 19 && BigInt(size) <= maxSqliteInteger ? BigInt(size) : null
const fingerprint = (item, sizeKnown, trusted) => {
  const md5 = (trusted ? item.md5 : undefined) ?? item.hash_info?.md5 ?? item.hashinfo?.md5
  return !item.is_dir && (trusted || sizeKnown) &&
    typeof md5 === 'string' && /^[a-f0-9]{32}$/i.test(md5) ? md5.toLowerCase() : null
}

export function createFileLocation({
  filename, listDir, scanConcurrency = 1, readIntervalMs = 0, tvSnapshots, onTvSnapshot, fixedTvParents,
}) {
  const fixed = fixedTvParents !== undefined
  if (fixed && (!tvSnapshots || !Array.isArray(fixedTvParents) || !fixedTvParents.length ||
    !Array.from(fixedTvParents).every((path) => typeof path === 'string' && within(tvRoot, path) &&
      path.slice(1).split('/').every((part) => isName(part) && !part.includes('\\'))))) {
    throw new Error('Invalid fixed TV scan parents')
  }
  const fixedParents = fixed ? [...new Set(fixedTvParents)] : null
  let db
  const states = new Map()
  let queue = Promise.resolve()
  let readGate = Promise.resolve()
  let lastReadStartedAt = -Infinity

  async function readDir(path, scope) {
    if (readIntervalMs > 0) {
      // Serialize request starts, not the requests themselves.
      const turn = readGate.then(async () => {
        let remaining
        while ((remaining = lastReadStartedAt + readIntervalMs - performance.now()) > 0) {
          await delay(Math.ceil(remaining))
        }
        lastReadStartedAt = performance.now()
      })
      readGate = turn
      await turn
    }
    return listDir(path, scope)
  }

  function open() {
    if (db) return db
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
    db = new DatabaseSync(filename)
    db.exec(`
      CREATE TABLE IF NOT EXISTS locator_mount (mount TEXT PRIMARY KEY, updated TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS locator_entry (
        mount TEXT NOT NULL, path TEXT NOT NULL, name_key TEXT NOT NULL,
        size INTEGER, modified TEXT NOT NULL, is_dir INTEGER NOT NULL, md5 TEXT, tv_file_id TEXT, tv_byte_size TEXT,
        PRIMARY KEY (mount, path)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS locator_dir_path ON locator_entry (mount, path) WHERE is_dir = 1;
    `)
    const columns = new Set(db.prepare('PRAGMA table_info(locator_entry)').all().map(({ name }) => name))
    if (!columns.has('md5')) {
      db.exec('ALTER TABLE locator_entry ADD COLUMN md5 TEXT')
    }
    if (!columns.has('tv_file_id')) {
      db.exec('ALTER TABLE locator_entry ADD COLUMN tv_file_id TEXT')
    }
    if (!columns.has('tv_byte_size')) {
      db.exec('ALTER TABLE locator_entry ADD COLUMN tv_byte_size TEXT')
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS locator_md5 ON locator_entry (mount, md5, size)
        WHERE is_dir = 0 AND md5 IS NOT NULL;
      CREATE TEMP TABLE locator_stage (
        path TEXT PRIMARY KEY, name_key TEXT NOT NULL,
        size INTEGER, modified TEXT NOT NULL, is_dir INTEGER NOT NULL, md5 TEXT, tv_file_id TEXT, tv_byte_size TEXT
      ) WITHOUT ROWID;
    `)
    tvSnapshots?.attach(db, filename)
    return db
  }

  const updatedAt = (mount) => open().prepare('SELECT updated FROM locator_mount WHERE mount = ?').get(mount)?.updated ?? null

  function status(mount) {
    const state = states.get(mount)
    const busy = !!state?.pending
    const progress = busy ? { ...(state.progress ?? { phase: 'queued', scanned: 0, discovered: 0 }) } : null
    return { updatedAt: updatedAt(mount), busy, error: state?.error ?? '', progress }
  }

  function hasDirectory({ id, mount, boundaries }, path) {
    return typeof path === 'string' && path !== mount && within(mount, path) &&
      path.slice(1).split('/').every((part) => isName(part) && !part.includes('\\')) &&
      !boundaries.some((boundary) => within(boundary, path)) &&
      !!open().prepare('SELECT 1 FROM locator_entry WHERE mount = ? AND path = ? AND is_dir = 1').get(id, path)
  }

  function search(mount, term, page, mode = 'all') {
    if (mode === 'duplicates') return duplicates(mount, term, page)
    const matches = `
      e.mount = ? AND instr(e.name_key, ?) > 0
      ${mode === 'leaf' ? `AND e.is_dir = 1 AND NOT EXISTS (
        SELECT 1 FROM locator_entry child
        WHERE child.mount = e.mount AND child.path >= e.path || '/' AND child.path < e.path || '0'
          AND child.is_dir = 1
      )` : ''}
    `
    const connection = open()
    const args = [mount, key(term.trim())]
    const { total } = connection.prepare(`SELECT count(*) AS total FROM locator_entry e WHERE ${matches}`).get(...args)
    const rows = connection.prepare(`
      WITH page AS MATERIALIZED (
        SELECT mount, path, size, modified, is_dir FROM locator_entry e
        WHERE ${matches} ORDER BY path LIMIT ? OFFSET ?
      )
      SELECT path, CASE WHEN p.is_dir = 1 THEN (
        SELECT CASE WHEN count(*) = count(CASE WHEN typeof(f.size) = 'integer' AND f.size >= 0 THEN 1 END)
          THEN total(f.size) END
        FROM locator_entry f
        WHERE f.mount = p.mount AND f.path >= p.path || '/' AND f.path < p.path || '0'
          AND f.is_dir = 0
      ) WHEN p.size > 9007199254740991 THEN CAST(p.size AS REAL)
        ELSE p.size END AS size, modified, is_dir AS isDir
      FROM page p ORDER BY path
    `).all(...args, pageSize, (page - 1) * pageSize)
    return { ...status(mount), rows, total, hasMore: total > page * pageSize }
  }

  function duplicates(mount, term, page) {
    const connection = open()
    const filter = key(term.trim())
    const { files, fingerprinted } = connection.prepare(`
      SELECT count(*) AS files, count(CASE WHEN typeof(size) = 'integer' THEN md5 END) AS fingerprinted
      FROM locator_entry WHERE mount = ? AND is_dir = 0
    `).get(mount)
    const groups = `
      SELECT md5, size AS exact_size, count(*) AS copies FROM locator_entry
      WHERE mount = ? AND is_dir = 0 AND md5 IS NOT NULL AND typeof(size) = 'integer'
      GROUP BY md5, size HAVING count(*) > 1 AND max(instr(name_key, ?)) > 0
    `
    const { total } = connection.prepare(`SELECT count(*) AS total FROM (${groups})`).get(mount, filter)
    const members = connection.prepare(`
      SELECT path, modified FROM locator_entry
      WHERE mount = ? AND is_dir = 0 AND md5 = ? AND size = ? ORDER BY path
    `)
    const rows = connection.prepare(`
      ${groups} ORDER BY copies DESC, md5, exact_size LIMIT ? OFFSET ?
    `)
    rows.setReadBigInts(true)
    const groupsPage = rows.all(mount, filter, duplicatePageSize, (page - 1) * duplicatePageSize)
      .map(({ md5, exact_size, copies }) => ({
        md5, size: Number(exact_size), copies: Number(copies), members: members.all(mount, md5, exact_size),
      }))
    return {
      ...status(mount), rows: groupsPage, total, hasMore: total > page * duplicatePageSize,
      coverage: { files, fingerprinted, unknown: files - fingerprinted },
    }
  }

  async function refresh(scope, paths, progress) {
    const { id, mount, boundaries } = scope
    const tvSync = scope.tvSync === true && mount === '/123pan'
    const connection = open()
    connection.exec('DELETE FROM locator_stage')
    const insert = connection.prepare('INSERT INTO locator_stage VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    const dirs = new Map()
    const walkedTvDirs = new Set()
    const verifiedTvPaths = new Set()
    const excluded = (path) => boundaries.some((boundary) => within(boundary, path))
    const stage = (path, item) => {
      const trusted = tvSync && within(tvRoot, path)
      const byteSize = trusted && !item.is_dir ? decimalSize(item.tvByteSize ?? item.size) : null
      const size = item.is_dir ? null : trusted ? sqliteSize(byteSize) : item.size ?? null
      const fileId = trusted && !item.is_dir && typeof item.tvFileId === 'string' && positive.test(item.tvFileId)
        ? item.tvFileId : null
      insert.run(path, key(item.name), size, item.modified || '', item.is_dir ? 1 : 0,
        fingerprint(item, safeSize(item.size), trusted), fileId, byteSize)
      if (trusted && path !== tvRoot && !item.is_dir) verifiedTvPaths.add(path)
    }
    async function walk(dir) {
      const pending = [dir]
      progress.discovered++
      while (pending.length) {
        const batch = pending.splice(-scanConcurrency)
        // Settle earlier reads before letting the queue start another refresh after a failure.
        const listings = await Promise.allSettled(batch.map((path) => readDir(path, scope)))
        for (const [i, listing] of listings.entries()) {
          if (listing.status === 'rejected') throw listing.reason
          const current = batch[i]
          for (const item of listing.value) {
            if (!isName(item.name)) throw new Error('Cloud directory contains an invalid entry name')
            const path = `${current}/${item.name}`
            if (excluded(path)) continue
            stage(path, item)
            if (item.is_dir) {
              pending.push(path)
              progress.discovered++
            }
          }
          if (tvSync && within(tvRoot, current)) walkedTvDirs.add(current)
          progress.scanned++
        }
      }
    }
    const targets = paths ? [...new Set(paths)]
      .filter((path) => path !== mount && within(mount, path) && !excluded(path))
      .sort((a, b) => a.length - b.length) : []
    const roots = targets.filter((path, index) => !targets.slice(0, index).some((root) => within(root, path)))
    if (fixed) {
      for (const dir of fixedParents) {
        if (excluded(dir)) throw new Error('Fixed TV parent is outside the scan scope')
        progress.discovered++
        for (const item of await readDir(dir, scope)) {
          if (!isName(item.name)) throw new Error('Cloud directory contains an invalid entry name')
          if (item.is_dir) continue
          const path = `${dir}/${item.name}`
          if (!excluded(path)) stage(path, item)
        }
        progress.scanned++
      }
    } else if (!paths) await walk(mount)
    else for (const target of roots) {
      const dir = parentOf(target)
      if (!dirs.has(dir)) {
        progress.discovered++
        dirs.set(dir, await readDir(dir, scope))
        progress.scanned++
      }
      const item = dirs.get(dir).find((entry) => entry.name === leafOf(target))
      if (!item) {
        if (tvSync && target !== tvRoot && within(tvRoot, target)) verifiedTvPaths.add(target)
        continue
      }
      stage(target, item)
      if (item.is_dir) await walk(target)
    }

    let coverage
    if (fixed) {
      const exact = [...verifiedTvPaths].sort()
      coverage = exact.length ? { kind: 'partial', prefixes: [], paths: exact } : { kind: 'unknown' }
    } else if (tvSnapshots && tvSync && !excluded(tvRoot) && (!paths || roots.some((root) => within(tvRoot, root)))) {
      const nested = boundaries.filter((boundary) => within(tvRoot, boundary))
      if (walkedTvDirs.has(tvRoot) && nested.length === 0) {
        coverage = { kind: 'full' }
      } else {
        const safeDirs = new Set([...walkedTvDirs].filter((dir) => !nested.some((boundary) => within(dir, boundary))))
        const prefixes = [...safeDirs].filter((dir) => !safeDirs.has(parentOf(dir))).sort().map((dir) => `${dir}/`)
        const exact = [...verifiedTvPaths].filter((path) => !safeDirs.has(parentOf(path))).sort()
        coverage = prefixes.length || exact.length ? { kind: 'partial', prefixes, paths: exact } : { kind: 'unknown' }
      }
    }

    // Publish only after every requested directory has been read successfully.
    let snapshot
    connection.exec('BEGIN IMMEDIATE')
    try {
      if (!paths) connection.prepare('DELETE FROM locator_entry WHERE mount = ?').run(id)
      else {
        const remove = connection.prepare(`
          DELETE FROM locator_entry WHERE mount = ? AND (path = ? OR (path >= ? AND path < ?))
        `)
        for (const root of roots) remove.run(id, root, `${root}/`, `${root}0`)
      }
      connection.prepare(`
        INSERT INTO locator_entry (mount, path, name_key, size, modified, is_dir, md5, tv_file_id, tv_byte_size)
        SELECT ?, path, name_key, size, modified, is_dir, md5, tv_file_id, tv_byte_size FROM locator_stage
      `).run(id)
      const updated = new Date().toISOString()
      connection.prepare('INSERT OR REPLACE INTO locator_mount VALUES (?, ?)').run(id, updated)
      if (coverage) {
        const snapshotVersion = tvSnapshots.publish(connection, { mountId: id, updatedAt: updated, coverage, boundaries })
        snapshot = { snapshotVersion, updatedAt: updated }
      }
      connection.exec('COMMIT')
    } catch (error) {
      connection.exec('ROLLBACK')
      throw error
    } finally {
      connection.exec('DELETE FROM locator_stage')
    }
    if (snapshot && onTvSnapshot) {
      void Promise.resolve().then(() => onTvSnapshot(snapshot))
        .catch(() => console.warn('[mdo-tv-notify] post-commit dispatch failed'))
    }
  }

  function enqueue(scope, paths = null) {
    const { id } = scope
    if (fixed && (paths !== null || scope.mount !== '/123pan' || scope.tvSync !== true)) {
      throw new Error('Fixed TV scans require a full replacement of the restricted scope')
    }
    const state = states.get(id) ?? { pending: 0, error: '' }
    if (!paths && state.pending) return false
    if (paths && !state.pending && !updatedAt(id)) return false
    state.pending++
    if (!paths) state.error = ''
    states.set(id, state)
    queue = queue.then(async () => {
      const progress = { phase: 'scanning', scanned: 0, discovered: 0 }
      state.error = ''
      state.progress = progress
      try {
        if (!paths || updatedAt(id)) await refresh(scope, paths, progress)
      } catch (error) {
        state.error = error.message
      } finally {
        state.progress = null
        state.pending--
      }
    })
    return true
  }

  if (tvSnapshots) open()
  return {
    status, search, hasDirectory, enqueue, idle: () => queue, close: () => {
      tvSnapshots?.close()
      db?.close()
    },
  }
}
