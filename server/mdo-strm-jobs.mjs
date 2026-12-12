import { closeSync, lstatSync, openSync } from 'node:fs'
import { dirname, isAbsolute, normalize } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assertPrivateRoot, sha256, StrmError } from './mdo-strm-artifact.mjs'

const delays = [1000, 5000, 30000]
const requestFields = ['episodeId', 'bindingRevision', 'accountKey', 'fileId', 'targetKey', 'relativePath']
const transientStorage = new Set(['EAGAIN', 'EBUSY', 'EINTR', 'EMFILE', 'ENFILE', 'ETIMEDOUT'])

function openPrivateDb(path) {
  try {
    closeSync(openSync(path, 'wx', 0o600))
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new StrmError('STORAGE_UNAVAILABLE')
  }
  return new DatabaseSync(path)
}

function receipt(row) {
  const { jobId, state, episodeId, bindingRevision, accountKey, fileId } = row
  const result = { jobId, state, episodeId, bindingRevision, accountKey, fileId }
  if (state === 'succeeded') {
    result.artifact = { targetKey: row.targetKey, relativePath: row.relativePath, disposition: row.disposition }
  }
  if (state === 'failed' || state === 'conflict') {
    result.errorCode = row.errorCode
    result.retryable = false
  }
  return result
}

