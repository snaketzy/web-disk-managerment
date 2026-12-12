import { createHash, timingSafeEqual } from 'node:crypto'
import { constants, createWriteStream } from 'node:fs'
import { link, lstat, mkdir, mkdtemp, open, rm, rmdir, statfs, unlink } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createFeralSftpReader, FeralSftpError, isFeralPath } from './dmit-feral-sftp.mjs'

const TARGET = '/aliyun-hk'
const HOST = '127.0.0.1'
const FERAL_TIMEOUT_MS = 6 * 60 * 60_000
const LIMITS = {
  timeoutMs: 60 * 60_000, retentionMs: 24 * 60 * 60_000,
  jobs: 256, concurrent: 1, depth: 24, entries: 10_000, pages: 1_000,
  pageSize: 100, bytes: 100 * 1024 ** 3,
}
const ID = /^[a-zA-Z0-9_-]{1,128}$/
const below = (path, root) => path === root || path.startsWith(`${root}/`)
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isLink = entry => entry?.is_link || entry?.is_symlink || entry?.symlink || ['symlink', 'link'].includes(entry?.type)

class TransferError extends Error {
  constructor(message, status = 400, reason) {
    super(message)
    this.status = status
    this.reason = reason
  }
}

function segment(value) {
  if (typeof value !== 'string' || !value || value === '.' || value === '..' ||
      Buffer.byteLength(value) > 255 || /[/\\%\u0000-\u001f\u007f]/u.test(value) ||
      Buffer.from(value).toString() !== value) throw new TransferError('Invalid path component')
  return value
}

function pathParts(value) {
  if (value === '/') return []
  if (typeof value !== 'string' || !value.startsWith('/') || Buffer.byteLength(value) > 4096) {
    throw new TransferError('Invalid absolute path')
  }
  return value.slice(1).split('/').map(segment)
}

function child(parent, name) {
  const result = `${parent === '/' ? '' : parent}/${segment(name)}`
  pathParts(result)
  return result
}

function parseJob(input, limits, targetMount) {
  if (!object(input) || Object.keys(input).some(key => !['id', 'mode', 'src_dir', 'dst_dir', 'names'].includes(key)) ||
      typeof input.id !== 'string' || !ID.test(input.id) || !['copy', 'move'].includes(input.mode)) {
    throw new TransferError('Invalid job')
  }
  const { id, mode, src_dir: src, dst_dir: dst, names } = input
  pathParts(src)
  const destination = pathParts(dst).slice(1)
  if (!below(dst, targetMount) || destination.length > limits.depth) throw new TransferError('Invalid destination')
  if (mode === 'move' && src === '/') throw new TransferError('Cannot move source roots')
  if (!Array.isArray(names) || !names.length || names.length > limits.entries ||
      new Set(names.map(segment)).size !== names.length) throw new TransferError('Invalid or duplicate names')
  return { id, mode, src, dst, destination, names }
}

async function readJson(stream, limit, message, invalidStatus) {
  let size = 0
  const chunks = []
  for await (const chunk of stream || []) {
    const buffer = Buffer.from(chunk)
    size += buffer.length
    if (size > limit) throw new TransferError(message, invalidStatus === 400 ? 413 : invalidStatus)
    chunks.push(buffer)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new TransferError(message, invalidStatus)
  }
}

function validToken(token) {
  return typeof token === 'string' && /^[\x21-\x7e]+$/.test(token)
}

