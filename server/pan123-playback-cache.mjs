import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'

const MARGIN_SEC = 30 * 60
const UNKNOWN_DURATION_SEC = 3 * 60 * 60
const validDuration = (n) => Number.isFinite(n) && n > 0
const PROBE_ARGS = [
  '-v', 'error', '-rw_timeout', '5000000', '-probesize', '1048576',
  '-analyzeduration', '2000000', '-show_entries', 'format=duration',
  '-of', 'default=noprint_wrappers=1:nokey=1',
]
const EMBY_PROBE_COMMAND =
  `docker exec -i ai-emby /bin/sh -c 'IFS= read -r url && exec /usr/bin/timeout -k 1s 8s /usr/bin/ffprobe ${PROBE_ARGS.join(' ')} "$url" 2>/dev/null'`

export function probeVideoDuration(url) {
  return new Promise((resolve) => {
    execFile('ffprobe', [...PROBE_ARGS, url], {
      timeout: 8000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
    }, (error, stdout) => {
      const seconds = Number(stdout)
      resolve(!error && validDuration(seconds) ? seconds : null)
    })
  })
}

export async function probeVideoDurationOnEmby(url, exec) {
  if (typeof url !== 'string' || /[\r\n]/.test(url)) return null
  let target
  try {
    target = new URL(url)
  } catch {
    return null
  }
  if (target.protocol !== 'https:' || !target.hostname.endsWith('.cdn.123clouddisk.com') ||
      target.username || target.password || target.port) return null
  let stdout = ''
  const code = await exec(EMBY_PROBE_COMMAND, {
    input: `${target.href}\n`,
    onStdout: (chunk) => { if (stdout.length < 64) stdout += chunk.slice(0, 65) },
    timeoutMs: 10000,
  })
  const seconds = Number(stdout)
  return code === 0 && stdout.length <= 64 && validDuration(seconds) ? seconds : null
}

function openStore(filename, legacyFilename, namespace, now) {
  if (legacyFilename && path.resolve(filename) === path.resolve(legacyFilename)) {
    throw new Error('Playback SQLite and legacy JSON paths must differ')
  }
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })
  fs.closeSync(fs.openSync(filename, 'a', 0o600))
  fs.chmodSync(filename, 0o600)
  const db = new DatabaseSync(filename)
  try {
    db.exec(`
      PRAGMA busy_timeout=250;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS durations (file_id TEXT PRIMARY KEY, seconds REAL NOT NULL);
      CREATE TABLE IF NOT EXISTS signed_links (
        file_id TEXT PRIMARY KEY, url TEXT NOT NULL, signed_at INTEGER, expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS signed_links_expiry ON signed_links(expires_at);
    `)
    const getNamespace = db.prepare("SELECT value FROM metadata WHERE key='namespace'")
    const setNamespace = db.prepare("INSERT OR REPLACE INTO metadata VALUES ('namespace', ?)")
    const putDuration = db.prepare('INSERT OR REPLACE INTO durations VALUES (?, ?)')
    const putLink = db.prepare('INSERT OR REPLACE INTO signed_links VALUES (?, ?, ?, ?)')
    const purge = db.prepare('DELETE FROM signed_links WHERE expires_at <= ?')
    db.exec('BEGIN IMMEDIATE')
    const previous = getNamespace.get()
    if (!previous) {
      let legacy
      if (legacyFilename) {
        try {
          legacy = JSON.parse(fs.readFileSync(legacyFilename, 'utf8'))
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
      }
      if (legacy?.namespace === namespace) {
        for (const [id, entry] of Object.entries(legacy.entries)) {
          if (!/^[1-9][0-9]{0,18}$/.test(id) || !entry) continue
          if (validDuration(entry.durationSec)) putDuration.run(id, entry.durationSec)
          if (typeof entry.signedUrl === 'string' && entry.signedUrl &&
              Number.isSafeInteger(entry.signatureExpiresAt) && entry.signatureExpiresAt > now()) {
            putLink.run(id, entry.signedUrl, Number.isSafeInteger(entry.signedAt) ? entry.signedAt : null, entry.signatureExpiresAt)
          }
        }
      }
    } else if (previous.value !== namespace) {
      db.exec('DELETE FROM durations; DELETE FROM signed_links;')
    }
    setNamespace.run(namespace)
    purge.run(now())
    db.exec('COMMIT')
    return {
      db, putDuration, putLink, purge,
      read: db.prepare(`
        SELECT seconds AS durationSec, url AS signedUrl, expires_at AS signatureExpiresAt
        FROM (SELECT ? AS id) AS item
        LEFT JOIN durations ON durations.file_id=item.id
        LEFT JOIN signed_links ON signed_links.file_id=item.id
      `),
    }
  } catch (error) {
    db.close()
    throw error
  }
}