export function createStrmJobs({ dbPath, artifact, source, allow, admit = () => undefined, now = Date.now }) {
  if (!isAbsolute(dbPath) || normalize(dbPath) !== dbPath) throw new StrmError('STORAGE_UNAVAILABLE')
  assertPrivateRoot(dirname(dbPath))
  // Kernel releases the SQLite lock on process death; never run two recovery workers on one ledger.
  const lock = openPrivateDb(`${dbPath}.worker-lock`)
  let db
  try {
    lock.exec('BEGIN IMMEDIATE')
    db = openPrivateDb(dbPath)
    db.exec(`
      PRAGMA journal_mode = DELETE;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS jobs (
        jobId TEXT PRIMARY KEY, episodeId TEXT NOT NULL, bindingRevision TEXT NOT NULL,
        accountKey TEXT NOT NULL, fileId TEXT NOT NULL, targetKey TEXT NOT NULL,
        relativePath TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
        due INTEGER NOT NULL, retries INTEGER NOT NULL DEFAULT 0,
        digest TEXT, disposition TEXT, errorCode TEXT, stageCleaned INTEGER NOT NULL DEFAULT 0
      );
      CREATE UNIQUE INDEX IF NOT EXISTS reserved_target ON jobs(targetKey, relativePath)
        WHERE digest IS NOT NULL;
    `)
  } catch (error) {
    db?.close()
    lock.close()
    throw error
  }
  const get = db.prepare('SELECT * FROM jobs WHERE jobId = ?')
  const next = db.prepare(`SELECT * FROM jobs WHERE state IN ('queued','running') ORDER BY due, rowid LIMIT 1`)
  const insert = db.prepare(`INSERT INTO jobs(jobId, ${requestFields.join(', ')}, due) VALUES (?,?,?,?,?,?,?,?)`)
  const running = db.prepare("UPDATE jobs SET state = 'running' WHERE jobId = ?")
  const owner = db.prepare('SELECT jobId FROM jobs WHERE targetKey = ? AND relativePath = ? AND digest IS NOT NULL')
  const reserve = db.prepare('UPDATE jobs SET digest = ? WHERE jobId = ?')
  const finish = db.prepare('UPDATE jobs SET state = ?, disposition = ?, errorCode = ? WHERE jobId = ?')
  const retry = db.prepare('UPDATE jobs SET due = ?, retries = retries + 1 WHERE jobId = ?')
  const cleaned = db.prepare('UPDATE jobs SET stageCleaned = 1 WHERE jobId = ?')

  function clean(row, digest) {
    try {
      artifact.cleanup(row, digest)
      cleaned.run(row.jobId)
    } catch {
      // The terminal receipt is already durable. Preserve uncertain filesystem evidence.
    }
  }

  function schedule() {
    clearTimeout(timer)
    if (!started || closing || active || workerFailed) return
    try {
      const row = next.get()
      if (row) timer = setTimeout(() => {
        void Promise.resolve().then(runDue).catch(halt)
      }, Math.max(0, row.due - now()))
    } catch (error) {
      halt(error)
    }
  }

  function halt() {
    if (workerFailed) return
    workerFailed = true
    clearTimeout(timer)
    onFault()
  }

  async function execute(row) {
    running.run(row.jobId)
    let digest = row.digest
    let disposition
    try {
      if (row.fileId.length > 19 || !allow(row)) throw new StrmError('SOURCE_UNAVAILABLE')
      const reservation = owner.get(row.targetKey, row.relativePath)
      if (reservation && reservation.jobId !== row.jobId) throw new StrmError('TARGET_CONFLICT')
      if (digest && artifact.recover(row, digest)) {
        disposition = 'recovered'
      } else {
        const content = await source(row.fileId)
        const expected = sha256(content)
        if (digest && digest !== expected) throw new StrmError('STORAGE_UNAVAILABLE')
        if (!digest) {
          reserve.run(expected, row.jobId)
          digest = expected
        }
        disposition = artifact.write(row, content, digest)
      }
    } catch (error) {
      const known = error instanceof StrmError
      const code = known && error.code === 'SOURCE_UNAVAILABLE' ? 'SOURCE_UNAVAILABLE'
        : known && error.code === 'TARGET_CONFLICT' ? 'TARGET_CONFLICT' : 'STORAGE_UNAVAILABLE'
      if (code !== 'TARGET_CONFLICT' && (known ? error.transient : transientStorage.has(error?.code)) &&
          row.retries < delays.length) {
        retry.run(now() + delays[row.retries], row.jobId)
      } else {
        finish.run(code === 'TARGET_CONFLICT' ? 'conflict' : 'failed', null, code, row.jobId)
      }
      return
    }
    finish.run('succeeded', disposition, null, row.jobId)
    clean(row, digest)
  }

  let timer, active, closing, started = false, workerFailed = false, onFault = () => {}
  function runDue() {
    if (active) return active
    if (closing || workerFailed) return Promise.resolve(false)
    const row = next.get()
    if (!row || row.due > now()) return Promise.resolve(false)
    active = execute(row).then(() => true, error => {
      halt()
      throw error
    }).finally(() => {
      active = undefined
      schedule()
    })
    return active
  }

  return {
    submit(jobId, body) {
      if (closing) throw new StrmError('STORAGE_UNAVAILABLE')
      const row = get.get(jobId)
      if (row) {
        return requestFields.every(field => row[field] === body[field])
          ? { status: 200, body: receipt(row) } : { status: 409, body: { errorCode: 'JOB_CONFLICT' } }
      }
      const errorCode = admit(body)
      if (errorCode) return { status: 400, body: { errorCode } }
      if (workerFailed) throw new StrmError('STORAGE_UNAVAILABLE')
      insert.run(jobId, ...requestFields.map(field => body[field]), now())
      const result = { status: 202, body: receipt(get.get(jobId)) }
      schedule()
      return result
    },
    get(jobId) {
      const row = get.get(jobId)
      return row && receipt(row)
    },
    runDue,
    start(onWorkerFault) {
      if (started || closing) return
      if (onWorkerFault) onFault = onWorkerFault
      started = true
      for (const row of db.prepare("SELECT * FROM jobs WHERE state = 'succeeded' AND stageCleaned = 0").all()) {
        if (allow(row)) clean(row, row.digest)
      }
      schedule()
    },
    close() {
      closing ??= (async () => {
        clearTimeout(timer)
        try {
          await active
        } finally {
          try { db.close() } finally { lock.close() }
        }
      })()
      return closing
    },
  }
}