// Production deliberately does not expose a deletion method or use OpenList raw_url.
export function createOpenListAdapter({ origin, token, sourceRoots }) {
  const local = new URL(origin)
  if (local.protocol !== 'http:' || local.hostname !== HOST || local.username || local.password ||
      local.href !== `${local.origin}/` || !validToken(token)) throw new Error('Invalid local OpenList configuration')
  if (!Array.isArray(sourceRoots) || !sourceRoots.length) throw new Error('Configure OpenList source roots')
  for (const root of sourceRoots) {
    pathParts(root)
    if (root === '/' || below(root, TARGET) || below(root, '/dmit')) throw new Error('Invalid OpenList source root')
  }
  const roots = [...sourceRoots]
  const allowed = path => {
    pathParts(path)
    if (!roots.some(root => below(path, root))) throw new TransferError('Source is not allowlisted', 403)
  }
  const fetchLocal = (route, options) => fetch(`${local.origin}${route}`, {
    ...options, redirect: 'error', headers: { Authorization: token, ...options.headers },
  })
  const upstreamError = () => new TransferError('Local OpenList request failed', 502)
  async function metadata(route, body, signal) {
    allowed(body.path)
    const response = await fetchLocal(route, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw upstreamError()
    }
    const result = await readJson(response.body, 2 * 1024 ** 2, 'Invalid OpenList response', 502)
    if (result?.code !== 200 || !object(result.data)) throw upstreamError()
    return result.data
  }
  async function get(path, signal) {
    const entry = await metadata('/api/fs/get', { path }, signal)
    if (entry.name !== pathParts(path).at(-1) || typeof entry.is_dir !== 'boolean') throw upstreamError()
    const hashes = entry.hash_info || entry.hashinfo || {}
    return {
      entry,
      info: {
        kind: isLink(entry) ? 'symlink' : entry.is_dir ? 'directory' : 'file',
        size: entry.size, sha256: hashes.sha256 ?? hashes.SHA256,
        sha1: hashes.sha1 ?? hashes.SHA1, md5: hashes.md5 ?? hashes.MD5,
      },
    }
  }
  return {
    async checkSource(path, { signal }) {
      allowed(path)
      const root = roots.filter(candidate => below(path, candidate)).sort((a, b) => a.length - b.length)[0]
      for (let parent = dirname(path); below(parent, root); parent = dirname(parent)) {
        if ((await get(parent, signal)).info.kind !== 'directory') {
          throw new TransferError('Source ancestor is not a regular directory', 422)
        }
      }
    },
    async stat(path, { signal }) {
      return (await get(path, signal)).info
    },
    async list(path, { page, pageSize, signal }) {
      const data = await metadata('/api/fs/list', { path, page, per_page: pageSize, refresh: page === 1 }, signal)
      const items = data.content ?? []
      const offset = (page - 1) * pageSize
      if (!Number.isSafeInteger(data.total) || data.total < offset || !Array.isArray(items) ||
          items.length !== Math.min(pageSize, data.total - offset)) throw upstreamError()
      if (items.some(isLink)) throw new TransferError('Source directory contains a symbolic link', 422)
      return { names: items.map(item => item?.name), more: offset + items.length < data.total }
    },
    async open(path, { signal }) {
      const { entry, info } = await get(path, signal)
      if (info.kind !== 'file') throw new TransferError('Source is not a regular file', 422)
      const suffix = pathParts(path).map(encodeURIComponent).join('/')
      const query = typeof entry.sign === 'string' && entry.sign
        ? `?${new URLSearchParams({ sign: entry.sign })}` : ''
      const response = await fetchLocal(`/p/${suffix}${query}`, { signal, headers: { 'Accept-Encoding': 'identity' } })
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel()
        throw upstreamError()
      }
      return response.body
    },
  }
}

function inspectEntry(value, path, relative, move) {
  if (!object(value) || !['file', 'directory'].includes(value.kind)) {
    throw new TransferError('Source is not a regular file or directory', 422)
  }
  const { kind, size, identity, revision } = value
  if (move && (value.isRoot || typeof identity !== 'string' || !identity ||
      typeof revision !== 'string' || !revision)) {
    throw new TransferError('Source lacks exact revision or is a mount root', 409, 'move_unsupported')
  }
  const entry = { kind, path, relative, identity, revision }
  if (kind === 'file') {
    if (!Number.isSafeInteger(size) || size < 0) throw new TransferError('Invalid source file size', 422)
    entry.size = size
    for (const [hash, length] of [['sha256', 64], ['sha1', 40], ['md5', 32]]) {
      if (value[hash] == null || value[hash] === '') continue
      if (typeof value[hash] !== 'string' || value[hash].length !== length || !/^[a-f0-9]+$/i.test(value[hash])) {
        throw new TransferError('Invalid source checksum', 422)
      }
      entry[hash] = value[hash].toLowerCase()
    }
  }
  return entry
}