export function createPlaybackCache({
  filename, legacyFilename, namespace, now = Date.now, probe = probeVideoDuration, onError, maxEntries = 4096,
}) {
  const store = openStore(filename, legacyFilename, namespace, now)
  const entries = new Map()
  const refreshing = new Map()
  const probing = new Map()
  const retryProbeAfter = new Map()
  let revision = 0
  let nextPurge = now() + 3600_000
  let readPersistedLinks = true

  function remember(map, id, value) {
    map.delete(id)
    map.set(id, value)
    if (map.size > maxEntries) map.delete(map.keys().next().value)
    return value
  }

  function load(id) {
    const hit = entries.get(id)
    if (hit) return remember(entries, id, hit)
    try {
      const row = store.read.get(id)
      return remember(entries, id, readPersistedLinks ? row : { durationSec: row.durationSec })
    } catch (error) {
      onError?.(error)
      return {}
    }
  }

  function write(action) {
    try {
      action()
      return true
    } catch (error) {
      onError?.(error)
      return false
    }
  }

  function requiredSeconds(duration) {
    return Math.ceil(validDuration(duration) ? duration : UNKNOWN_DURATION_SEC) + MARGIN_SEC
  }

  async function get(id, refresh) {
    const entry = load(id)
    if (entry.signedUrl && entry.signatureExpiresAt - now() >= requiredSeconds(entry.durationSec) * 1000) {
      return entry.signedUrl
    }
    if (!refreshing.has(id)) {
      const started = revision
      const pending = Promise.resolve().then(() => refresh(requiredSeconds(load(id).durationSec))).then((link) => {
        if (revision !== started) return get(id, refresh)
        if (link.signatureExpiresAt) {
          remember(entries, id, { ...load(id), ...link })
          write(() => {
            store.putLink.run(id, link.signedUrl, link.signedAt ?? null, link.signatureExpiresAt)
            const ts = now()
            if (ts >= nextPurge) {
              nextPurge = ts + 3600_000
              store.purge.run(ts)
            }
          })
        }
        return link.signedUrl
      }).finally(() => {
        if (refreshing.get(id) === pending) refreshing.delete(id)
      })
      refreshing.set(id, pending)
    }
    return refreshing.get(id)
  }

  async function ensureDuration(id, getUrl) {
    const duration = load(id).durationSec
    if (validDuration(duration)) return duration
    if (probing.has(id)) return probing.get(id)
    if (retryProbeAfter.get(id) > now()) return null
    const pending = Promise.resolve().then(async () => {
      try {
        const seconds = await probe(await getUrl())
        if (validDuration(seconds)) {
          remember(entries, id, { ...load(id), durationSec: seconds })
          write(() => store.putDuration.run(id, seconds))
          return seconds
        }
      } catch {
        // Probing must not prevent STRM generation or playback.
      }
      remember(retryProbeAfter, id, now() + 10 * 60 * 1000)
      return null
    }).finally(() => probing.delete(id))
    probing.set(id, pending)
    return pending
  }

  return {
    get,
    ensureDuration,
    close: () => store.db.close(),
    invalidateLinks() {
      revision += 1
      refreshing.clear()
      entries.clear()
      readPersistedLinks = write(() => store.db.exec('DELETE FROM signed_links'))
    },
  }
}
