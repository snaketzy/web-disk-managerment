import { createHmac, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isAbsolute, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { pathToFileURL } from 'node:url'

const ttl = 24 * 60 * 60
const profiles = {
  hk: { mount: '/aliyun-hk/', route: '/hk-share/', domain: 'wdm-hk-file-share-v1:' },
  dmit: { mount: '/dmit/', route: '/dmit-share/', domain: 'wdm-dmit-file-share-v1:' },
}
const seconds = (ms) => Math.floor(ms / 1000)
const now = () => seconds(Date.now())

function safeParts(path, profile) {
  if (typeof path !== 'string' || Buffer.byteLength(path) > 2048 || !path.startsWith(profile.mount)) return null
  const parts = path.slice(profile.mount.length).split('/')
  return parts.every((part) => part && part !== '.' && part !== '..' && !part.startsWith('.wdm-') &&
    !/[\\\x00-\x1f\x7f]/.test(part) && Buffer.byteLength(part) <= 255) ? parts : null
}

export const isHkShareFilePath = (path, site = 'hk') => safeParts(path, profiles[site]) !== null

function signingKey(secret) {
  if (typeof secret !== 'string' || !/^[0-9a-f]{64}$/i.test(secret)) throw new Error('Invalid Hong Kong share key')
  return Buffer.from(secret, 'hex')
}

const signature = (key, payload, profile) => createHmac('sha256', key)
  .update(profile.domain).update(payload).digest()

export function issueHkFileShare({ secret, publicOrigin, path, size, modified, clock = now, site = 'hk' }) {
  const profile = profiles[site]
  const key = signingKey(secret)
  const origin = new URL(publicOrigin)
  if (origin.protocol !== 'https:' || origin.href !== `${origin.origin}/`) throw new Error('Invalid public share origin')
  const mtime = seconds(Date.parse(modified))
  if (!safeParts(path, profile) || !Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(mtime)) {
    throw new Error('Invalid Hong Kong file metadata')
  }
  const expires = clock() + ttl
  const payload = Buffer.from(JSON.stringify([path, size, mtime, expires])).toString('base64url')
  return {
    url: `${origin.origin}${profile.route}${payload}.${signature(key, payload, profile).toString('base64url')}`,
    expiresAt: new Date(expires * 1000).toISOString(),
  }
}

function verifiedShare(key, value, time, profile) {
  if (typeof value !== 'string' || value.length > 6500 || !value.startsWith(profile.route)) return null
  const m = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(value.slice(profile.route.length))
  if (!m) return null
  const provided = Buffer.from(m[2], 'base64url')
  if (provided.toString('base64url') !== m[2] || !timingSafeEqual(provided, signature(key, m[1], profile))) return null
  try {
    const [path, size, mtime, expires] = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8'))
    if (!Number.isSafeInteger(expires) || expires <= time || expires > time + ttl) return null
    const parts = safeParts(path, profile)
    if (!parts || !Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(mtime)) return null
    return { parts, size, mtime }
  } catch {
    return null
  }
}

export async function openHkShareFile(root, parts) {
  if (process.platform !== 'linux') throw new Error('Descriptor-based share reads require Linux')
  const dirFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY
  let directory = await open('/', dirFlags)
  try {
    // Open each ancestor relative to its descriptor, so replacing a path with a symlink cannot redirect reads.
    for (const part of [...root.split('/').filter(Boolean), ...parts.slice(0, -1)]) {
      const next = await open(`/proc/self/fd/${directory.fd}/${part}`, dirFlags)
      await directory.close()
      directory = next
    }
    return await open(`/proc/self/fd/${directory.fd}/${parts.at(-1)}`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } finally {
    await directory.close()
  }
}

function parseRange(value, size) {
  if (!value) return { start: 0, end: size - 1, partial: false }
  const m = /^bytes=(\d{0,16})-(\d{0,16})$/.exec(value)
  if (!m || !size || (!m[1] && !m[2])) return null
  const first = Number(m[1])
  const last = Number(m[2])
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null
  const start = m[1] ? first : Math.max(size - last, 0)
  const end = m[1] && m[2] ? Math.min(last, size - 1) : size - 1
  return start <= end ? { start, end, partial: true } : null
}

export function createHkFileShareHandler({ secret, root, clock = now, openFile = openHkShareFile, site = 'hk' }) {
  const profile = profiles[site]
  const key = signingKey(secret)
  if (!root || !isAbsolute(root) || resolve(root) !== root || root === '/') throw new Error('Invalid Hong Kong share root')
  return async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const stop = (code) => { res.statusCode = code; res.end() }
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.setHeader('Allow', 'GET, HEAD')
      return stop(405)
    }
    const verified = verifiedShare(key, req.url, clock(), profile)
    if (!verified) return stop(404)
    let file
    try {
      file = await openFile(root, verified.parts)
      const info = await file.stat()
      if (!info.isFile() || info.size !== verified.size || seconds(info.mtimeMs) !== verified.mtime) return stop(404)
      const range = parseRange(req.headers.range, info.size)
      res.setHeader('Accept-Ranges', 'bytes')
      if (!range) {
        res.setHeader('Content-Range', `bytes */${info.size}`)
        return stop(416)
      }
      const name = encodeURIComponent(verified.parts.at(-1)).replace(/['()*]/g,
        (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
      res.statusCode = range.partial ? 206 : 200
      res.setHeader('Content-Type', 'application/octet-stream')
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${name}`)
      res.setHeader('Content-Length', range.end - range.start + 1)
      if (range.partial) res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${info.size}`)
      if (req.method === 'HEAD' || info.size === 0) return res.end()
      await pipeline(file.createReadStream({ ...range, autoClose: false }), res)
    } catch {
      if (!res.headersSent && !res.destroyed) stop(404)
      else if (!res.destroyed) res.destroy()
    } finally {
      await file?.close().catch(() => {})
    }
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.platform !== 'linux') throw new Error('The Hong Kong share server requires Linux')
  const port = Number(process.env.HK_FILE_SHARE_PORT || '3082')
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('Invalid Hong Kong share port')
  const serve = createHkFileShareHandler({
    site: process.env.WDM_FILE_SHARE_SITE || 'hk',
    secret: process.env.HK_FILE_SHARE_SECRET,
    root: process.env.HK_FILE_SHARE_ROOT,
  })
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 16_384 }, serve)
  server.maxConnections = 64
  server.listen(port, '127.0.0.1')
}