async function scan(adapter, spec, limits, signal) {
  const entries = []
  let pages = 0
  let bytes = 0
  const options = { signal }
  async function walk(parent, relative) {
    signal.throwIfAborted()
    if (entries.length >= limits.entries || relative.length > limits.depth) {
      throw new TransferError('Source tree exceeds entry or depth limit', 422)
    }
    const path = child(parent, relative.at(-1))
    const entry = inspectEntry(await adapter.stat(path, options), path, relative, spec.mode === 'move')
    entries.push(entry)
    if (entry.kind === 'file') {
      if (entry.size > limits.bytes - bytes) throw new TransferError('Source exceeds byte limit', 422)
      bytes += entry.size
      return
    }
    const seen = new Set()
    for (let page = 1; ; page++) {
      signal.throwIfAborted()
      if (++pages > limits.pages) throw new TransferError('Source exceeds pagination limit', 422)
      const data = await adapter.list(path, { page, pageSize: limits.pageSize, signal })
      if (!Array.isArray(data?.names) || typeof data.more !== 'boolean' ||
          data.names.length > limits.pageSize || (data.more && !data.names.length)) {
        throw new TransferError('Invalid source directory page', 422)
      }
      for (const name of data.names) {
        segment(name)
        if (seen.has(name)) throw new TransferError('Duplicate source directory entry', 422)
        seen.add(name)
        await walk(path, [...relative, name])
      }
      if (!data.more) break
    }
  }
  for (const name of spec.names) await walk(spec.src, [name])
  return { entries, bytes }
}

async function stageFile(adapter, entry, path, job) {
  const { signal } = job.controller
  signal.throwIfAborted()
  let bytes = 0
  const hashes = Object.fromEntries(['sha256', 'sha1', 'md5'].filter(key => entry[key]).map(key => [key, createHash(key)]))
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      bytes += chunk.length
      if (bytes > entry.size) return callback(new TransferError('Source file exceeded expected size', 422, 'checksum_failed'))
      for (const hash of Object.values(hashes)) hash.update(chunk)
      job.processedBytes += chunk.length
      callback(null, chunk)
    },
  })
  const source = await adapter.open(entry.path, { signal, entry: { ...entry } })
  await pipeline(source, meter, createWriteStream(path, { flags: 'wx', mode: 0o640 }), { signal })
  if (bytes !== entry.size || (await lstat(path)).size !== entry.size ||
      Object.entries(hashes).some(([key, hash]) => entry[key] !== hash.digest('hex'))) {
    throw new TransferError('Source file failed size or checksum verification', 422, 'checksum_failed')
  }
}

// Linux publication uses directory descriptors so a replaced ancestor cannot redirect a write via symlink.
async function withDirectory(path, action) {
  const parts = path.split(sep).filter(Boolean)
  if (process.platform !== 'linux') {
    let current = sep
    for (const part of parts) {
      current = join(current, part)
      if (!(await lstat(current)).isDirectory()) throw new TransferError('Unsafe destination or staging directory', 409)
    }
    return action(current)
  }
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
  let dir = await open(sep, flags)
  try {
    for (const part of parts) {
      const next = await open(`/proc/self/fd/${dir.fd}/${part}`, flags)
      await dir.close()
      dir = next
    }
    return await action(`/proc/self/fd/${dir.fd}`)
  } finally {
    await dir.close()
  }
}

async function nonexisting(path) {
  try {
    await lstat(path)
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw error
  }
  throw new TransferError('Target already exists; overwrite is disabled', 409, 'destination_exists')
}

