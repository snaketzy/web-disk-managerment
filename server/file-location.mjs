import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'

const within = (root, path) => path === root || path.startsWith(`${root}/`)
const parentOf = (path) => path.slice(0, path.lastIndexOf('/'))
const leafOf = (path) => path.slice(path.lastIndexOf('/') + 1)
const isName = (name) => typeof name === 'string' && name && !name.includes('/') && name !== '.' && name !== '..'
const key = (name) => name.normalize('NFKC').toLowerCase()
const pageSize = 100
const duplicatePageSize = 25
const fingerprint = (item) => {
  const md5 = item.hash_info?.md5 ?? item.hashinfo?.md5
  return !item.is_dir && Number.isSafeInteger(item.size) && item.size >= 0 &&
    typeof md5 === 'string' && /^[a-f0-9]{32}$/i.test(md5) ? md5.toLowerCase() : null
}

export function createFileLocation({ filename, listDir, scanConcurrency = 1, readIntervalMs = 0 }) {
  let db
  const states = new Map()
  let queue = Promise.resolve()
  let readGate = Promise.resolve()
  let lastReadStartedAt = -Infinity

  async function readDir(path) {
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
    return listDir(path)
  }

  function open() {
    if (db) return db
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
    db = new DatabaseSync(filename)
    db.exec(`
      CREATE TABLE IF NOT EXISTS locator_mount (mount TEXT PRIMARY KEY, updated TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS locator_entry (
        mount TEXT NOT NULL, path TEXT NOT NULL, name_key TEXT NOT NULL,
        size INTEGER, modified TEXT NOT NULL, is_dir INTEGER NOT NULL, md5 TEXT,
        PRIMARY KEY (mount, path)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS locator_dir_path ON locator_entry (mount, path) WHERE is_dir = 1;
    `)
    if (!db.prepare('PRAGMA table_info(locator_entry)').all().some(({ name }) => name === 'md5')) {
      db.exec('ALTER TABLE locator_entry ADD COLUMN md5 TEXT')
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS locator_md5 ON locator_entry (mount, md5, size)
        WHERE is_dir = 0 AND md5 IS NOT NULL;
      CREATE TEMP TABLE locator_stage (
        path TEXT PRIMARY KEY, name_key TEXT NOT NULL,
        size INTEGER, modified TEXT NOT NULL, is_dir INTEGER NOT NULL, md5 TEXT
      ) WITHOUT ROWID;
    `)
    return db
  }

  const updatedAt = (mount) => open().prepare('SELECT updated FROM locator_mount WHERE mount = ?').get(mount)?.updated ?? null

  function status(mount) {
    const state = states.get(mount)
    const busy = !!state?.pending
    const progress = busy ? { ...(state.progress ?? { phase: 'queued', scanned: 0, discovered: 0 }) } : null
    return { updatedAt: updatedAt(mount), busy, error: state?.error ?? '', progress }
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
      ) ELSE p.size END AS size, modified, is_dir AS isDir
      FROM page p ORDER BY path
    `).all(...args, pageSize, (page - 1) * pageSize)
    return { ...status(mount), rows, total, hasMore: total > page * pageSize }
  }

  function duplicates(mount, term, page) {
    const connection = open()
    const filter = key(term.trim())
    const { files, fingerprinted } = connection.prepare(`
      SELECT count(*) AS files, count(md5) AS fingerprinted
      FROM locator_entry WHERE mount = ? AND is_dir = 0
    `).get(mount)
    const groups = `
      SELECT md5, size, count(*) AS copies FROM locator_entry
      WHERE mount = ? AND is_dir = 0 AND md5 IS NOT NULL
      GROUP BY md5, size HAVING count(*) > 1 AND max(instr(name_key, ?)) > 0
    `
    const { total } = connection.prepare(`SELECT count(*) AS total FROM (${groups})`).get(mount, filter)
    const members = connection.prepare(`
      SELECT path, modified FROM locator_entry
      WHERE mount = ? AND is_dir = 0 AND md5 = ? AND size = ? ORDER BY path
    `)
    const rows = connection.prepare(`
      ${groups} ORDER BY copies DESC, md5, size LIMIT ? OFFSET ?
    `).all(mount, filter, duplicatePageSize, (page - 1) * duplicatePageSize)
      .map((group) => ({ ...group, members: members.all(mount, group.md5, group.size) }))
    return {
      ...status(mount), rows, total, hasMore: total > page * duplicatePageSize,
      coverage: { files, fingerprinted, unknown: files - fingerprinted },
    }
  }

  async function refresh(scope, paths, progress) {
    const { id, mount, boundaries } = scope
    const connection = open()
    connection.exec('DELETE FROM locator_stage')
    const insert = connection.prepare('INSERT INTO locator_stage VALUES (?, ?, ?, ?, ?, ?)')
    const dirs = new Map()
    const excluded = (path) => boundaries.some((boundary) => within(boundary, path))
    const stage = (path, item) => {
      insert.run(path, key(item.name), item.is_dir ? null : item.size ?? null, item.modified || '',
        item.is_dir ? 1 : 0, fingerprint(item))
    }
    async function walk(dir) {
      const pending = [dir]
      progress.discovered++
      while (pending.length) {
        const batch = pending.splice(-scanConcurrency)
        // Settle earlier reads before letting the queue start another refresh after a failure.
        const listings = await Promise.allSettled(batch.map(readDir))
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
          progress.scanned++
        }
      }
    }
    const targets = paths ? [...new Set(paths)]
      .filter((path) => path !== mount && within(mount, path) && !excluded(path))
      .sort((a, b) => a.length - b.length) : []
    const roots = targets.filter((path, index) => !targets.slice(0, index).some((root) => within(root, path)))
    if (!paths) await walk(mount)
    else for (const target of roots) {
      const dir = parentOf(target)
      if (!dirs.has(dir)) {
        progress.discovered++
        dirs.set(dir, await readDir(dir))
        progress.scanned++
      }
      const item = dirs.get(dir).find((entry) => entry.name === leafOf(target))
      if (!item) continue
      stage(target, item)
      if (item.is_dir) await walk(target)
    }

    // Publish only after every requested directory has been read successfully.
    connection.exec('BEGIN')
    try {
      if (!paths) connection.prepare('DELETE FROM locator_entry WHERE mount = ?').run(id)
      else {
        const remove = connection.prepare(`
          DELETE FROM locator_entry WHERE mount = ? AND (path = ? OR (path >= ? AND path < ?))
        `)
        for (const root of roots) remove.run(id, root, `${root}/`, `${root}0`)
      }
      connection.prepare(`
        INSERT INTO locator_entry (mount, path, name_key, size, modified, is_dir, md5)
        SELECT ?, path, name_key, size, modified, is_dir, md5 FROM locator_stage
      `).run(id)
      connection.prepare('INSERT OR REPLACE INTO locator_mount VALUES (?, ?)').run(id, new Date().toISOString())
      connection.exec('COMMIT')
    } catch (error) {
      connection.exec('ROLLBACK')
      throw error
    } finally {
      connection.exec('DELETE FROM locator_stage')
    }
  }

  function enqueue(scope, paths = null) {
    const { id } = scope
    const state = states.get(id) ?? { pending: 0, error: '' }
    if (!paths && state.pending) return false
    if (paths && !state.pending && !updatedAt(id)) return false
    state.pending++
    if (!paths) state.error = ''
    states.set(id, state)
    queue = queue.then(async () => {
      const progress = { phase: 'scanning', scanned: 0, discovered: 0 }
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

  return { status, search, enqueue, idle: () => queue, close: () => db?.close() }
}
