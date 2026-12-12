import { timingSafeEqual } from 'node:crypto'
import { constants, closeSync, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, isAbsolute, normalize, sep } from 'node:path'
import { createStrmArtifact, isEntityId, isFileId, jobIdPattern, parseStrmPath } from './mdo-strm-artifact.mjs'
import { createStrmJobs } from './mdo-strm-jobs.mjs'

const host = '127.0.0.1'
const prefix = '/api/internal/mdo/strm/v1/jobs/'
const fields = ['episodeId', 'bindingRevision', 'accountKey', 'fileId', 'targetKey', 'relativePath']
const validKey = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)
const own = (record, key) => Object.hasOwn(record, key)

function fail(res, status, errorCode) {
  reply(res, status, { errorCode })
}

function reply(res, status, value) {
  const json = JSON.stringify(value)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(json),
  })
  res.end(json)
}

function readToken(path) {
  if (!isAbsolute(path) || normalize(path) !== path || realpathSync(path) !== path) throw new Error()
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 || (stat.mode & 0o077) ||
        stat.size > 1026) throw new Error()
    const token = readFileSync(fd, 'utf8').replace(/\r?\n$/, '')
    if (!/^[A-Za-z0-9._~+/-]{1,1024}={0,2}$/.test(token)) throw new Error()
    return Buffer.from(`Bearer ${token}`)
  } finally {
    closeSync(fd)
  }
}

export function readStrmConfig(env) {
  if (env.WDM_MDO_STRM_ENABLED !== '1') return null
  try {
    const {
      WDM_MDO_STRM_PORT: port = '43129', WDM_MDO_STRM_TOKEN_FILE: tokenFile,
      WDM_MDO_STRM_DB_FILE: dbPath, WDM_MDO_STRM_TARGET_ROOT: root,
      WDM_MDO_STRM_ACCOUNT_KEY: accountKey, WDM_MDO_STRM_TARGET_KEY: targetKey,
      WDM_MDO_STRM_APPROVED_SAMPLES: sampleConfig,
    } = env
    const state = dirname(dbPath)
    if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535 ||
        !validKey(accountKey) || !validKey(targetKey) || !isAbsolute(dbPath) || !isAbsolute(root) ||
        state === root || dbPath.startsWith(root + sep) || root.startsWith(state + sep) ||
        tokenFile === dbPath || tokenFile === `${dbPath}.worker-lock` || tokenFile.startsWith(root + sep)) {
      throw new Error()
    }
    const samples = JSON.parse(sampleConfig)
    if (!Array.isArray(samples) || !samples.length || samples.length > 100) throw new Error()
    const allowed = new Set()
    for (const sample of samples) {
      if (!sample || Object.keys(sample).length !== 2 || !own(sample, 'fileId') ||
          !own(sample, 'relativePath') || !isFileId(sample.fileId) || !parseStrmPath(sample.relativePath)) {
        throw new Error()
      }
      allowed.add(`${sample.fileId}:${sample.relativePath}`)
    }
    function admit(row) {
      if (row.accountKey !== accountKey) return 'ACCOUNT_UNSUPPORTED'
      if (row.targetKey !== targetKey) return 'TARGET_UNSUPPORTED'
      if (!allowed.has(`${row.fileId}:${row.relativePath}`)) return 'SAMPLE_UNAPPROVED'
    }
    return { port: Number(port), token: readToken(tokenFile), dbPath, root,
      admit, allow: row => !admit(row) }
  } catch {
    throw new Error('Invalid private T-9 configuration')
  }
}

function bodyError(body) {
  if (!body || typeof body !== 'object' || Object.keys(body).length !== fields.length ||
      !fields.every(field => own(body, field) && typeof body[field] === 'string') ||
      !isEntityId(body.episodeId) || !body.bindingRevision.length || /[\x00-\x1f\x7f]/.test(body.bindingRevision) ||
      !isFileId(body.fileId) || parseStrmPath(body.relativePath)?.episodeId !== body.episodeId) {
    return 'INVALID_REQUEST'
  }
}

async function readBody(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 8192) return null
    chunks.push(chunk)
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
}

export function createStrmHttpServer(config, jobs) {
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    const auth = Buffer.from(req.headers.authorization ?? '')
    if (auth.length !== config.token.length || !timingSafeEqual(auth, config.token)) {
      req.resume()
      return fail(res, 401, 'UNAUTHORIZED')
    }
    const jobId = req.url.startsWith(prefix) ? req.url.slice(prefix.length) : null
    if (!jobId || !['GET', 'PUT'].includes(req.method)) {
      req.resume()
      return fail(res, 404, 'NOT_FOUND')
    }
    if (!jobIdPattern.test(jobId)) {
      req.resume()
      return fail(res, 400, 'INVALID_REQUEST')
    }
    let body
    if (req.method === 'PUT') {
      try { body = await readBody(req) } catch {}
      const error = bodyError(body)
      if (error) {
        req.resume()
        return fail(res, 400, error)
      }
    } else {
      req.resume()
    }
    try {
      if (req.method === 'PUT') {
        const result = jobs.submit(jobId.toLowerCase(), body)
        return reply(res, result.status, result.body)
      }
      const result = jobs.get(jobId.toLowerCase())
      return result ? reply(res, 200, result) : fail(res, 404, 'NOT_FOUND')
    } catch {
      return fail(res, 503, 'STORAGE_UNAVAILABLE')
    }
  })
  const listen = server.listen
  server.listen = (port, callback) => listen.call(server, { host, port }, callback)
  return server
}

export async function startStrmService(config, source, onWorkerFault) {
  const artifact = createStrmArtifact(config.root)
  const jobs = createStrmJobs({ ...config, artifact, source })
  const server = createStrmHttpServer(config, jobs)
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(config.port, resolve)
    })
    jobs.start(onWorkerFault)
  } catch (error) {
    server.close()
    await jobs.close()
    throw error
  }
  return {
    async close() {
      await new Promise(resolve => server.close(resolve))
      await jobs.close()
    },
  }
}