async function publish({ target, stage, entries, job, spec }) {
  const created = []
  const { signal } = job.controller
  const targetPath = entry => `${spec.dst}/${entry.relative.join('/')}`
  try {
    for (const [index, entry] of entries.entries()) {
      signal.throwIfAborted()
      const dest = join(target, ...entry.relative)
      await withDirectory(dirname(dest), async parent => {
        signal.throwIfAborted()
        const path = join(parent, entry.relative.at(-1))
        if (entry.kind === 'directory') await mkdir(path, { mode: 0o755 })
        else await link(join(stage, String(index)), path)
        const item = { entry, dest }
        created.push(item)
        item.stat = await lstat(path)
      })
    }
    signal.throwIfAborted()
    job.published = true
    job.files = created.map(({ entry }) => targetPath(entry))
  } catch (error) {
    const remaining = []
    for (const { entry, dest, stat } of created.reverse()) {
      try {
        await withDirectory(dirname(dest), async parent => {
          const path = join(parent, entry.relative.at(-1))
          const current = await lstat(path)
          if (!stat || current.dev !== stat.dev || current.ino !== stat.ino) {
            throw new Error('Published entry replaced')
          }
          await (entry.kind === 'directory' ? rmdir : unlink)(path)
        })
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') remaining.push(targetPath(entry))
      }
    }
    if (remaining.length) {
      job.published = true
      job.files = remaining.reverse()
    }
    if (error.code === 'EEXIST') {
      throw new TransferError('Target already exists; overwrite is disabled', 409, 'destination_exists')
    }
    throw error
  }
}

function snapshotMatches(before, after) {
  if (before.length !== after.length) return false
  const index = new Map(after.map(entry => [entry.path, entry]))
  return before.every(entry => {
    const current = index.get(entry.path)
    return current && ['identity', 'revision', 'kind', 'size', 'sha256', 'sha1', 'md5'].every(key => current[key] === entry[key])
  })
}

// A move adapter must support atomic compare-and-delete per selected root, including
// full subtree membership and every revision. Only a confirmed true counts as removed.
async function deleteSources(adapter, roots, entries, job) {
  const { signal } = job.controller
  signal.throwIfAborted()
  job.deleting = true
  const byRoot = new Map(roots.map(root => [root, []]))
  for (const { relative, ...entry } of entries) byRoot.get(child(job.spec.src, relative[0])).push(entry)
  const undeleted = new Set(roots)
  job.undeleted = [...undeleted]
  for (const root of roots) {
    if (signal.aborted) break
    try {
      if (await adapter.deleteExact(root, byRoot.get(root), { signal }) === true) undeleted.delete(root)
    } catch {
      // A timeout or ambiguous failure is not confirmation.
    }
    job.undeleted = [...undeleted]
  }
  if (undeleted.size) throw new TransferError('Destination published; some sources were not confirmed removed', 502)
}

function publiclyVisible(job) {
  const { id, state, message, reason, processedBytes, totalBytes, files, undeleted, published } = job
  return {
    id, state, message, processedBytes, totalBytes,
    cancelable: state === 'running' && !job.deleting && !job.committed && !job.controller.signal.aborted,
    ...(reason ? { reason } : {}),
    ...(published ? { published, files } : {}),
    ...(undeleted?.length ? { undeleted } : {}),
  }
}

async function transfer(job, adapter, targetRoot, stagingRoot, limits, reservedBytes) {
  const { spec, controller: { signal } } = job
  const target = join(targetRoot, ...spec.destination)
  let roots
  let stage
  let outcome
  let failureReason = 'source_unavailable'
  try {
    roots = spec.names.map(name => child(spec.src, name))
    for (const root of roots) {
      signal.throwIfAborted()
      if (spec.mode === 'move' &&
          (typeof adapter.deleteExact !== 'function' || typeof adapter.supportsExactDelete !== 'function' ||
          await adapter.supportsExactDelete(root, { signal }) !== true)) {
        throw new TransferError('Source does not support exact revision deletion', 409, 'move_unsupported')
      }
      await adapter.checkSource?.(root, { signal })
    }
    failureReason = 'publish_failed'
    await withDirectory(target, async parent => {
      for (const name of spec.names) await nonexisting(join(parent, name))
    })
    failureReason = 'source_unavailable'
    const { entries, bytes } = await scan(adapter, spec, limits, signal)
    job.totalBytes = bytes
    job.message = 'Staging and verifying files'
    failureReason = 'publish_failed'
    await withDirectory(stagingRoot, async parent => {
      // On Linux the bare procfd path is itself a symlink; stat its directory via the open descriptor.
      const directory = await lstat(`${parent}/.`)
      if ((directory.mode & 0o077) !== 0 || directory.uid !== process.getuid()) {
        throw new TransferError('Staging root must be private to the worker', 500)
      }
      if (reservedBytes > 0n) {
        const { bavail, bsize } = await statfs(`${parent}/.`, { bigint: true })
        if (BigInt(bytes) + reservedBytes > bavail * bsize) {
          throw new TransferError('Not enough free staging space', 507, 'insufficient_space')
        }
      }
      const created = await mkdtemp(`${parent}/job-`)
      stage = join(stagingRoot, created.split('/').at(-1))
    })
    failureReason = 'source_unavailable'
    for (const [index, entry] of entries.entries()) {
      if (entry.kind === 'file') await stageFile(adapter, entry, join(stage, String(index)), job)
    }
    failureReason = 'publish_failed'
    job.message = 'Publishing verified files'
    await publish({ target, stage, entries, job, spec })
    if (spec.mode === 'move') {
      job.undeleted = roots
      job.message = 'Rechecking source revisions'
      failureReason = 'source_unavailable'
      const current = await scan(adapter, spec, limits, signal)
      if (!snapshotMatches(entries, current.entries)) {
        throw new TransferError('Source changed during transfer', 409, 'source_changed')
      }
      job.message = 'Removing exact source revisions'
      await deleteSources(adapter, roots, entries, job)
    }
    outcome = 'done'
    job.message = 'Transfer complete'
  } catch (error) {
    if (job.published && spec.mode === 'move' && !job.undeleted) job.undeleted = roots
    outcome = job.cancelRequested ? 'canceled' : 'error'
    const removeFailed = job.deleting && job.undeleted?.length
    if (outcome === 'error') {
      job.reason = removeFailed ? 'source_remove_failed'
        : signal.aborted ? 'deadline_exceeded'
        : (error instanceof TransferError ? error.reason : undefined) ?? failureReason
    }
    job.message = job.cancelRequested ? 'Transfer canceled'
      : removeFailed ? 'Destination published; some sources were not confirmed removed'
      : signal.aborted ? 'Transfer deadline exceeded'
      : error instanceof TransferError || error instanceof FeralSftpError ? error.message : 'Transfer failed'
  } finally {
    job.committed = true
    if (stage) {
      try {
        await rm(stage, { recursive: true, force: true })
      } catch {
        job.message += '; staging cleanup failed'
      }
    }
    job.state = outcome
  }
}

export function createHkTransferWorker({
  token, targetRoot, stagingRoot, adapter, targetMount = TARGET, limits: overrides = {}, feralReader,
}) {
  if (!validToken(token) || !adapter || !['stat', 'list', 'open'].every(key => typeof adapter[key] === 'function') ||
      ![TARGET, '/dmit'].includes(targetMount) ||
      (feralReader !== undefined && (targetMount !== '/dmit' || typeof feralReader !== 'function')) ||
      ![targetRoot, stagingRoot].every(path => typeof path === 'string' && isAbsolute(path) && resolve(path) === path)) {
    throw new Error('Invalid worker configuration')
  }
  if ([targetRoot, stagingRoot].includes(sep) || below(stagingRoot, targetRoot) || below(targetRoot, stagingRoot)) {
    throw new Error('Target and staging roots must be separate')
  }
  const limits = { ...LIMITS, ...overrides }
  if (Object.keys(limits).some(key => !(key in LIMITS) || !Number.isSafeInteger(limits[key]) ||
      limits[key] <= 0 || limits[key] > LIMITS[key])) throw new Error('Invalid worker limits')
  const jobs = new Map()
  const expected = createHash('sha256').update(`Bearer ${token}`).digest()
  let active = 0
  function submit(input) {
    const spec = parseJob(input, limits, targetMount)
    for (const [id, job] of jobs) {
      if (job.finishedAt && Date.now() - job.finishedAt >= limits.retentionMs) jobs.delete(id)
    }
    const signature = JSON.stringify(spec)
    const existing = jobs.get(spec.id)
    if (existing) {
      if (existing.signature !== signature) throw new TransferError('Job ID already used with different parameters', 409)
      return existing
    }
    if (active >= limits.concurrent || jobs.size >= limits.jobs) throw new TransferError('Worker is at capacity', 503)
    const job = {
      id: spec.id, spec, signature, state: 'running', message: 'Inspecting source',
      processedBytes: 0, totalBytes: 0, controller: new AbortController(),
    }
    jobs.set(job.id, job)
    active++
    const nativeFeral = feralReader && spec.mode === 'copy' &&
      (isFeralPath(spec.src) || (spec.src === '/' && spec.names.includes('feral')))
    const sourceAdapter = nativeFeral ? { ...adapter, async open(path, options) {
      if (!isFeralPath(path)) return adapter.open(path, options)
      try {
        return await feralReader(path, options)
      } catch {
        throw new TransferError('Native Feral SFTP could not open the file', 502)
      }
    } } : adapter
    const timer = setTimeout(() => job.controller.abort(), nativeFeral ? FERAL_TIMEOUT_MS : limits.timeoutMs)
    timer.unref()
    const reservedBytes = targetMount === '/dmit' ? 1024n ** 3n : 0n
    void transfer(job, sourceAdapter, targetRoot, stagingRoot, limits, reservedBytes).finally(() => {
      clearTimeout(timer)
      job.finishedAt = Date.now()
      active--
    })
    return job
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    try {
      const received = createHash('sha256').update(req.headers.authorization ?? '').digest()
      if (!timingSafeEqual(received, expected)) throw new TransferError('Unauthorized', 401)
      let job
      if (req.method === 'POST' && req.url === '/jobs') {
        job = submit(await readJson(req.iterator({ destroyOnReturn: false }), 64 * 1024, 'Invalid job body', 400))
      } else {
        const match = /^\/jobs\/([a-zA-Z0-9_-]{1,128})(\/cancel)?$/.exec(req.url ?? '')
        if (!match || req.method !== (match[2] ? 'POST' : 'GET')) throw new TransferError('Not found', 404)
        job = jobs.get(match[1])
        if (!job) throw new TransferError('Job not found', 404)
        if (match[2] && !job.cancelRequested) {
          if (!publiclyVisible(job).cancelable) throw new TransferError('Job can no longer be canceled', 409)
          job.cancelRequested = true
          job.controller.abort()
        }
      }
      reply(200, { code: 200, data: publiclyVisible(job) })
    } catch (error) {
      const { status, message } = error instanceof TransferError ? error : { status: 500, message: 'Worker request failed' }
      reply(status, { code: status, message })
    }
  })
  server.maxConnections = 64
  server.setTimeout(15_000, socket => socket.destroy())
  return {
    server,
    listen(port) {
      if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('Invalid worker port')
      return server.listen(port, HOST)
    },
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const env = process.env
  const worker = createHkTransferWorker({
    token: env.HK_TRANSFER_TOKEN,
    targetMount: env.WDM_DIRECT_TRANSFER_TARGET,
    targetRoot: env.HK_TRANSFER_TARGET_ROOT,
    stagingRoot: env.HK_TRANSFER_STAGING_ROOT,
    feralReader: env.WDM_FERAL_SFTP_ROOT === undefined ? undefined : createFeralSftpReader({
      root: env.WDM_FERAL_SFTP_ROOT,
      credentialsDirectory: env.CREDENTIALS_DIRECTORY,
      knownHostsHome: env.WDM_FERAL_KNOWN_HOSTS_HOME,
    }),
    adapter: createOpenListAdapter({
      origin: env.HK_TRANSFER_OPENLIST_ORIGIN,
      token: env.HK_TRANSFER_OPENLIST_TOKEN,
      sourceRoots: env.HK_TRANSFER_SOURCE_ROOTS?.split(','),
    }),
  })
  const port = Number(env.HK_TRANSFER_PORT ?? 3071)
  if (!port) throw new Error('Invalid worker port')
  worker.listen(port)
}
