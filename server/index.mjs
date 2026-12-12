import dotenv from 'dotenv'
import express from 'express'
import multer from 'multer'
import { Client as SshClient } from 'ssh2'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import { Duplex } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { searchPan168 } from './pan168.mjs'
import { createHotChartStore } from './hot-chart-store.mjs'
import { hotChartHandler, startHotChartScheduler } from './hot-chart-service.mjs'
import { scanFeralBatch, uploadFeralBatch, validBatchName } from './feral-pan123-batch.mjs'
import { createPlaybackCache, probeVideoDurationOnEmby } from './pan123-playback-cache.mjs'
import { createFileLocation } from './file-location.mjs'
import { fileLocationScopeId } from './file-location-scope.mjs'
import { createTvNotifier } from './mdo-tv-notify.mjs'
import { registerEmbyCategories } from './emby-categories.mjs'
import { isStrmTarget, requireStrmMount, STRM_MOUNT } from './strm-storage.mjs'
import { classifyHkDestination, createHkTransferClient } from './hk-transfer-client.mjs'
import { isHkShareFilePath, issueHkFileShare } from './hk-file-share.mjs'
import { readDmitTransferStatus } from './dmit-transfer-status.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

// 按环境加载变量：先加载 .env.<NODE_ENV>（若存在，优先级更高），再用 .env 兜底。
// dotenv 不覆盖已存在的变量，因此 .env.<NODE_ENV> 会优先于 .env。
// 开发（development）默认连本地 OpenList，生产（production）默认连线上 OpenList。
const NODE_ENV = process.env.NODE_ENV || 'development'
const isProd = NODE_ENV === 'production'
const tvProtocolTest = NODE_ENV === 'test' && !!process.env.WDM_MDO_TV_SYNC_TEST_123_URL
if (!tvProtocolTest) {
  dotenv.config({ path: path.join(ROOT, `.env.${NODE_ENV}`) })
  dotenv.config({ path: path.join(ROOT, '.env') })
}

const strmOnly = process.env.WDM_MDO_STRM_ONLY === '1'
const strmEnabled = process.env.WDM_MDO_STRM_ENABLED === '1'
// Reject conflicting modes before opening state, scheduling work, or checking upstream credentials.
if (strmOnly && !strmEnabled) {
  throw new Error('WDM_MDO_STRM_ONLY requires WDM_MDO_STRM_ENABLED=1')
}
if (strmOnly && ['WDM_MDO_TV_SYNC_PORT', 'WDM_MDO_TV_NOTIFY_URL', 'WDM_MDO_TV_NOTIFY_TOKEN_FILE']
  .some(name => process.env[name]?.trim())) {
  throw new Error('WDM_MDO_STRM_ONLY cannot be combined with TV sync or notification configuration')
}
const startBackground = !strmOnly && NODE_ENV !== 'test'

const PORT = Number(process.env.PORT || 3001)
const DEFAULT_OPENLIST_URL = isProd ? 'https://openlist.laybackzzz.com' : 'http://127.0.0.1:5244'
const OPENLIST_URL = (process.env.OPENLIST_URL || DEFAULT_OPENLIST_URL).replace(/\/+$/, '')
// 可选：服务器到 OpenList 的 API 请求改走源站直连，绕过 Cloudflare 对其回源请求约 100s 的超时
// （大文件/大目录的同挂载移动/复制为同步执行，实测可达 2 分钟，会被 Cloudflare 以 524 掐断）。
//   OPENLIST_ORIGIN 例：http://45.32.56.92（Vultr 源站）或 http://127.0.0.1:5244（与 OpenList 同机时）
//   OPENLIST_HOST   例：openlist.laybackzzz.com（源站 Nginx 需正确的 Host 才能路由；同机走 127.0.0.1 时可不填）
// 注意：OPENLIST_URL 仍保持对外公开地址，用于生成浏览器可直接打开的 raw_url。
const OPENLIST_ORIGIN = (process.env.OPENLIST_ORIGIN || '').replace(/\/+$/, '')
const OPENLIST_HOST = (process.env.OPENLIST_HOST || '').trim()
const TOKEN = (process.env.OPENLIST_TOKEN || '').trim()

// 仅用于校验旧 STRM 的解析请求。
const STRM_SIGN_SECRET = (process.env.STRM_SIGN_SECRET || TOKEN || 'wdm-strm').trim()
const STRM_FILE_ID_SECRET = (process.env.STRM_SIGN_SECRET || '').trim() || TOKEN
const STRM_FILE_ID_ORIGIN = (process.env.STRM_FILE_ID_ORIGIN || 'https://wdm.laybackzzz.com').trim()
const STRM_FILE_ID_PATTERN = /^[1-9][0-9]{0,18}$/

// 123 直链 URL 鉴权：账号在「直链 -> 基础功能配置 -> URL鉴权」里设置的鉴权密钥。
// 开启鉴权后，开放平台 API 返回的直链不带 auth_key，需调用方自行签名追加，否则 CDN 返回
// 403（{"code":1026,"message":"鉴权失败,未发现 auth_key"}）。
// 算法：auth_key = <expire>-<rand>-<uid>-<md5(解码后的URL路径-expire-rand-uid-鉴权密钥)>
const PAN123_AUTH_KEY = (process.env.PAN123_AUTH_KEY || '').trim()
// 签名有效期（秒）：需覆盖单次播放（含暂停后 seek 复用同一 URL），默认 6 小时
const PAN123_AUTH_TTL = Number(process.env.PAN123_AUTH_TTL || 21600)
const pan123LegacyCacheFile = process.env.PAN123_PLAYBACK_CACHE_FILE || path.join(
  os.homedir(), '.local', 'state', 'web-disk-managerment', `pan123-playback-${NODE_ENV}.json`,
)
const pan123Playback = strmOnly ? null : createPlaybackCache({
  filename: process.env.PAN123_PLAYBACK_DB_FILE || `${pan123LegacyCacheFile.replace(/\.json$/i, '')}.sqlite`,
  legacyFilename: pan123LegacyCacheFile,
  namespace: crypto.createHmac('sha256', STRM_FILE_ID_SECRET)
    .update(JSON.stringify([OPENLIST_URL, PAN123_AUTH_KEY])).digest('hex'),
  probe: process.env.PAN123_PROBE_ON_EMBY === '1' ? probePan123OnEmby : undefined,
  onError: (error) => console.warn('[pan123-playback] cache I/O:', error.code || error.name),
})

function invalidatePan123Playback(...paths) {
  if (paths.some((p) => p === '/123pan' || String(p || '').startsWith('/123pan/'))) {
    pan123Playback.invalidateLinks()
  }
}

// 123 直链 / 令牌内存缓存：Emby 对 strm 走「代理转发」，播放器每发一个 Range 请求都会命中
// /api/stream/resolve，而 resolve 每次现取直链要 5 次 123 API 往返（token + 逐级列目录 +
// direct-link），起播/拖动时每次叠加 1~3s。直链的 auth_key 由本服务生成、TTL 为
// PAN123_AUTH_TTL，因此在 TTL 内复用是安全的。缓存时长取「缺省 30 分钟」与「auth_key 有效期
// 减 5 分钟余量」的较小值，避免缓存到已过签名的 URL。
const PAN123_CACHE_TTL = Math.min(
  Number(process.env.PAN123_LINK_CACHE_TTL || 1800),
  Math.max(0, PAN123_AUTH_TTL - 300),
)
const pan123TokenCache = new Map() // clientId -> { token, expiresAt }
const pan123LinkCache = new Map() // filePath -> { url, expiresAt }

function cacheGet(cache, key) {
  const hit = cache.get(key)
  if (!hit) return null
  if (hit.expiresAt <= Date.now()) {
    cache.delete(key)
    return null
  }
  return hit
}

function cacheSet(cache, key, value) {
  if (cache.size >= 2000) {
    // 简单淘汰：按插入顺序清理最旧的一批，防止长期运行内存无限增长
    for (const k of cache.keys()) {
      cache.delete(k)
      if (cache.size < 1500) break
    }
  }
  cache.set(key, value)
}

const app = express()
app.use(express.json({ limit: '16mb' }))

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 * 1024 },
})

const authHeaders = () => (TOKEN ? { Authorization: TOKEN } : {})

async function parseJson(res) {
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    return { code: res.status, message: text || res.statusText }
  }
}

// OpenList 请求入口：默认走 OPENLIST_URL；配置了 OPENLIST_ORIGIN 时改走源站直连，
// 用原生 http/https 发送以便覆盖 Host 头（Node 的全局 fetch 不允许改写 Host）。
// 返回与 fetch Response 兼容的最小对象：{ status, statusText, text() }。
function olFetch(pathname, { freshConnection = false, ...init } = {}) {
  if (!OPENLIST_ORIGIN) return fetch(OPENLIST_URL + pathname, init)
  const target = new URL(OPENLIST_ORIGIN + pathname)
  const mod = target.protocol === 'https:' ? https : http
  const headers = { ...(init.headers || {}) }
  if (OPENLIST_HOST) headers.Host = OPENLIST_HOST
  const body = init.body
  if (body != null && headers['Content-Length'] == null) {
    headers['Content-Length'] = Buffer.isBuffer(body) ? body.length : Buffer.byteLength(String(body))
  }
  return new Promise((resolve, reject) => {
    const req = mod.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        path: target.pathname + target.search,
        method: init.method || 'GET',
        headers,
        signal: init.signal,
        agent: freshConnection ? false : undefined,
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('error', reject)
        res.on('end', () => {
          const buf = Buffer.concat(chunks)
          resolve({
            status: res.statusCode,
            statusText: res.statusMessage,
            text: async () => buf.toString('utf8'),
          })
        })
      },
    )
    // 大对象移动/复制在 OpenList 侧为同步执行，期间不向客户端发送任何字节；
    // 开启 TCP keepalive，避免中间的 NAT / 防火墙把空闲连接当作失效连接掐断。
    req.on('socket', (socket) => socket.setKeepAlive(true, 15000))
    req.on('error', reject)
    if (body != null) req.write(body)
    req.end()
  })
}

async function olJson(pathname, body, signal) {
  const res = await olFetch(pathname, {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body ?? {}),
  })
  return { status: res.status, json: await parseJson(res) }
}

async function olPut(filePath, buffer) {
  const res = await olFetch('/api/fs/put', {
    method: 'PUT',
    headers: {
      ...authHeaders(),
      'File-Path': encodeURIComponent(filePath),
      'As-Task': 'false',
      'Content-Type': 'application/octet-stream',
    },
    body: buffer,
  })
  return { status: res.status, json: await parseJson(res) }
}

function buildQuery(query = {}) {
  const entries = Object.entries(query).filter(([, v]) => v !== undefined && v !== null)
  if (!entries.length) return ''
  return '?' + new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString()
}

async function olGetJson(pathname, query = {}, signal) {
  const res = await olFetch(pathname + buildQuery(query), { headers: authHeaders(), signal })
  return { status: res.status, json: await parseJson(res) }
}

async function olPostQuery(pathname, query = {}) {
  const res = await olFetch(pathname + buildQuery(query), {
    method: 'POST',
    headers: authHeaders(),
  })
  return { status: res.status, json: await parseJson(res) }
}

const joinPath = (dir, name) => `${String(dir).replace(/\/+$/, '')}/${name}` || '/'

const parentDir = (p) => {
  const parts = String(p || '').replace(/\/+$/, '').split('/')
  parts.pop()
  return parts.join('/') || '/'
}

const baseName = (p) => String(p || '').replace(/\/+$/, '').split('/').pop() || ''

function fail(res, e, code = 502) {
  res.status(code).json({ code, message: String(e?.message || e) })
}

// ---- 配置 & 存储列表 -----------------------------------------------------

app.get('/api/config', (_req, res) => {
  res.json({ openlistUrl: OPENLIST_URL, hasToken: !!TOKEN })
})

app.get('/api/storages', async (_req, res) => {
  try {
    const { json } = await olJson('/api/fs/list', { path: '/', page: 1, per_page: 0, refresh: false })
    let storages = (json.data?.content || [])
      .filter((i) => i.is_dir)
      .map((i) => ({ name: i.name, path: '/' + i.name }))

    // 兜底：若根目录下没有挂载（存储挂在了子路径），改用管理端存储列表
    if (!storages.length && TOKEN) {
      const admin = await olGetJson('/api/admin/storage/list')
      const list = admin.json.data?.content || []
      const seen = new Set()
      storages = list
        .filter((s) => typeof s.mount_path === 'string' && s.mount_path.startsWith('/'))
        .map((s) => ({ name: s.mount_path.replace(/^\//, '') || '-', path: s.mount_path }))
        .filter((s) => !seen.has(s.path) && seen.add(s.path))
    }

    res.json({ code: 200, message: 'success', storages })
  } catch (e) {
    fail(res, e)
  }
})

// ---- 文件系统 -------------------------------------------------------------

const TV_MOUNT = '/123pan'
const TV_ROOT = `${TV_MOUNT}/tv`
const tvSync = strmOnly ? null : await loadTvSync()
const tvNotifier = strmOnly ? null : createTvNotifier({ pullToken: tvSync?.token })

async function loadTvSync() {
  const portText = process.env.WDM_MDO_TV_SYNC_PORT?.trim()
  if (!portText) return null
  if (!/^[1-9]\d{0,4}$/.test(portText) || Number(portText) > 65535) {
    throw new Error('Invalid WDM_MDO_TV_SYNC_PORT')
  }
  const required = (name) => {
    const value = process.env[name]?.trim()
    if (!value) throw new Error(`${name} is required for TV sync`)
    return value
  }
  const tokenFile = required('WDM_MDO_TV_SYNC_TOKEN_FILE')
  const ledgerFile = required('WDM_MDO_TV_SYNC_LEDGER_FILE')
  const accountKey = required('WDM_MDO_TV_SYNC_ACCOUNT_KEY')
  const sourceHash = required('WDM_MDO_TV_SYNC_SOURCE_SHA256')
  if (!/^[a-f0-9]{64}$/.test(sourceHash)) throw new Error('Invalid WDM_MDO_TV_SYNC_SOURCE_SHA256')
  if (!TOKEN) throw new Error('OPENLIST_TOKEN is required for TV sync')
  let token
  try { token = fs.readFileSync(tokenFile, 'utf8').trim() }
  catch { throw new Error('Cannot read WDM_MDO_TV_SYNC_TOKEN_FILE') }
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error('Invalid TV sync token file contents')
  let base = 'https://open-api.123pan.com'
  if (NODE_ENV === 'test' && process.env.WDM_MDO_TV_SYNC_TEST_123_URL) {
    const testUrl = process.env.WDM_MDO_TV_SYNC_TEST_123_URL
    if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(testUrl) || Number(testUrl.split(':').at(-1)) > 65535) {
      throw new Error('Invalid WDM_MDO_TV_SYNC_TEST_123_URL')
    }
    base = testUrl
  }
  const [{ createTvSnapshotStore }, { createTvHttpServer }, source] = await Promise.all([
    import('./mdo-tv-snapshot.mjs'), import('./mdo-tv-http.mjs'), import('./mdo-tv-source.mjs'),
  ])
  const store = createTvSnapshotStore({ ledgerFile, accountKey, sourceKey: sourceHash })
  return { port: Number(portText), token, base, sourceHash, accountKey, store, createTvHttpServer, ...source }
}

const tvScanReaders = new WeakMap()
const locator = strmOnly ? null : createFileLocation({
  filename: process.env.FILE_LOCATION_DB_FILE || path.join(
    os.homedir(), '.local', 'state', 'web-disk-managerment', `file-location-${NODE_ENV}.sqlite`,
  ),
  tvSnapshots: tvSync?.store,
  onTvSnapshot: tvNotifier?.notify,
  scanConcurrency: 3,
  readIntervalMs: 450,
  async listDir(dir, scope) {
    if (scope?.tvSync === true && (dir === TV_MOUNT || atOrBelow(TV_ROOT, dir))) {
      if (!tvScanReaders.has(scope)) tvScanReaders.set(scope, createTvReader(scope))
      const listDirectory = await tvScanReaders.get(scope)
      if (dir !== TV_MOUNT) {
        return (await listDirectory(dir)).map((entry) => {
          const size = entry.byteSize == null ? null : Number(entry.byteSize)
          return {
            name: path.posix.basename(entry.path), is_dir: entry.isDirectory, tvFileId: entry.fileId,
            size: Number.isSafeInteger(size) ? size : null, tvByteSize: entry.byteSize,
            modified: entry.modifiedAt, hash_info: { md5: entry.md5 },
          }
        })
      }
    }
    const { json } = await olJson('/api/fs/list', {
      path: dir, page: 1, per_page: 0, refresh: true,
    }, AbortSignal.timeout(30000))
    if (json.code !== 200) throw new Error(json.message || '读取 123 目录失败')
    const rows = json.data?.content ?? []
    if (!json.data || !Array.isArray(rows) || json.data.total > rows.length) {
      throw new Error('123 目录列表不完整，请重试')
    }
    return rows
  },
})
const isLocatorMount = (storage) => storage.driver === '123 Open' && !storage.disabled
const atOrBelow = (root, value) => value === root || value.startsWith(`${root}/`)

function tvMountSource(storages) {
  const mounts = storages.filter((s) => s.mount_path === TV_MOUNT)
  if (mounts.length !== 1 || !isLocatorMount(mounts[0])) return null
  const mount = mounts[0]
  const boundaries = storages.map((s) => s.mount_path).filter((p) => (
    typeof p === 'string' && atOrBelow(TV_ROOT, p.replace(/\/+$/, ''))
  )).map((p) => p.replace(/\/+$/, '')).sort()
  if (boundaries.includes(TV_ROOT)) return null
  let addition
  try { addition = JSON.parse(mount.addition) } catch { return null }
  const { ClientID, ClientSecret, root_folder_id } = addition ?? {}
  const rootFolderId = String(root_folder_id)
  if (typeof ClientID !== 'string' || !ClientID.trim() ||
      typeof ClientSecret !== 'string' || !ClientSecret.trim() ||
      !/^(0|[1-9]\d*)$/.test(rootFolderId) ||
      (typeof root_folder_id !== 'string' && !Number.isSafeInteger(root_folder_id))) return null
  const sourceHash = crypto.createHash('sha256')
    .update(JSON.stringify([ClientID, rootFolderId])).digest('hex')
  if (sourceHash !== tvSync?.sourceHash) return null
  return { mount, ClientID, ClientSecret, rootFolderId, boundaries }
}

async function createTvReader(scope) {
  const response = await olFetch('/api/admin/storage/list', {
    headers: authHeaders(), signal: AbortSignal.timeout(15000), redirect: 'error',
  })
  const { code, data } = await parseJson(response)
  const storages = data?.content
  const source = response.status === 200 && code === 200 && Array.isArray(storages) &&
    !(data.total > storages.length) && tvMountSource(storages)
  if (!source || (scope && (scope.id !== locatorScope(source.mount, storages).id ||
      JSON.stringify(scope.boundaries.filter((p) => atOrBelow(TV_ROOT, p)).sort()) !== JSON.stringify(source.boundaries)))) {
    throw new Error('TV sync source or mount boundaries do not match')
  }
  const { ClientID, ClientSecret, rootFolderId, boundaries } = source
  let tokenRequest
  const { listDirectory } = tvSync.createTvSource({
    rootFolderId,
    async readPage({ parentId, cursor }) {
      tokenRequest ??= pan123Token(ClientID, ClientSecret, tvPan123Read, tvPan123Tokens)
      const token = await tokenRequest
      return tvSync.readTvOpenApiPage({ read: tvPan123Read, token, parentId, cursor })
    },
  })
  return async (dir) => {
    if (typeof dir !== 'string' || !atOrBelow(TV_ROOT, dir) ||
        dir.slice(TV_MOUNT.length + 1).split('/').some((part) => !part || part === '.' || part === '..' || /[\\\0]/.test(part)) ||
        boundaries.some((boundary) => atOrBelow(boundary, dir))) {
      throw new Error('TV sync directory is outside the authorized source')
    }
    const rows = await listDirectory(dir)
    if (!boundaries.length) return rows
    // A mount can also shadow a file in this directory, not just a child directory.
    return rows.map((row) => boundaries.includes(row.path) ? { ...row, fileId: null } : row)
  }
}

let locatorStorageCache
let locatorStorageRequest
async function locatorStorages() {
  if (locatorStorageCache?.expires > Date.now()) return locatorStorageCache.storages
  locatorStorageRequest ??= (async () => {
    const { json } = await olGetJson('/api/admin/storage/list', {}, AbortSignal.timeout(15000))
    if (json.code !== 200) throw new Error(json.message || '读取挂载列表失败')
    const storages = (json.data?.content ?? [])
      .filter((storage) => typeof storage.mount_path === 'string' && storage.mount_path.startsWith('/') && storage.mount_path !== '/')
      .sort((a, b) => b.mount_path.length - a.mount_path.length)
    locatorStorageCache = { expires: Date.now() + 15000, storages }
    return storages
  })().finally(() => { locatorStorageRequest = null })
  return locatorStorageRequest
}

function locatorScope(storage, storages) {
  const mount = storage.mount_path
  return {
    id: fileLocationScopeId(OPENLIST_URL, storage),
    mount,
    boundaries: storages.filter((s) => s.mount_path.startsWith(`${mount}/`)).map((s) => s.mount_path),
    ...(tvSync && mount === TV_MOUNT && tvMountSource(storages) ? { tvSync: true } : {}),
  }
}

const locatorName = process.env.FILE_LOCATION_ACCESS_NAME?.trim().toLowerCase()
const locatorRequireAccess = isProd || process.env.FILE_LOCATION_REQUIRE_ACCESS === '1'
const locatorCookieName = 'wdm_locator'
const locatorCookieKey = crypto.randomBytes(32)
const locatorSessionMs = 8 * 60 * 60 * 1000
const locatorAttemptWindowMs = 60 * 1000
let locatorAttempts = 0
let locatorAttemptWindowEnds = 0
const locatorHash = (value) => crypto.createHash('sha256').update(value).digest()
const locatorSign = (expiry) => crypto.createHmac('sha256', locatorCookieKey).update(expiry).digest()

app.use('/api/file-location', (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store')
  if (locatorRequireAccess && !locatorName) return fail(res, new Error('文件定位访问验证尚未配置'), 503)
  next()
})

app.post('/api/file-location/unlock', (req, res) => {
  if (locatorName) {
    const now = Date.now()
    if (now >= locatorAttemptWindowEnds) {
      locatorAttempts = 0
      locatorAttemptWindowEnds = now + locatorAttemptWindowMs
    }
    if (locatorAttempts >= 5) {
      res.set('Retry-After', String(Math.ceil((locatorAttemptWindowEnds - now) / 1000)))
      return fail(res, new Error('尝试次数过多，请稍后再试'), 429)
    }
    const input = typeof req.body?.name === 'string' && req.body.name.length <= 64
      ? req.body.name.trim().toLowerCase() : ''
    if (!crypto.timingSafeEqual(locatorHash(input), locatorHash(locatorName))) {
      locatorAttempts++
      return fail(res, new Error('First name 不正确'), 401)
    }
    const expiry = String(now + locatorSessionMs)
    res.cookie(locatorCookieName, `${expiry}.${locatorSign(expiry).toString('hex')}`, {
      httpOnly: true, secure: locatorRequireAccess, sameSite: 'strict', maxAge: locatorSessionMs, path: '/api/file-location',
    })
  }
  return res.json({ code: 200, data: null })
})

app.use('/api/file-location', (req, res, next) => {
  if (!locatorName) return next()
  const cookie = req.headers.cookie?.split(';').map((value) => value.trim())
    .find((value) => value.startsWith(`${locatorCookieName}=`))?.slice(locatorCookieName.length + 1)
  const match = cookie?.match(/^(\d{13})\.([a-f0-9]{64})$/)
  if (match && Number(match[1]) > Date.now() &&
    crypto.timingSafeEqual(locatorSign(match[1]), Buffer.from(match[2], 'hex'))) return next()
  return fail(res, new Error('请先验证 First name'), 401)
})

app.get('/api/file-location/mounts', async (_req, res) => {
  try {
    const storages = await locatorStorages()
    res.json({ code: 200, data: storages.filter(isLocatorMount).map((s) => ({ path: s.mount_path })) })
  } catch (e) { fail(res, e) }
})

async function getLocatorScope(mount) {
  const storages = await locatorStorages()
  const storage = storages.find((s) => s.mount_path === mount)
  return storage && isLocatorMount(storage) ? locatorScope(storage, storages) : null
}

app.get('/api/file-location', async (req, res) => {
  const { mount, q = '', mode = 'all' } = req.query
  const page = Number(req.query.page ?? 1)
  if (typeof mount !== 'string' || typeof q !== 'string' || q.length > 255 || !['all', 'leaf', 'duplicates'].includes(mode) || !Number.isSafeInteger(page) || page < 1 || page > 100000) {
    return fail(res, new Error('查询参数无效'), 400)
  }
  try {
    const scope = await getLocatorScope(mount)
    if (!scope) return fail(res, new Error('请选择有效的 123 网盘挂载'), 400)
    res.json({ code: 200, data: locator.search(scope.id, q, page, mode) })
  } catch (e) { fail(res, e) }
})

app.post('/api/file-location', async (req, res) => {
  const { mount, action, path: directory } = req.body ?? {}
  if (typeof mount !== 'string' || !['initialize', 'update', 'update-directory'].includes(action)) {
    return fail(res, new Error('索引操作参数无效'), 400)
  }
  try {
    const scope = await getLocatorScope(mount)
    if (!scope) return fail(res, new Error('请选择有效的 123 网盘挂载'), 400)
    const { updatedAt, busy } = locator.status(scope.id)
    if (action !== 'initialize' && !updatedAt) return fail(res, new Error('请先初始化索引'), 409)
    if (action === 'initialize' && updatedAt) return fail(res, new Error('索引已存在，请使用更新索引'), 409)
    const local = action === 'update-directory'
    if (local && !locator.hasDirectory(scope, directory)) {
      return fail(res, new Error('请选择当前挂载中已索引的目录'), 400)
    }
    if (busy || !locator.enqueue(scope, local ? [directory] : null)) {
      return fail(res, new Error('索引正在更新，请稍候'), 409)
    }
    res.status(202).json({ code: 200, data: locator.status(scope.id) })
  } catch (e) { fail(res, e) }
})

async function refreshLocatedFiles(dirs, names) {
  if (!Array.isArray(names)) return
  const storages = await locatorStorages()
  const changes = new Map()
  for (const dir of dirs) {
    if (typeof dir !== 'string') continue
    const storage = storages.find((s) => atOrBelow(s.mount_path, dir))
    if (!storage || !isLocatorMount(storage)) continue
    if (!changes.has(storage)) changes.set(storage, [])
    for (const name of names) {
      if (typeof name === 'string' && name && !name.includes('/') && name !== '.' && name !== '..') {
        changes.get(storage).push(`${dir}/${name}`)
      }
    }
  }
  for (const [storage, paths] of changes) if (paths.length) locator.enqueue(locatorScope(storage, storages), paths)
}

function scheduleLocatedFiles(dirs, names) {
  refreshLocatedFiles(dirs, names).catch((e) => console.warn('[file-location]', e.message))
}

const locatorTransfers = { copy: new Map(), move: new Map() }
let locatorTransferTimer = null
function armLocatorTransferCheck() {
  if (locatorTransferTimer || !Object.values(locatorTransfers).some((watched) => watched.size)) return
  locatorTransferTimer = setTimeout(async () => {
    await Promise.all(Object.entries(locatorTransfers).map(async ([kind, watched]) => {
      if (!watched.size) return
      try {
        const { json } = await olGetJson(`/api/task/${kind}/done`, {}, AbortSignal.timeout(15000))
        if (json.code !== 200) throw new Error(json.message || '读取 OpenList 已完成任务失败')
        for (const task of json.data ?? []) {
          const change = watched.get(String(task.id))
          if (!change || ![2, 4, 7].includes(Number(task.state))) continue
          watched.delete(String(task.id))
          if (--change.remaining === 0) scheduleLocatedFiles(change.dirs, change.names)
        }
      } catch (e) {
        console.warn('[file-location]', e.message)
      }
      for (const [id, change] of watched) {
        if (Date.now() - change.started > 24 * 60 * 60 * 1000) watched.delete(id)
      }
    }))
    locatorTransferTimer = null
    armLocatorTransferCheck()
  }, 4000)
  locatorTransferTimer.unref()
}

app.get('/api/fs/list', async (req, res) => {
  try {
    const { status, json } = await olJson('/api/fs/list', {
      path: String(req.query.path || '/'),
      page: 1,
      per_page: 0,
      refresh: req.query.refresh === '1',
    })
    res.status(status).json(json)
  } catch (e) {
    fail(res, e)
  }
})

app.get('/api/fs/get', async (req, res) => {
  try {
    const { status, json } = await olJson('/api/fs/get', { path: String(req.query.path || '/') })
    const raw = json.data?.raw_url
    if (typeof raw === 'string' && raw.startsWith('/')) json.data.raw_url = OPENLIST_URL + raw
    res.status(status).json(json)
  } catch (e) {
    fail(res, e)
  }
})

// Signing stays behind WDM login; the storage host serves the signed download.
const signFileShare = (site, hostName, envPrefix) => async (req, res) => {
  res.set('Cache-Control', 'no-store')
  const filePath = req.body?.path
  if (!isHkShareFilePath(filePath, site)) return fail(res, new Error(`仅支持 ${hostName} 的单个文件`), 400)

  const secret = process.env[`${envPrefix}_FILE_SHARE_SECRET`]
  const publicOrigin = process.env[`${envPrefix}_FILE_SHARE_ORIGIN`]
  if (!secret || !publicOrigin) return fail(res, new Error(`${hostName} 文件分享尚未启用`), 503)
  try {
    const { status, json } = await olJson('/api/fs/get', { path: filePath })
    if (status !== 200 || json?.code !== 200) {
      return fail(res, new Error(json?.message || `无法读取 ${hostName} 文件信息`), status === 404 || json?.code === 404 ? 404 : 502)
    }
    const file = json.data
    if (file?.is_dir !== false) return fail(res, new Error('不能分享目录'), 400)
    const data = issueHkFileShare({ site, secret, publicOrigin, path: filePath, size: file.size, modified: file.modified })
    res.json({ code: 200, message: 'success', data })
  } catch (e) {
    fail(res, e)
  }
}
app.post('/api/fs/hk-share', (_req, res) => {
  res.set('Cache-Control', 'no-store')
  return fail(res, new Error('阿里云香港已停止生成公开链接'), 410)
})
app.post('/api/fs/dmit-share', signFileShare('dmit', 'DMIT', 'DMIT'))

const forward = (pathname) => async (req, res) => {
  try {
    const { status, json } = await olJson(pathname, req.body)
    if (json?.code === 200 && pathname !== '/api/fs/mkdir') {
      invalidatePan123Playback(req.body?.path, req.body?.dir)
    }
    if (json?.code === 200 && pathname === '/api/fs/remove') {
      scheduleLocatedFiles([req.body?.dir], req.body?.names)
    }
    if (json?.code === 200 && (pathname === '/api/fs/mkdir' || pathname === '/api/fs/rename')) {
      const target = req.body?.path
      if (typeof target === 'string' && target.startsWith('/')) {
        const separator = target.lastIndexOf('/')
        const names = [target.slice(separator + 1)]
        if (pathname === '/api/fs/rename') names.push(req.body?.name)
        scheduleLocatedFiles([target.slice(0, separator) || '/'], names)
      }
    }
    res.status(status).json(json)
  } catch (e) {
    fail(res, e)
  }
}

app.post('/api/fs/mkdir', forward('/api/fs/mkdir'))
app.post('/api/fs/rename', forward('/api/fs/rename'))
app.post('/api/fs/remove', forward('/api/fs/remove'))

// 移动 / 复制：大目录、大对象的同挂载操作在 OpenList 侧是同步执行的（COS 同挂载实为 copy+delete），
// 实测可达 2 分钟以上。若让浏览器一直挂着这个请求，会被中间层掐断（Cloudflare 524 / 网络空闲 ETIMEDOUT）。
// 故改为后端异步任务：POST 立即返回 jobId，实际调用在后台跑；前端轮询 GET 拿状态。
const transferJobs = new Map()
const hkTransferJobs = new Map()
const hkTransferRetention = 48 * 60 * 60 * 1000
const hkTransferSourceRoots = new Set(['/115', '/cos', '/r2', '/feral', '/Emby-strm', '/baidu', '/quark'])
const isDmitTransferDestination = (path) => classifyHkDestination(path, '/dmit')
const directTransferClients = new Map()

function getDirectTransferClient(site) {
  if (!directTransferClients.has(site)) {
    const prefix = site === 'dmit' ? 'WDM_DMIT_TRANSFER' : 'WDM_HK_TRANSFER'
    directTransferClients.set(site, createHkTransferClient({
      baseUrl: process.env[`${prefix}_URL`],
      token: process.env[`${prefix}_TOKEN`],
      targetMount: site === 'dmit' ? '/dmit' : '/aliyun-hk',
    }))
  }
  return directTransferClients.get(site)
}

function refreshHkTransfer(entry, job) {
  if (entry.refreshed || job.state === 'running' ||
      (job.state !== 'done' && !job.published && !job.undeleted?.length)) return
  entry.refreshed = true
  const { mode, src_dir, dst_dir, names } = entry.input
  const dirs = [...new Set(mode === 'move' ? [dst_dir, src_dir] : [dst_dir])]
  if (mode === 'move') invalidatePan123Playback(src_dir, dst_dir)
  void Promise.allSettled(dirs.map((dir) => olJson('/api/fs/list', {
    path: dir, page: 1, per_page: 1, refresh: true,
  }, AbortSignal.timeout(15_000)))).then(() => scheduleLocatedFiles(dirs, names))
}

function hkTransferView(entry, job) {
  return { ...job, mode: entry.input.mode, route: entry.site, taskCount: 0, result: null }
}

function rememberHkTransfer(entry, job) {
  if (entry.finishedAt && job.state === 'running') return entry.job
  entry.job = job
  if (job.state !== 'running') entry.finishedAt ??= Date.now()
  refreshHkTransfer(entry, job)
  return job
}

function readHkTransfer(entry) {
  return entry.pendingRead ??= Promise.resolve()
    .then(() => getDirectTransferClient(entry.site).get(entry.input.id))
    .then((job) => rememberHkTransfer(entry, job))
    .finally(() => { entry.pendingRead = undefined })
}

async function runFsTransfer(job, { mode, src_dir, dst_dir, names }) {
  const pathname = mode === 'copy' ? '/api/fs/copy' : '/api/fs/move'
  job.message = '正在向 OpenList 提交任务…'
  const { json } = await olJson(pathname, { src_dir, dst_dir, names })
  job.result = json
  // OpenList 的业务错误也以 HTTP 200 返回（body 里 code!==200）
  if (json?.code !== 200) {
    job.state = 'error'
    job.message = json?.message || '操作失败'
    return
  }
  if (mode === 'move') invalidatePan123Playback(src_dir, dst_dir)
  // 两种成功形态：返回 tasks（OpenList 侧异步任务，进度见底部任务栏）；无 tasks 表示同步完成
  const tasks = json?.data?.tasks
  job.taskCount = Array.isArray(tasks) ? tasks.length : 0
  const dirs = mode === 'move' ? [src_dir, dst_dir] : [dst_dir]
  if (job.taskCount) {
    const ids = new Set(tasks.filter((task) => task?.id != null).map((task) => String(task.id)))
    const change = { dirs, names, remaining: ids.size, started: Date.now() }
    for (const id of ids) locatorTransfers[mode].set(id, change)
    armLocatorTransferCheck()
  } else {
    scheduleLocatedFiles(dirs, names)
  }
  job.state = 'done'
  job.message = job.taskCount ? `已提交 ${job.taskCount} 项任务` : String(json?.data?.message || '完成')
}

app.post('/api/fs/transfer', async (req, res) => {
  const { mode, src_dir, dst_dir, names } = req.body || {}
  if ((mode !== 'copy' && mode !== 'move') || typeof src_dir !== 'string' || !src_dir ||
      !Array.isArray(names) || !names.length || names.some((name) => typeof name !== 'string' ||
        !name || name === '.' || name === '..' || /[\\/\u0000-\u001f\u007f]/.test(name))) {
    return fail(res, new Error('参数不完整'), 400)
  }
  let site
  try {
    if (classifyHkDestination(dst_dir)) site = 'hk'
    else if (isDmitTransferDestination(dst_dir)) site = 'dmit'
  } catch (e) {
    return fail(res, e, 400)
  }
  if (site === 'hk' && process.env.WDM_HK_TRANSFER_DISABLED === '1') {
    return fail(res, new Error('香港直传已停用'), 409)
  }
  if (site === 'dmit') {
    if (process.env.WDM_DMIT_TRANSFER_PENDING === '1' || !process.env.WDM_DMIT_TRANSFER_URL) {
      return fail(res, new Error('DMIT 直传尚未开放，不会经 Vultr 中转'), 409)
    }
    if (mode === 'move') return fail(res, new Error('DMIT 直传仅支持复制，不能按版本安全删除源文件'), 409)
  }
  const jobId = crypto.randomUUID()
  if (site) {
    const label = site === 'dmit' ? 'DMIT' : '香港'
    const sourceMount = `/${src_dir.split('/')[1] ?? ''}`
    if (!hkTransferSourceRoots.has(sourceMount)) {
      return fail(res, new Error(`该来源尚未通过${label}直拉验收，不会回退到原传输链路`), 409)
    }
    const now = Date.now()
    for (const [id, entry] of hkTransferJobs) {
      if (now - entry.startedAt > hkTransferRetention) hkTransferJobs.delete(id)
    }
    if (hkTransferJobs.size >= 2048) return fail(res, new Error(`${label}任务记录已满`), 503)
    const input = { id: jobId, mode, src_dir, dst_dir, names }
    const entry = { input, site, startedAt: now, refreshed: false, submitting: true }
    hkTransferJobs.set(jobId, entry)
    const response = () => res.json({ code: 200, message: 'success', data: { jobId, route: site } })
    let uncertain = false
    try {
      const client = getDirectTransferClient(site)
      let job
      try {
        job = await client.start(input)
      } catch (error) {
        if (!['HK_TRANSFER_TRANSPORT', 'HK_TRANSFER_PROTOCOL'].includes(error?.code)) throw error
        uncertain = true
        // The first request may have been accepted before its response was lost.
        job = await client.start(input)
      }
      rememberHkTransfer(entry, job)
      return response()
    } catch (e) {
      if (!uncertain) hkTransferJobs.delete(jobId)
      const error = uncertain ? new Error(`${e.message}；无法确认是否已接单（任务号 ${jobId}）`) : e
      return fail(res, error, e?.code === 'HK_TRANSFER_INPUT' ? 400 : 502)
    } finally {
      entry.submitting = false
    }
  }
  const job = { state: 'running', mode, message: '准备中…', taskCount: 0, result: null }
  transferJobs.set(jobId, job)
  runFsTransfer(job, { mode, src_dir, dst_dir, names }).catch((e) => {
    job.state = 'error'
    job.message = String(e?.message || e)
  })
  res.json({ code: 200, message: 'success', data: { jobId } })
})

app.get(['/api/fs/transfer/hk-tasks', '/api/fs/transfer/task-feed'], async (req, res) => {
  res.set('Cache-Control', 'no-store')
  const now = Date.now()
  const combined = req.path.endsWith('/task-feed')
  const entries = [...hkTransferJobs.values()].reverse().filter((entry) =>
    (combined || entry.site === 'hk') && now - entry.startedAt <= hkTransferRetention &&
      (!entry.finishedAt || now - entry.finishedAt < 30_000),
  ).slice(0, 32)
  const data = await Promise.all(entries.map(async (entry) => {
    let statusUnavailable = false
    if (!entry.finishedAt && !entry.submitting) {
      try {
        await readHkTransfer(entry)
      } catch (error) {
        if (error?.status === 404) {
          entry.finishedAt = Date.now()
          entry.job = { ...entry.job, state: 'error', message: error.message }
        } else {
          statusUnavailable = true
        }
      }
    }
    const { id, mode, names } = entry.input
    const label = entry.site === 'dmit' ? 'DMIT' : '香港'
    const { state = 'running', message = `等待${label}确认接单…`, processedBytes, totalBytes } = entry.job ?? {}
    return {
      id, mode, name: names.length === 1 ? names[0] : `${names[0]} (+${names.length - 1})`,
      startedAt: entry.startedAt, state, message, processedBytes, totalBytes, statusUnavailable,
      ...(entry.site === 'dmit' && { source: 'dmit', sampledAt: now, retrying: false }),
    }
  }))
  if (combined) {
    const samples = await Promise.all([
      readDmitTransferStatus(path.join(ROOT, 'data', 'dmit-proxies-status.json'), 'proxies'),
      readDmitTransferStatus(path.join(ROOT, 'data', 'dmit-bad-day-status.json')),
    ])
    data.push(...samples.filter(Boolean))
  }
  res.json({ code: 200, message: 'success', data })
})

app.get('/api/fs/transfer/:id', async (req, res) => {
  res.set('Cache-Control', 'no-store')
  const entry = hkTransferJobs.get(req.params.id)
  if (entry) {
    try {
      const job = await readHkTransfer(entry)
      return res.json({ code: 200, message: 'success', data: hkTransferView(entry, job) })
    } catch (e) {
      return fail(res, e, e?.status === 404 ? 404 : 502)
    }
  }
  const job = transferJobs.get(req.params.id)
  if (!job) return fail(res, new Error('任务不存在或已过期'), 404)
  res.json({ code: 200, message: 'success', data: job })
})

app.post('/api/fs/transfer/:id/cancel', async (req, res) => {
  const entry = hkTransferJobs.get(req.params.id)
  if (!entry) return fail(res, new Error('直传任务不存在或已过期'), 404)
  try {
    const job = await getDirectTransferClient(entry.site).cancel(req.params.id)
    rememberHkTransfer(entry, job)
    res.json({ code: 200, message: 'success', data: hkTransferView(entry, job) })
  } catch (e) {
    fail(res, e, [404, 409].includes(e?.status) ? e.status : 502)
  }
})

app.post('/api/fs/newfile', async (req, res) => {
  const filePath = req.body?.path
  if (!filePath) return fail(res, new Error('path required'), 400)
  try {
    const { status, json } = await olPut(filePath, Buffer.alloc(0))
    res.status(status).json(json)
  } catch (e) {
    fail(res, e)
  }
})

app.post('/api/fs/upload', upload.single('file'), async (req, res) => {
  const dir = String(req.body?.dir || '/')
  const name = String(req.body?.name || req.file?.originalname || '')
  if (!req.file || !name) return fail(res, new Error('file & name required'), 400)
  try {
    const { status, json } = await olPut(joinPath(dir, name), req.file.buffer)
    res.status(status).json(json)
  } catch (e) {
    fail(res, e)
  }
})

// ---- OpenList 管理端（存储挂载） -----------------------------------------
// 注意：这些接口需要管理员令牌（admin token），非管理员令牌会返回 401/403

app.get('/api/admin/storages', async (_req, res) => {
  try {
    const { status, json } = await olGetJson('/api/admin/storage/list')
    for (const storage of json?.data?.content ?? []) {
      if (storage.mount_path === STRM_MOUNT || storage.mount_path === '/dmit') {
        storage.addition = '{}'
      }
    }
    res.status(status).json(json)
  } catch (e) {
    fail(res, e)
  }
})

app.get('/api/admin/drivers', async (_req, res) => {
  try {
    const { status, json } = await olGetJson('/api/admin/driver/list')
    res.status(status).json(json)
  } catch (e) {
    fail(res, e)
  }
})

app.get('/api/admin/driver-info', async (req, res) => {
  try {
    const { status, json } = await olGetJson('/api/admin/driver/info', { driver: req.query.driver })
    res.status(status).json(json)
  } catch (e) {
    fail(res, e)
  }
})

app.post('/api/admin/storage/create', forward('/api/admin/storage/create'))
app.post('/api/admin/storage/update', forward('/api/admin/storage/update'))

app.post('/api/admin/storage/delete', async (req, res) => {
  try {
    const { status, json } = await olPostQuery('/api/admin/storage/delete', { id: req.query.id })
    res.status(status).json(json)
  } catch (e) {
    fail(res, e)
  }
})

app.post('/api/admin/storage/toggle', async (req, res) => {
  try {
    const enable = req.query.enable === '1' || req.query.enable === 'true'
    const path = enable ? '/api/admin/storage/enable' : '/api/admin/storage/disable'
    const { status, json } = await olPostQuery(path, { id: req.query.id })
    res.status(status).json(json)
  } catch (e) {
    fail(res, e)
  }
})

// ---- 网盘扫码授权（115 官方二维码接口代理） ------------------------------
// 115 的扫码登录分三步：取二维码令牌 -> 轮询扫码状态 -> 由 OpenList 驱动用令牌换 Cookie

const QR_115_SOURCES = new Set(['web', 'android', 'ios', 'tv', 'alipaymini', 'wechatmini', 'qandroid'])
const UA_115 = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

app.get('/api/auth/115/qrcode', async (req, res) => {
  try {
    const source = QR_115_SOURCES.has(String(req.query.source)) ? String(req.query.source) : 'web'
    const upstream = await fetch(`https://qrcodeapi.115.com/api/1.0/${source}/1.0/token/`, {
      headers: { 'User-Agent': UA_115 },
      signal: AbortSignal.timeout(20000),
    })
    const json = await parseJson(upstream)
    const data = json?.data
    if (!data?.uid) {
      res.status(502).json({ code: 502, message: json?.message || '获取 115 二维码失败' })
      return
    }
    res.json({
      code: 200,
      data: {
        uid: data.uid,
        time: data.time,
        sign: data.sign,
        source,
        imageUrl: `https://qrcodeapi.115.com/api/1.0/${source}/1.0/qrcode?uid=${encodeURIComponent(data.uid)}`,
      },
    })
  } catch (e) {
    fail(res, e)
  }
})

app.get('/api/auth/115/status', async (req, res) => {
  try {
    const { uid, time, sign } = req.query
    if (!uid || !time || !sign) return fail(res, new Error('uid & time & sign required'), 400)
    const query = new URLSearchParams({ uid, time, sign, _: String(Math.floor(Date.now() / 1000)) })
    // 该接口是长轮询：无状态变化时会挂起约 30s 后返回空 data，因此超时需留足余量
    const upstream = await fetch(`https://qrcodeapi.115.com/get/status/?${query}`, {
      headers: { 'User-Agent': UA_115 },
      signal: AbortSignal.timeout(40000),
    })
    const json = await parseJson(upstream)
    // status: 0 待扫码 / 1 已扫码待确认 / 2 已确认 / -1 已过期 / -2 已取消
    // data 为空表示本轮长轮询内状态未变化，按「继续等待」返回
    const status = json?.data?.status
    res.json({
      code: 200,
      data: { status: typeof status === 'number' ? status : 0, msg: json?.data?.msg || '' },
    })
  } catch (e) {
    fail(res, e)
  }
})

// ---- 传输任务（复制 / 移动 在 OpenList 侧是异步任务） ----------------------
// fs/copy、fs/move 一定异步执行并返回任务列表，进度/取消/重试都走 /api/task/<kind>/*

const TASK_KINDS = new Set(['copy', 'move', 'upload', 'decompress', 'decompress_upload'])
const TASK_GET_ACTIONS = new Set(['undone', 'done'])
const TASK_POST_ACTIONS = new Set(['info', 'cancel', 'delete', 'retry'])

app.get('/api/task/:kind/:action', async (req, res) => {
  const { kind, action } = req.params
  if (!TASK_KINDS.has(kind) || !TASK_GET_ACTIONS.has(action)) {
    return fail(res, new Error('unsupported task query'), 400)
  }
  try {
    const { status, json } = await olGetJson(`/api/task/${kind}/${action}`)
    res.status(status).json(json)
  } catch (e) { fail(res, e) }
})

app.post('/api/task/:kind/:action', async (req, res) => {
  const { kind, action } = req.params
  if (!TASK_KINDS.has(kind) || !TASK_POST_ACTIONS.has(action)) {
    return fail(res, new Error('unsupported task action'), 400)
  }
  try {
    const { status, json } = await olPostQuery(`/api/task/${kind}/${action}`, req.query)
    res.status(status).json(json)
  } catch (e) { fail(res, e) }
})

// ---- 123 云盘「秒传」（按哈希复用，绕过 10GB 单文件上限） -------------------
// 秒传原理：123 开放平台提供两种复用接口，命中服务端已有文件即返回 reuse=true，
// 只加引用、不传字节，因此不受「新上传文件」的 10GB 大小限制：
//   1) POST /upload/v1/file/create        body.etag = MD5（create 的 etag 只认 MD5）
//   2) POST /upload/v2/file/sha1_reuse    body.sha1 = SHA1（源盘只给 SHA1 时用，如 115）

const PAN123_BASE = 'https://open-api.123pan.com'
const PAN123_HEADERS = () => ({ 'Content-Type': 'application/json', Platform: 'open_platform' })

async function pan123Read(pathname, init, errorMessage, base = PAN123_BASE) {
  const res = await fetch(base + pathname, init)
  const json = await parseJson(res)
  if (res.status >= 400 || json.code !== 0) {
    const error = new Error(base === PAN123_BASE && init.redirect !== 'error' ? json.message || errorMessage : errorMessage)
    error.rateLimited = res.status === 429 || Number(json.code) === 429
    error.retryAfter = res.headers.get('retry-after')
    throw error
  }
  return json.data
}

async function pan123Token(clientId, clientSecret, read = pan123Read, cache = pan123TokenCache) {
  const cacheKey = cache === pan123TokenCache ? clientId : crypto.createHash('sha256')
    .update(JSON.stringify([clientId, clientSecret])).digest('hex')
  const cached = cacheGet(cache, cacheKey)
  if (cached) return cached.token
  const data = await read('/api/v1/access_token', {
    method: 'POST',
    headers: PAN123_HEADERS(),
    body: JSON.stringify({ clientID: clientId, clientSecret: clientSecret }),
  }, '获取 123 访问令牌失败')
  if (!data?.accessToken) throw new Error('获取 123 访问令牌失败')
  const token = data.accessToken
  // 令牌有效期：优先用接口返回的 expiredAt（秒级时间戳）并留 10 分钟余量，否则退回缓存默认 TTL
  const expiredAt = Number(data.expiredAt)
  const ttlMs =
    Number.isFinite(expiredAt) && expiredAt > 0
      ? Math.max(60000, expiredAt * 1000 - Date.now() - 600000)
      : PAN123_CACHE_TTL * 1000
  cacheSet(cache, cacheKey, { token, expiresAt: Date.now() + ttlMs })
  return token
}

async function pan123List(token, parentId, read = pan123Read) {
  const query = new URLSearchParams({
    parentFileId: String(parentId),
    limit: '100',
    page: '1',
    orderBy: 'filename',
    orderDirection: 'asc',
  })
  const data = await read(`/api/v1/file/list?${query}`, {
    headers: { Platform: 'open_platform', Authorization: `Bearer ${token}` },
  }, '列出 123 目录失败')
  return data?.fileList || []
}

// 把挂载下的相对路径逐级解析成 123 的目录 fileID（根为 0）
// create=true 时，缺失的目录会先创建再解析（用于「转存时新建同名目录」）
async function pan123Mkdir(token, parentId, name) {
  const res = await fetch(`${PAN123_BASE}/upload/v1/file/mkdir`, {
    method: 'POST',
    headers: { ...PAN123_HEADERS(), Authorization: `Bearer ${token}` },
    body: JSON.stringify({ name, parentId, type: 1 }),
  })
  const out = await parseJson(res)
  if (out.code !== 0) throw new Error(out.message || '创建 123 目录失败')
  return out.data?.dirID ?? out.data?.dirId ?? out.data?.fileId
}

async function pan123ResolveParent(token, segments, { create = false, listDir = pan123List } = {}) {
  let pid = 0
  for (const seg of segments) {
    let list = await listDir(token, pid)
    let hit = list.find((i) => i.filename === seg && i.type === 1)
    if (!hit && create) {
      try {
        await pan123Mkdir(token, pid, seg)
      } catch {
        /* 可能已存在（并发/同名），下面重新列一次确认 */
      }
      list = await listDir(token, pid)
      hit = list.find((i) => i.filename === seg && i.type === 1)
    }
    if (!hit) throw new Error(`123 上找不到目录：${seg}`)
    pid = hit.fileID ?? hit.fileId
  }
  return pid
}

// 解析一次目标挂载 + 123 令牌 + 父目录 fileID，供批量秒传复用（避免每个文件重复请求）
async function prepareReuseContext({ dstMount, dstDir, createMissing = false, listDir, read, storages }) {
  storages ??= (await olGetJson('/api/admin/storage/list')).json.data?.content || []
  const rec = storages.find((s) => s.mount_path === dstMount)
  if (!rec) throw new Error(`目标挂载不存在：${dstMount}`)
  if (rec.driver !== '123 Open') throw new Error(`目标挂载不是「123 开放平台」驱动（当前：${rec.driver}）`)
  let addition = {}
  try {
    addition = JSON.parse(rec.addition || '{}')
  } catch {
    /* ignore */
  }
  const { ClientID, ClientSecret } = addition
  if (!ClientID || !ClientSecret) throw new Error('目标 123 挂载缺少 ClientID / ClientSecret')

  const token = await pan123Token(ClientID, ClientSecret, read)
  const mountSegs = dstMount.split('/').filter(Boolean)
  const allSegs = String(dstDir || '/').split('/').filter(Boolean)
  const parentId = await pan123ResolveParent(token, allSegs.slice(mountSegs.length), { create: createMissing, listDir })
  return { token, parentId }
}

// 用已准备好的上下文发起单次 123 秒传（不刷新 OpenList 缓存，由调用方统一刷新）
async function reuseWithContext(ctx, { filename, size, md5 }) {
  const res = await fetch(`${PAN123_BASE}/upload/v1/file/create`, {
    method: 'POST',
    signal: ctx.signal,
    headers: { ...PAN123_HEADERS(), Authorization: `Bearer ${ctx.token}` },
    body: JSON.stringify({ parentFileId: ctx.parentId, filename, etag: md5, size: Number(size) }),
  })
  const out = await parseJson(res)
  if (out.code !== 0) throw new Error(out.message || '123 秒传请求失败')
  if (!out.data?.reuse) return { reuse: false, message: '123 上不存在该文件，无法秒传（普通上传会超 10GB 上限）' }
  return { reuse: true, fileId: out.data.fileId ?? out.data.fileID }
}

// 用 SHA1 发起 123 秒传：仅当源盘只给出 SHA1（115 / 阿里云盘 / 夸克）时使用。
// 注意：sha1_reuse 的父目录字段名是 parentFileID（大写 D），与 create 的 parentFileId 不同。
async function reuseWithSha1(ctx, { filename, size, sha1 }) {
  const res = await fetch(`${PAN123_BASE}/upload/v2/file/sha1_reuse`, {
    method: 'POST',
    headers: { ...PAN123_HEADERS(), Authorization: `Bearer ${ctx.token}` },
    body: JSON.stringify({
      parentFileID: ctx.parentId,
      filename,
      sha1: String(sha1).toLowerCase(),
      size: Number(size),
      duplicate: 2,
    }),
  })
  const out = await parseJson(res)
  if (out.code !== 0) throw new Error(out.message || '123 SHA1 秒传请求失败')
  if (!out.data?.reuse) return { reuse: false, message: '123 上不存在该文件，无法秒传（普通上传会超 10GB 上限）' }
  return { reuse: true, fileId: out.data.fileID ?? out.data.fileId }
}

async function reuseToPan123({ dstMount, dstDir, filename, size, md5, sha1, createMissing = false }) {
  const ctx = await prepareReuseContext({ dstMount, dstDir, createMissing })
  const out = sha1
    ? await reuseWithSha1(ctx, { filename, size, sha1 })
    : await reuseWithContext(ctx, { filename, size, md5 })
  // 秒传绕过了 OpenList，直接在 123 上建了文件；OpenList 会缓存目录列表，
  // 这里主动 refresh 一次，否则前端刷新时仍拿到旧（看起来是空）的列表
  if (out.reuse) {
    try {
      await olJson('/api/fs/list', { path: dstDir || '/', page: 1, per_page: 0, refresh: true })
    } catch {
      /* 刷新缓存失败不影响秒传结果 */
    }
  }
  return out
}

// 远程源文件：无现成 md5 时，经 OpenList 流式下载并边读边算 md5（不落盘）
async function md5OfRemoteFile(filePath, onProgress) {
  const { json } = await olJson('/api/fs/get', { path: filePath })
  if (json.code !== 200) throw new Error(json.message || '获取源文件信息失败')
  const raw = json.data?.raw_url
  if (!raw) throw new Error('无法获取源文件下载地址')
  const url = raw.startsWith('/') ? OPENLIST_URL + raw : raw
  const res = await fetch(url, { headers: authHeaders() })
  if (!res.ok || !res.body) throw new Error(`下载源文件失败：HTTP ${res.status}`)
  const hash = crypto.createHash('md5')
  let read = 0
  for await (const chunk of res.body) {
    hash.update(chunk)
    read += chunk.length
    onProgress?.(read)
  }
  return hash.digest('hex')
}

// 百度网盘挂载不通过 OpenList 暴露 hash，但百度官方 list 接口返回文件 md5。
// 这里直接按挂载路径调百度接口取 md5（避免经 OpenList 下载整个文件再算）。
// 返回空串表示取不到或 md5 非法，调用方应回退到下载计算。
async function baiduMd5ForPath(srcPath) {
  const { json } = await olGetJson('/api/admin/storage/list')
  const recs = json.data?.content || []
  const rec = recs
    .filter((s) => s.driver === 'BaiduNetdisk' && (srcPath === s.mount_path || srcPath.startsWith(s.mount_path + '/')))
    .sort((a, b) => b.mount_path.length - a.mount_path.length)[0]
  if (!rec) return ''
  let addition = {}
  try {
    addition = JSON.parse(rec.addition || '{}')
  } catch {
    return ''
  }
  const accessToken = addition.AccessToken || addition.access_token
  if (!accessToken) return ''

  const inner = srcPath.slice(rec.mount_path.length) || '/'
  const dir = parentDir(inner) || '/'
  const name = baseName(inner)
  if (!name) return ''

  for (let page = 1; page <= 20; page++) {
    const q = new URLSearchParams({
      method: 'list',
      access_token: accessToken,
      dir,
      web: '1',
      order: 'name',
      desc: '0',
      showempty: '0',
      page: String(page),
      num: '1000',
    })
    let out
    try {
      const res = await fetch('https://pan.baidu.com/api/list?' + q, { headers: { 'User-Agent': 'netdisk' } })
      out = await parseJson(res)
    } catch {
      return ''
    }
    if (out.errno !== 0) return ''
    const list = out.list || []
    const hit = list.find((i) => !i.isdir && i.server_filename === name)
    const md5 = String(hit?.md5 || '').toLowerCase()
    if (hit) return /^[0-9a-f]{32}$/.test(md5) ? md5 : ''
    if (list.length < 1000) return ''
  }
  return ''
}

const reuseJobs = new Map()

app.post('/api/reuse/local', async (req, res) => {
  const { dstMount, dstDir, filename, size, md5 } = req.body || {}
  if (!dstMount || !filename || !size || !md5) return fail(res, new Error('参数不完整'), 400)
  try {
    const out = await reuseToPan123({ dstMount, dstDir, filename, size, md5 })
    res.json({ code: out.reuse ? 200 : 409, message: out.reuse ? '秒传成功' : out.message })
  } catch (e) {
    fail(res, e)
  }
})

async function runRemoteReuse(job, { srcPath, dstMount, dstDir }) {
  const dir = parentDir(srcPath)
  const name = baseName(srcPath)
  const { json } = await olJson('/api/fs/list', { path: dir, page: 1, per_page: 0, refresh: false })
  const item = (json.data?.content || []).find((i) => i.name === name)
  if (!item) throw new Error('源文件不存在')
  if (item.is_dir) throw new Error('暂不支持目录秒传，请选择单个文件')

  const size = item.size
  job.totalBytes = size
  const hashInfo = item.hash_info || item.hashinfo || {}
  const sha1 = hashInfo.sha1 || ''
  let knownMd5 = hashInfo.md5 || ''

  // 百度挂载不通过 OpenList 暴露 hash：尝试直接调百度 list 接口取 md5（零下载）
  if (!sha1 && !knownMd5) {
    knownMd5 = await baiduMd5ForPath(srcPath).catch(() => '')
  }

  job.phase = 'submit'
  let out = null

  // 源盘直接给出 SHA1（如 115 / 阿里云盘 / 夸克）：优先走 123 的 sha1_reuse，零下载
  if (sha1) {
    job.message = '用源盘 SHA1 提交 123 秒传…'
    out = await reuseToPan123({ dstMount, dstDir, filename: name, size, sha1 })
  }

  // SHA1 未命中且源盘自带 MD5：改用 MD5 走 create 复用（仍无需下载）
  if ((!out || !out.reuse) && knownMd5) {
    job.message = '用源盘 MD5 提交 123 秒传…'
    out = await reuseToPan123({ dstMount, dstDir, filename: name, size, md5: knownMd5 })
  }

  // 两种哈希都没有：退化为经 OpenList 流式下载并计算 MD5（不落盘）
  if (!out) {
    job.phase = 'md5'
    job.message = '读取源文件计算 MD5…'
    const md5 = await md5OfRemoteFile(srcPath, (read) => {
      job.readBytes = read
      job.progress = size ? Math.min(0.99, read / size) : 0
    })
    job.phase = 'submit'
    job.message = '提交 123 秒传…'
    out = await reuseToPan123({ dstMount, dstDir, filename: name, size, md5 })
  }

  job.result = out
  job.progress = 1
  job.state = 'done'
  job.phase = 'done'
  job.message = out.reuse ? '秒传成功' : out.message
}

app.post('/api/reuse/remote', async (req, res) => {
  const { srcPath, dstMount, dstDir } = req.body || {}
  if (!srcPath || !dstMount) return fail(res, new Error('参数不完整'), 400)
  const jobId = crypto.randomUUID()
  const job = { state: 'running', phase: 'prepare', progress: 0, message: '准备中…', result: null, readBytes: 0, totalBytes: 0 }
  reuseJobs.set(jobId, job)
  runRemoteReuse(job, { srcPath, dstMount, dstDir: dstDir || '/' }).catch((e) => {
    job.state = 'error'
    job.message = String(e?.message || e)
  })
  res.json({ code: 200, message: 'success', data: { jobId } })
})

app.get('/api/reuse/remote/:id', (req, res) => {
  const job = reuseJobs.get(req.params.id)
  if (!job) return fail(res, new Error('任务不存在或已过期'), 404)
  res.json({ code: 200, message: 'success', data: job })
})

// ---- 123 云盘「生成直链」 --------------------------------------------------
// 把挂载内的文件路径解析成 123 的 fileID，再调开放平台 /api/v1/direct-link/url。
// 前提：账号已开通直链空间（VIP），且该文件夹已在 123 官网启用直链空间。

// 找到路径所属的 123 挂载，并取出其客户端密钥（取匹配到的最长挂载路径）
async function pan123CredsForPath(filePath, loadStorages = () => olGetJson('/api/admin/storage/list')) {
  // 环境变量优先：用于本机 OpenList 没有「123 Open」挂载的部署（如阿里云的 resolve 节点），
  // 直接由 PAN123_CLIENT_ID / PAN123_CLIENT_SECRET 提供凭据、PAN123_MOUNT 提供挂载前缀，
  // 从而让 resolve 不依赖 OpenList 存储列表。
  const envId = (process.env.PAN123_CLIENT_ID || '').trim()
  const envSecret = (process.env.PAN123_CLIENT_SECRET || '').trim()
  if (envId && envSecret) {
    const mount = (process.env.PAN123_MOUNT || '/123pan').replace(/\/+$/, '') || '/'
    return { mount, ClientID: envId, ClientSecret: envSecret }
  }
  const { json } = await loadStorages()
  const records = (json.data?.content || []).filter(
    (s) => s.driver === '123 Open' && typeof s.mount_path === 'string' && s.mount_path.startsWith('/'),
  )
  const norm = (p) => String(p).replace(/\/+$/, '') || '/'
  const rec = records
    .filter((s) => {
      const m = norm(s.mount_path)
      return filePath === m || (m !== '/' && filePath.startsWith(m + '/'))
    })
    .sort((a, b) => norm(b.mount_path).length - norm(a.mount_path).length)[0]
  if (!rec) throw new Error('该路径不在任何「123 开放平台」挂载下')

  let addition = {}
  try {
    addition = JSON.parse(rec.addition || '{}')
  } catch {
    /* ignore */
  }
  const { ClientID, ClientSecret } = addition
  if (!ClientID || !ClientSecret) throw new Error('该 123 挂载缺少 ClientID / ClientSecret')
  return { mount: rec.mount_path, ClientID, ClientSecret }
}

// 逐级解析出文件在其父目录下的 fileID
async function pan123FileId(token, segments, listDir = pan123List) {
  if (!segments.length) throw new Error('请选择文件')
  const name = segments[segments.length - 1]
  const parentId = await pan123ResolveParent(token, segments.slice(0, -1), { listDir })
  const list = await listDir(token, parentId)
  const hit = list.find((i) => i.filename === name)
  if (!hit) throw new Error(`123 上找不到文件：${name}`)
  if (hit.type === 1) throw new Error('目录不支持生成直链')
  return hit.fileID ?? hit.fileId
}

// 给 123 直链追加 URL 鉴权签名（账号开启 URL鉴权 后必需）。
// 未配置鉴权密钥时原样返回；解析失败也原样返回（保持向后兼容）。
function pan123SignDirectLink(rawUrl, signedAtSec = Math.floor(Date.now() / 1000), ttlSec = PAN123_AUTH_TTL) {
  if (!PAN123_AUTH_KEY) return rawUrl
  let uid = ''
  let path = ''
  try {
    const u = new URL(rawUrl)
    uid = u.pathname.split('/').filter(Boolean)[0] || ''
    path = decodeURIComponent(u.pathname)
  } catch {
    return rawUrl
  }
  if (!uid) return rawUrl
  const expire = signedAtSec + ttlSec
  const rand = Math.floor(Math.random() * 1e6)
  const md5 = crypto.createHash('md5').update(`${path}-${expire}-${rand}-${uid}-${PAN123_AUTH_KEY}`).digest('hex')
  const authKey = `${expire}-${rand}-${uid}-${md5}`
  return `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}auth_key=${authKey}`
}

async function pan123LinkEntry(filePath, batch) {
  const cached = cacheGet(pan123LinkCache, filePath)
  if (cached) return cached
  const { mount, ClientID, ClientSecret } = await pan123CredsForPath(filePath, batch?.loadStorages)
  const mountSegs = mount.split('/').filter(Boolean)
  const allSegs = String(filePath).split('/').filter(Boolean)
  const token = await (batch ? batch.token(ClientID, ClientSecret) : pan123Token(ClientID, ClientSecret))
  const fileId = await pan123FileId(token, allSegs.slice(mountSegs.length), batch?.listDir)
  const entry = await pan123LinkById(token, fileId, batch?.read)
  cacheSet(pan123LinkCache, filePath, entry)
  return entry
}

async function pan123RawLinkById(token, fileId, read = pan123Read) {
  const query = new URLSearchParams({ fileID: String(fileId) })
  const data = await read(`/api/v1/direct-link/url?${query}`, {
    headers: {
      'Content-Type': 'application/json',
      Platform: 'open_platform',
      Authorization: `Bearer ${token}`,
    },
  }, '获取 123 直链失败')
  const url = data?.url
  if (typeof url !== 'string' || !url) throw new Error('123 未返回有效直链')
  return url
}

async function pan123LinkById(token, fileId, read = pan123Read) {
  const rawUrl = await pan123RawLinkById(token, fileId, read)
  return { rawUrl, url: pan123SignDirectLink(rawUrl), expiresAt: Date.now() + PAN123_CACHE_TTL * 1000 }
}

function pan123PlaybackTarget(url) {
  const target = new URL(url)
  if (target.protocol !== 'https:' || !target.hostname.endsWith('.cdn.123clouddisk.com') ||
      target.username || target.password || target.port || /[\r\n]/.test(url)) {
    throw new Error('123 返回了不受支持的播放地址')
  }
  return target
}

function resolvePan123Playback(fileId, batch) {
  return pan123Playback.get(fileId, async (requiredSec) => {
    const { ClientID, ClientSecret } = await pan123CredsForPath('/123pan', batch?.loadStorages)
    const token = await (batch ? batch.token(ClientID, ClientSecret) : pan123Token(ClientID, ClientSecret))
    const raw = pan123PlaybackTarget(await pan123RawLinkById(token, fileId, batch?.read))
    if (!PAN123_AUTH_KEY) return { signedUrl: raw.href }
    raw.searchParams.delete('auth_key')
    const signedAtSec = Math.floor(Date.now() / 1000)
    const configuredTTL = Number.isFinite(PAN123_AUTH_TTL) ? Math.ceil(PAN123_AUTH_TTL) : 21600
    const signedUrl = pan123SignDirectLink(raw.href, signedAtSec, Math.max(configuredTTL, requiredSec + 1))
    const expiresSec = Number(new URL(signedUrl).searchParams.get('auth_key')?.split('-')[0])
    if (!Number.isSafeInteger(expiresSec) || expiresSec <= signedAtSec) throw new Error('生成 123 播放签名失败')
    return { signedUrl, signedAt: signedAtSec * 1000, signatureExpiresAt: expiresSec * 1000 }
  })
}

async function pan123DirectLink(filePath) {
  return (await pan123LinkEntry(filePath)).url
}

app.get('/api/pan123/direct-link', async (req, res) => {
  const filePath = String(req.query.path || '')
  if (!filePath) return fail(res, new Error('path required'), 400)
  try {
    const url = await pan123DirectLink(filePath)
    res.json({ code: 200, message: 'success', data: { url } })
  } catch (e) {
    fail(res, e)
  }
})

// ---- 123 云盘「分享转存」（分享 Etag → 秒传，跨账号） ----------------------
// 思路：123 分享页的 /b/api/share/get 会返回每个文件的 Etag（即 MD5），
// 拿到 MD5 后直接走既有秒传链路 reuseToPan123（开放平台按 md5 复用），
// 因此无需保存 123 账号密码，也无需真正下载分享文件。
// 注意：本接口为 123 网页端非公开接口，可能受风控影响。

// 注意：分享接口主域名是 www.123pan.cn；www.123pan.com 现已返回 404 页面（域名迁移）。
const PAN123_WEB_BASE = 'https://www.123pan.cn'

function pan123WebHeaders() {
  return {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    Accept: 'application/json, text/plain, */*',
    Referer: 'https://www.123pan.cn/',
  }
}

// 把各种形态的 123 分享地址解析成 shareKey
// 支持：https://www.123pan.com/s/AbCdEf-1234、https://{uid}.share.123pan.cn/123pan/{key}、
// 以及直接粘贴的 shareKey 本身
function parsePan123ShareKey(input) {
  const raw = String(input || '').trim()
  if (!raw) throw new Error('请提供 123 分享链接')
  const m = raw.match(/\/(?:s|123pan)\/([^/?#\s]+)/i)
  let key = m ? m[1] : raw.replace(/\s+/g, '')
  key = key.split(/[?#]/)[0].replace(/\.html$/i, '')
  if (!/^[A-Za-z0-9_-]+$/.test(key)) throw new Error(`无法从链接中解析出分享标识：${raw}`)
  return key
}

async function pan123ListShare({ shareKey, pwd, parentFileId = 0 }) {
  const query = new URLSearchParams({
    limit: '100',
    next: '0',
    orderBy: 'file_name',
    orderDirection: 'asc',
    shareKey,
    SharePwd: pwd || '',
    ParentFileId: String(parentFileId),
    Page: '1',
  })
  const url = `${PAN123_WEB_BASE}/b/api/share/get?${query}`
  const res = await fetch(url, { headers: pan123WebHeaders() })
  const json = await parseJson(res)
  if (json.code !== 0) throw new Error(json.message || `123 分享接口返回错误（code ${json.code}）`)
  const data = json.data || {}
  if (data.Expired) throw new Error('该分享已失效')
  const list = Array.isArray(data.InfoList) ? data.InfoList : []
  return {
    shareName: data.ShareName || data.FileName || '',
    files: list.map((i) => ({
      fileId: i.FileId ?? i.fileId,
      name: i.FileName ?? i.fileName,
      isDir: Number(i.Type ?? i.type) === 1,
      size: Number(i.Size ?? i.size ?? 0),
      md5: String(i.Etag ?? i.etag ?? '').toLowerCase(),
      parentFileId: i.ParentFileId ?? i.parentFileId,
    })),
  }
}

// 递归遍历分享根下所有目录，扁平化返回全部文件（仅文件，不含目录）
async function pan123ListShareAll({ shareKey, pwd }) {
  const files = []
  let shareName = ''
  const queue = [{ parent: 0 }]
  let guard = 0
  while (queue.length) {
    if (guard++ > 500) break
    const { parent } = queue.shift()
    const out = await pan123ListShare({ shareKey, pwd, parentFileId: parent })
    if (!shareName) shareName = out.shareName
    for (const f of out.files) {
      if (f.isDir) queue.push({ parent: f.fileId })
      else files.push(f)
    }
  }
  return { shareName, files }
}

app.post('/api/pan123/share/parse', async (req, res) => {
  const { url, password, parentFileId, recursive } = req.body || {}
  try {
    const shareKey = parsePan123ShareKey(url)
    const pwd = String(password || '').trim() === '-' ? '' : String(password || '').trim()
    if (recursive) {
      const all = await pan123ListShareAll({ shareKey, pwd })
      return res.json({
        code: 200,
        message: 'success',
        data: { shareKey, shareName: all.shareName, parentFileId: 0, files: all.files, recursive: true },
      })
    }
    const out = await pan123ListShare({ shareKey, pwd, parentFileId: Number(parentFileId) || 0 })
    res.json({
      code: 200,
      message: 'success',
      data: { shareKey, shareName: out.shareName, parentFileId: Number(parentFileId) || 0, files: out.files },
    })
  } catch (e) {
    fail(res, e)
  }
})

app.post('/api/pan123/transfer', async (req, res) => {
  const { dstMount, dstDir, items, createMissing } = req.body || {}
  if (!dstMount) return fail(res, new Error('请选择转存目标（123 挂载）'), 400)
  if (!Array.isArray(items) || !items.length) return fail(res, new Error('请选择要转存的文件'), 400)
  const targetDir = dstDir || dstMount
  try {
    // 挂载/令牌/父目录只解析一次，供整批文件复用；准备失败则整批标记失败
    let ctx
    try {
      ctx = await prepareReuseContext({ dstMount, dstDir: targetDir, createMissing: !!createMissing })
    } catch (e) {
      const msg = String(e?.message || e)
      const results = items.map((it) => ({ name: it.name, ok: false, message: msg }))
      return res.json({ code: 200, message: `成功 0/${results.length}`, data: { results } })
    }

    const results = new Array(items.length)
    let cursor = 0
    const CONCURRENCY = Math.min(6, items.length)
    async function worker() {
      while (cursor < items.length) {
        const idx = cursor++
        const it = items[idx]
        try {
          if (!it.md5) throw new Error('该文件缺少 MD5（Etag），无法秒传')
          if (!it.name || it.size === undefined || it.size === null) throw new Error('文件信息不完整')
          const out = await reuseWithContext(ctx, {
            filename: it.name,
            size: Number(it.size),
            md5: String(it.md5).toLowerCase(),
          })
          results[idx] = { name: it.name, ok: !!out.reuse, message: out.reuse ? '转存成功' : out.message, fileId: out.fileId }
        } catch (e) {
          results[idx] = { name: it.name, ok: false, message: String(e?.message || e) }
        }
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker))

    // 秒传完成后统一刷新一次 OpenList 目录缓存（不再逐文件刷新）
    try {
      await olJson('/api/fs/list', { path: targetDir, page: 1, per_page: 0, refresh: true })
    } catch {
      /* 刷新缓存失败不影响转存结果 */
    }

    const okCount = results.filter((r) => r.ok).length
    res.json({ code: 200, message: `成功 ${okCount}/${results.length}`, data: { results } })
  } catch (e) {
    fail(res, e)
  }
})

// ---- 123 云盘「已存在」校验（按目录名比对，只读） ---------------------------
// 场景：搜索结果页「一键校验」，判断某资源（转存时会新建的目录名）是否已在 123 目标目录下。
// 仅列目录、按 filename 比对，不创建任何文件/目录；目标目录不存在时视为全部「未存在」。
// 比对用的归一化键：搜索标题通常带装饰（前导 emoji 如 `🎬`、`【…】` 前缀、
// 画质/字幕等后缀），而 123 上的目录名是转存时由分享名生成的干净名，直接比对必然误判。
// 处理：去掉 `{…}` 标记 → 去前导 emoji / 符号 / 方括号装饰 → 截断到首个年份 `(YYYY)`（含）→ 折叠空白并小写。
// 两侧都归一化后再比，避免「命名目录下有却被判为未存在」。
function coreCheckKey(s) {
  let t = String(s || '')
  t = t.replace(/\{[^{}]*\}/g, ' ') // 去掉 {tmdb-751} 之类的标记
  t = t.replace(/^[\s\u200d\ufe0f\p{Extended_Pictographic}\u2600-\u27bf\u2b00-\u2bff]+/gu, '') // 去前导 emoji/符号
  t = t.replace(/^[【\[][^】\]]*[】\]]\s*/, '') // 去前导 【…】 / […]
  const m = t.match(/^(.*?[（(]\s*(?:19|20)\d{2}\s*[)）])/) // 截断到首个年份括号
  if (m) t = m[1]
  return t.replace(/\s+/g, ' ').trim().toLowerCase()
}

app.post('/api/pan123/exists', async (req, res) => {
  const { dstMount, dstDir, names } = req.body || {}
  if (!dstMount) return fail(res, new Error('请选择 123 挂载'), 400)
  if (!Array.isArray(names) || !names.length) return fail(res, new Error('缺少待校验名称'), 400)
  try {
    const { json } = await olGetJson('/api/admin/storage/list')
    const rec = (json.data?.content || []).find((s) => s.mount_path === dstMount)
    if (!rec) throw new Error(`目标挂载不存在：${dstMount}`)
    if (rec.driver !== '123 Open') throw new Error(`目标挂载不是「123 开放平台」驱动（当前：${rec.driver}）`)
    let addition = {}
    try {
      addition = JSON.parse(rec.addition || '{}')
    } catch {
      /* ignore */
    }
    const { ClientID, ClientSecret } = addition
    if (!ClientID || !ClientSecret) throw new Error('目标 123 挂载缺少 ClientID / ClientSecret')

    const token = await pan123Token(ClientID, ClientSecret)
    const mountSegs = dstMount.split('/').filter(Boolean)
    const allSegs = String(dstDir || dstMount).split('/').filter(Boolean)
    let existing = new Set()
    try {
      const parentId = await pan123ResolveParent(token, allSegs.slice(mountSegs.length), { create: false })
      const list = await pan123List(token, parentId)
      existing = new Set(list.map((i) => coreCheckKey(i.filename)))
    } catch (e) {
      // 目标目录尚不存在 → 该位置下没有任何文件，视为全部「未存在」
      if (!String(e?.message || e).includes('找不到目录')) throw e
    }
    const results = names.map((n) => ({ name: String(n), exists: existing.has(coreCheckKey(n)) }))
    res.json({ code: 200, message: 'success', data: { results } })
  } catch (e) {
    fail(res, e)
  }
})

// ---- 123 盘 strm 管理系统 ---------------------------------------------------
// 目标：选 123 源目录/单文件，在阿里云 STRM 专用挂载下生成文件。

async function strmRoot() {
  const { json } = await olGetJson('/api/admin/storage/list', {}, AbortSignal.timeout(15000))
  if (json?.code !== 200) throw new Error(json?.message || '无法获取 OpenList 挂载配置')
  return requireStrmMount(json.data?.content ?? [], EMBY_SSH_HOST)
}

app.get('/api/strm/targets', async (req, res) => {
  const target = req.query.path ?? STRM_MOUNT
  if (!isStrmTarget(target)) return fail(res, new Error('STRM 目标目录不在专用挂载内'), 400)
  try {
    await strmRoot()
    const { json } = await olJson('/api/fs/list', { path: target, page: 1, per_page: 0, refresh: true })
    if (json?.code !== 200) throw new Error(json?.message || '无法读取 STRM 目标目录')
    res.json(json)
  } catch (e) {
    fail(res, e, e.status)
  }
})
// 生成固定的 fileID 播放入口，不在批量生成时请求直链。

const STRM_VIDEO_EXTS = new Set([
  '.mkv', '.mp4', '.ts', '.avi', '.mov', '.wmv', '.flv', '.m4v',
  '.webm', '.mpg', '.mpeg', '.rmvb', '.rm', '.iso',
])

const STRM_PAN123_REQUEST_GAP_MS = 450
const STRM_PAN123_MAX_RETRY_WAIT_MS = 30_000
let strmPan123Queue = Promise.resolve()
let strmPan123NextRequest = 0
let strmPan123CooldownError

// STRM jobs and TV sync share request pacing and cooldown across all readers.
function strmPan123Read(pathname, init, errorMessage) {
  return queuedPan123Read(pathname, init, errorMessage)
}

const tvPan123Tokens = new Map()
function tvPan123Read(pathname, init) {
  return queuedPan123Read(pathname, { ...init, redirect: 'error' }, 'TV sync 123 request failed', tvSync.base)
    .catch(() => { throw new Error('TV sync 123 request failed') })
}

function queuedPan123Read(pathname, init, errorMessage, base) {
  const result = strmPan123Queue.then(async () => {
    for (let attempt = 0; ; attempt += 1) {
      const wait = strmPan123NextRequest - Date.now()
      if (wait > STRM_PAN123_MAX_RETRY_WAIT_MS) throw strmPan123CooldownError
      if (wait > 0) await delay(wait)
      strmPan123NextRequest = Date.now() + STRM_PAN123_REQUEST_GAP_MS
      try {
        return await pan123Read(pathname, { ...init, signal: AbortSignal.timeout(15_000) }, errorMessage, base)
      } catch (e) {
        if (!e.rateLimited) throw e
        const retryAfterMs = /^\d+$/.test(e.retryAfter)
          ? Number(e.retryAfter) * 1000
          : Date.parse(e.retryAfter) - Date.now()
        const backoff = Math.max(1000 * 2 ** attempt, retryAfterMs || 0)
        strmPan123NextRequest = Date.now() + backoff
        strmPan123CooldownError = e
        if (attempt >= 3 || backoff > STRM_PAN123_MAX_RETRY_WAIT_MS) throw e
      }
    }
  })
  strmPan123Queue = result.catch(() => {})
  return result
}

function createStrmPan123Batch() {
  let storages
  const tokens = new Map()
  const dirsByToken = new Map()
  return {
    read: strmPan123Read,
    loadStorages: () => (storages ??= olGetJson('/api/admin/storage/list')),
    token(clientId, secret) {
      if (!tokens.has(clientId)) tokens.set(clientId, pan123Token(clientId, secret, strmPan123Read))
      return tokens.get(clientId)
    },
    listDir(token, parentId) {
      if (!dirsByToken.has(token)) dirsByToken.set(token, new Map())
      const dirs = dirsByToken.get(token)
      if (!dirs.has(parentId)) dirs.set(parentId, pan123List(token, parentId, strmPan123Read))
      return dirs.get(parentId)
    },
  }
}

function isVideoName(name) {
  const i = String(name).lastIndexOf('.')
  if (i < 0) return false
  return STRM_VIDEO_EXTS.has(String(name).slice(i).toLowerCase())
}

// strm 内容里的签名：对源文件路径做 HMAC-SHA256，取前 16 位十六进制
function strmSign(filePath) {
  return crypto.createHmac('sha256', STRM_SIGN_SECRET).update(String(filePath)).digest('hex').slice(0, 16)
}

async function strmContentUrl(filePath, batch) {
  if (!STRM_FILE_ID_SECRET || STRM_FILE_ID_SECRET === 'wdm-strm') throw new Error('播放签名未配置')
  const origin = URL.canParse(STRM_FILE_ID_ORIGIN) ? new URL(STRM_FILE_ID_ORIGIN) : null
  if (!origin || origin.protocol !== 'https:' || origin.href !== origin.origin + '/') {
    throw new Error('STRM_FILE_ID_ORIGIN 必须是 HTTPS 站点地址')
  }
  const { mount, ClientID, ClientSecret } = await pan123CredsForPath('/123pan', batch.loadStorages)
  const prefix = mount.replace(/\/+$/, '') + '/'
  if (!filePath.startsWith(prefix)) throw new Error(`固定播放入口只支持 ${mount} 挂载`)
  const token = await batch.token(ClientID, ClientSecret)
  const id = await pan123FileId(token, filePath.slice(prefix.length).split('/'), batch.listDir)
  if (typeof id === 'number' && !Number.isSafeInteger(id)) throw new Error('123 返回的 fileID 超出安全整数范围')
  const fileId = String(id)
  if (!STRM_FILE_ID_PATTERN.test(fileId)) throw new Error('123 返回的 fileID 无效')
  await pan123Playback.ensureDuration(fileId, () => resolvePan123Playback(fileId, batch))
  return `${origin.origin}/api/stream/pan123/${fileId}?sign=${strmFileIdSignature(fileId).toString('hex')}`
}

function strmFileIdSignature(fileId) {
  return crypto.createHmac('sha256', STRM_FILE_ID_SECRET).update(`pan123:file:${fileId}`).digest()
}

// 递归列目录（经 OpenList），返回所有文件（含路径），目录入栈继续遍历
async function listDirRecursive(dir) {
  const out = []
  const stack = [dir]
  const GUARD = 5000
  let steps = 0
  while (stack.length) {
    if (++steps > GUARD) throw new Error(`目录过大，递归已超过 ${GUARD} 层/次上限`)
    const cur = stack.pop()
    const { json } = await olJson('/api/fs/list', { path: cur, page: 1, per_page: 0, refresh: false })
    if (json.code !== 200) throw new Error(json.message || `列出目录失败：${cur}`)
    for (const it of json.data?.content || []) {
      const p = joinPath(cur, it.name)
      if (it.is_dir) stack.push(p)
      else out.push({ path: p, name: it.name, size: Number(it.size) || 0 })
    }
  }
  return out
}

async function runPool(items, limit, worker) {
  let cursor = 0
  const size = Math.max(1, Math.min(limit, items.length))
  const runners = Array.from({ length: size }, async () => {
    while (cursor < items.length) {
      const idx = cursor++
      await worker(items[idx], idx)
    }
  })
  await Promise.all(runners)
}

const strmJobs = new Map()

async function runStrmJob(job, { sources, dstDirs }) {
  try {
    // 1. 递归扫描源，收集待生成文件及其「目标内相对目录」
    job.phase = 'scan'
    job.message = '正在递归扫描源目录…'
    const files = [] // { src, name, relDir }
    for (const src of sources) {
      if (src.isDir) {
        const found = await listDirRecursive(src.path)
        const base = String(src.path).replace(/\/+$/, '')
        // 目录源：在目标目录下新建与源目录同名的子目录，strm 全部放进去
        const dirName = baseName(base)
        for (const f of found) {
          if (!isVideoName(f.name)) continue
          // 源目录下的相对子目录：/a/b/c.mkv 相对 /a/b -> 'b'；再拼上源目录名
          const sub = parentDir(f.path).slice(base.length).replace(/^\/+/, '')
          const relDir = sub ? joinPath(dirName, sub) : dirName
          files.push({ src: f.path, name: f.name, relDir })
        }
      } else {
        if (isVideoName(src.path)) files.push({ src: src.path, name: baseName(src.path), relDir: '' })
      }
    }

    // 2. 组装任务：每个文件 × 每个目标目录
    const targets = []
    for (const f of files) {
      for (const dst of dstDirs) {
        const strmName = f.name.replace(/\.[^.]+$/, '') + '.strm'
        const dir = f.relDir ? joinPath(dst, f.relDir) : dst
        const target = joinPath(dir, strmName)
        if (!isStrmTarget(target)) throw new Error(`无效的 STRM 文件路径：${target}`)
        targets.push({ src: f.src, dst: target })
      }
    }

    job.total = targets.length
    job.message = `共 ${files.length} 个源文件 × ${dstDirs.length} 个目标 = ${targets.length} 个 strm`
    if (!targets.length) {
      job.state = 'done'
      job.phase = 'done'
      job.message = '未发现可生成的视频文件'
      return
    }

    // 3. 共享源目录查询；目标写入维持独立的工作池。
    job.phase = 'generate'
    await strmRoot()
    const sourceUrls = new Map()
    const batch = createStrmPan123Batch()
    await runPool(targets, 8, async (t) => {
      let stage = '查找 123 文件 ID'
      try {
        if (!sourceUrls.has(t.src)) sourceUrls.set(t.src, strmContentUrl(t.src, batch))
        const body = Buffer.from(await sourceUrls.get(t.src) + '\n', 'utf-8')
        stage = '写入目标'
        const { status, json } = await olPut(t.dst, body)
        if (status >= 400 || (json && json.code && json.code !== 200)) {
          throw new Error((json && json.message) || `写入失败（HTTP ${status}）`)
        }
        job.created += 1
      } catch (e) {
        if (job.errors.length < 500) job.errors.push({ name: t.dst, message: `${stage}：${e?.message || e}` })
      } finally {
        job.done += 1
        job.message = `已处理 ${job.done}/${job.total}`
      }
    })

    // 写入完成后主动刷新各目标目录的 OpenList 缓存，
    // 否则前端刷新拿到的仍是旧列表，看不到新生成的 strm
    for (const dst of dstDirs) {
      try {
        await olJson('/api/fs/list', { path: dst || '/', page: 1, per_page: 0, refresh: true })
      } catch {
        /* 忽略刷新失败 */
      }
    }

    job.state = 'done'
    job.phase = 'done'
    job.message = `完成：成功 ${job.created}/${job.total}${job.errors.length ? `，失败 ${job.errors.length}` : ''}`
  } catch (e) {
    job.state = 'error'
    job.message = String(e?.message || e)
  }
}

// 扫描预览：递归列出源目录下所有视频文件
app.post('/api/strm/scan', async (req, res) => {
  const dir = String(req.body?.dir || '')
  if (!dir) return fail(res, new Error('请提供源目录'), 400)
  try {
    const found = await listDirRecursive(dir)
    const files = found.filter((f) => isVideoName(f.name))
    res.json({ code: 200, message: 'success', data: { total: files.length, files } })
  } catch (e) {
    fail(res, e)
  }
})

// 生成 strm：异步任务，返回 jobId 供轮询
app.post('/api/strm/generate', async (req, res) => {
  const { sources, dstDirs } = req.body || {}
  if (!Array.isArray(sources) || !sources.length) return fail(res, new Error('请选择要生成的源目录或文件'), 400)
  if (!Array.isArray(dstDirs) || !dstDirs.length) return fail(res, new Error('请至少选择一个目标目录'), 400)
  if (!dstDirs.every(isStrmTarget)) return fail(res, new Error('STRM 目标目录必须位于阿里云专用挂载内'), 400)
  try { await strmRoot() }
  catch (e) { return fail(res, e, e.status) }
  const id = crypto.randomUUID()
  const job = {
    state: 'running',
    phase: 'scan',
    done: 0,
    total: 0,
    created: 0,
    message: '',
    errors: [],
  }
  strmJobs.set(id, job)
  void runStrmJob(job, { sources, dstDirs: [...new Set(dstDirs)] })
  res.json({ code: 200, message: 'success', data: { jobId: id } })
})

app.get('/api/strm/job/:id', (req, res) => {
  const job = strmJobs.get(req.params.id)
  if (!job) return fail(res, new Error('任务不存在'), 404)
  res.json({ code: 200, message: 'success', data: job })
})

// 接口间接层（形态 A）：取最新 123 直链后 302 跳转，由客户端直连 123。
// 仅兼容旧 strm；本服务只回跳转、不转发媒体流。
// 硬约束：必须返回 302 或媒体流（Emby 客户端只认能直接播的响应，不能返回 JSON）。
app.get('/api/stream/resolve', async (req, res) => {
  const filePath = String(req.query.path || '')
  const sign = String(req.query.sign || '')
  if (!filePath) return fail(res, new Error('path required'), 400)
  if (sign !== strmSign(filePath)) return fail(res, new Error('签名无效'), 403)
  try {
    const realUrl = await pan123DirectLink(filePath)
    res.redirect(302, realUrl)
  } catch (e) {
    fail(res, e)
  }
})

app.get('/api/stream/pan123/:fileId', async (req, res) => {
  res.set('Cache-Control', 'private, no-store')
  const { fileId } = req.params
  const sign = req.query.sign
  if (!STRM_FILE_ID_SECRET || STRM_FILE_ID_SECRET === 'wdm-strm') return fail(res, new Error('播放签名未配置'), 503)
  if (!STRM_FILE_ID_PATTERN.test(fileId)) return fail(res, new Error('fileID 无效'), 400)
  const expected = strmFileIdSignature(fileId)
  if (typeof sign !== 'string' || !/^[0-9a-f]{64}$/.test(sign) ||
      !crypto.timingSafeEqual(Buffer.from(sign, 'hex'), expected)) {
    return fail(res, new Error('签名无效'), 403)
  }
  try {
    const url = await resolvePan123Playback(fileId)
    const target = pan123PlaybackTarget(url)
    res.status(302).set('Location', target.href).end()
    void pan123Playback.ensureDuration(fileId, () => target.href)
  } catch (e) {
    fail(res, e)
  }
})

// ---- SFTP 挂载：SSH 到源服务器跑 md5sum ------------------------------------
// 场景：feralhosting 等远端服务器的文件通过 OpenList 的 SFTP 驱动挂载。
// 计算 MD5 时不必把整个文件经 OpenList 下载回来（几十 GB 会极慢），
// 直接用挂载里保存的凭据 SSH 登录源服务器执行 `md5sum`，秒出结果。

// 找到路径所属的 SFTP 挂载，并解析出连接参数（取匹配到的最长挂载路径）
async function sftpCredsForPath(filePath, storages) {
  storages ??= (await olGetJson('/api/admin/storage/list')).json.data?.content || []
  const records = storages.filter(
    (s) => s.driver === 'SFTP' && typeof s.mount_path === 'string' && s.mount_path.startsWith('/'),
  )
  const norm = (p) => String(p).replace(/\/+$/, '') || '/'
  const rec = records
    .filter((s) => {
      const m = norm(s.mount_path)
      return filePath === m || (m !== '/' && filePath.startsWith(m + '/'))
    })
    .sort((a, b) => norm(b.mount_path).length - norm(a.mount_path).length)[0]
  if (!rec) throw new Error('该路径不在任何 SFTP 挂载下')

  let addition = {}
  try {
    addition = JSON.parse(rec.addition || '{}')
  } catch {
    /* ignore */
  }
  const { address, username, password, private_key, passphrase, root_folder_path } = addition
  if (!address) throw new Error('该 SFTP 挂载缺少 address（应形如 host:port）')
  if (!username) throw new Error('该 SFTP 挂载缺少 username')
  if (!password && !private_key) throw new Error('该 SFTP 挂载缺少 password 或 private_key')

  const [host, portStr] = String(address).split(':')
  const port = Number(portStr) || 22

  // 挂载内相对路径：如 filePath=/feral/a/b.mkv, mount=/feral -> rel=/a/b.mkv
  const rel = String(filePath).slice(norm(rec.mount_path).length)
  const root = String(root_folder_path || '').replace(/\/+$/, '')
  const remotePath = root ? root + (rel.startsWith('/') ? rel : '/' + rel) : rel || '/'

  return { mount: rec.mount_path, host, port, username, password, privateKey: private_key, passphrase, remotePath }
}

// 通过 SSH 执行 `md5sum -- '<文件>'`，返回 32 位十六进制 MD5。
// 缓存策略：若旁支 `.md5` 文件存在且其 mtime >= 源文件 mtime，直接读取缓存；否则计算并写回 .md5。
function sshRunMd5({ host, port, username, password, privateKey, passphrase, remotePath }) {
  return new Promise((resolve, reject) => {
    const conn = new SshClient()
    const quoted = `'${String(remotePath).replace(/'/g, `'\\''`)}'`
    const md5File = `${remotePath}.md5`
    const quotedMd5 = `'${md5File.replace(/'/g, `'\\''`)}'`
    // 先查缓存：.md5 存在且比源文件新 -> 直接读
    const probe = `if [ -f ${quotedMd5} ] && [ ${quotedMd5} -nt ${quoted} ]; then cat ${quotedMd5}; exit 0; fi; echo __NEED_HASH__`
    let out = ''
    let err = ''
    let settled = false
    const finish = (fn, arg) => {
      if (settled) return
      settled = true
      try {
        conn.end()
      } catch {
        /* ignore */
      }
      fn(arg)
    }

    const execMd5 = () => {
      out = ''
      err = ''
      conn.exec(`md5sum -- ${quoted} | awk '{print $1}' | tee ${quotedMd5}`, (e, stream) => {
        if (e) return finish(reject, e)
        stream.on('data', (d) => {
          out += d.toString()
        })
        stream.stderr.on('data', (d) => {
          err += d.toString()
        })
        stream.on('close', (code) => {
          if (code !== 0) return finish(reject, new Error(err.trim() || `md5sum 退出码 ${code}`))
          const md5 = (out.match(/[0-9a-f]{32}/i) || [])[0]
          if (!md5) return finish(reject, new Error('md5sum 未返回结果，请确认文件存在'))
          finish(resolve, md5.toLowerCase())
        })
      })
    }

    conn.on('ready', () => {
      conn.exec(probe, (e, stream) => {
        if (e) return finish(reject, e)
        stream.on('data', (d) => {
          out += d.toString()
        })
        stream.stderr.on('data', (d) => {
          err += d.toString()
        })
        stream.on('close', (code) => {
          if (code !== 0) return finish(reject, new Error(err.trim() || `probe 退出码 ${code}`))
          const md5 = (out.match(/[0-9a-f]{32}/i) || [])[0]
          if (md5) return finish(resolve, md5.toLowerCase())
          // 未命中缓存，执行计算
          execMd5()
        })
      })
    })
    conn.on('error', (e) => finish(reject, e))
    conn.connect({
      host,
      port,
      username,
      password: password || undefined,
      privateKey: privateKey || undefined,
      passphrase: passphrase || undefined,
      readyTimeout: 20000,
    })
  })
}

app.post('/api/sftp/md5', async (req, res) => {
  const srcPath = String(req.body?.srcPath || '')
  if (!srcPath) return fail(res, new Error('srcPath required'), 400)
  try {
    const cred = await sftpCredsForPath(srcPath)
    const md5 = await sshRunMd5(cred)
    res.json({ code: 200, message: 'success', data: { md5, path: cred.remotePath } })
  } catch (e) {
    fail(res, e)
  }
})

// ---- SFTP(feral) → S3/R2：在源服务器本机用 rclone 直传 -----------------------
// 背景：OpenList 的 fs/copy 跨协议（SFTP→S3）无法服务端直传，只能经 OpenList 所在
// VPS 中转。此处在 feral 本机安装 rclone，凭 OpenList 里目标 S3 挂载的参数生成一个
// 专用 remote（不污染用户已有 rclone 配置），再通过现有 ssh2 通道执行 rclone
// copy/move，数据 feral → R2 直连，不经 VPS、不经浏览器。

const rcloneJobs = new Map()
const RCLONE_REMOTE = 'wdm_r2'

const normMount = (p) => String(p).replace(/\/+$/, '') || '/'

// 读取目标挂载（driver=S3）的 S3 参数
async function s3CredsForMount(mountPath, storages) {
  storages ??= (await olGetJson('/api/admin/storage/list')).json.data?.content || []
  const rec = storages.find(
    (s) => s.driver === 'S3' && normMount(s.mount_path) === normMount(mountPath),
  )
  if (!rec) throw new Error(`目标挂载「${mountPath}」不是 S3 驱动`)
  let addition = {}
  try {
    addition = JSON.parse(rec.addition || '{}')
  } catch {
    /* ignore */
  }
  const { endpoint, bucket, region, access_key_id, secret_access_key, root_folder } = addition
  if (!endpoint || !bucket || !access_key_id || !secret_access_key) {
    throw new Error(`挂载 ${mountPath} 缺少 S3 参数（endpoint/bucket/access_key_id/secret_access_key）`)
  }
  return {
    mount: rec.mount_path,
    endpoint,
    bucket,
    region: String(region || ''),
    accessKeyId: access_key_id,
    secretAccessKey: secret_access_key,
    rootFolder: String(root_folder || '').replace(/^\/+|\/+$/g, ''),
  }
}

const isSshHandshakeDrop = (e) =>
  ['ECONNRESET', 'EPIPE', 'ETIMEDOUT'].includes(e?.code) ||
  /Connection lost before handshake|socket hang up|Timed out while waiting for handshake/i.test(
    String(e?.message || e),
  )
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms))

function openSshJump({ host, port, jump }) {
  const child = spawn('/usr/bin/ssh', [
    '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10',
    '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=2', '-W', `${host}:${port}`, '--', jump,
  ], { stdio: ['pipe', 'pipe', 'ignore'] })
  const sock = Duplex.from({ readable: child.stdout, writable: child.stdin })
  child.on('error', (error) => sock.destroy(error))
  sock.once('close', () => child.kill())
  return sock
}

// 单次建连（不重试）：握手成功即 resolve 出可 exec 的会话对象。
function sshSessionOnce(params) {
  return new Promise((resolve, reject) => {
    const conn = new SshClient()
    const sock = params.jump ? openSshJump(params) : undefined
    let ready = false
    conn.on('ready', () => {
      ready = true
      resolve({
        // 在会话上执行一条命令，返回退出码；timeoutMs：0=不限
        exec(cmd, { input, onStdout, onStderr, timeoutMs = 0 } = {}) {
          return new Promise((res, rej) => {
            let timer = null
            let done = false
            const end = (fn, arg) => {
              if (done) return
              done = true
              if (timer) clearTimeout(timer)
              fn(arg)
            }
            if (timeoutMs > 0) {
              timer = setTimeout(() => end(rej, new Error(`SSH 操作超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs)
            }
            conn.exec(cmd, (e, stream) => {
              if (e) return end(rej, e)
              if (onStdout) stream.setEncoding('utf8').on('data', onStdout)
              if (onStderr) stream.stderr.on('data', (d) => onStderr(d.toString()))
              stream.on('error', (error) => end(rej, error))
              stream.on('close', (code) => end(res, code))
              if (input !== undefined) stream.end(input)
            })
          })
        },
        end() {
          try {
            conn.end()
          } catch {
            /* ignore */
          } finally {
            sock?.destroy()
          }
        },
      })
    })
    conn.on('error', (e) => {
      if (!ready) {
        sock?.destroy()
        reject(e)
      }
    })
    conn.once('close', () => {
      if (!ready) reject(new Error('Connection lost before handshake'))
    })
    conn.connect({
      host: params.host,
      port: params.port,
      username: params.username,
      password: params.password || undefined,
      privateKey: params.privateKey || undefined,
      passphrase: params.passphrase || undefined,
      readyTimeout: params.readyTimeout ?? 25000,
      hostVerifier: params.hostVerifier,
      algorithms: params.algorithms,
      sock,
    })
  })
}

// 与源服务器建立一条 SSH 会话：一次连接复用于多条命令。
// 原因：feral 对短时间内的多次 SSH 建连会限流（首连OK、二连挂起），必须复用同一连接。
// 另外对“握手前掉线”做带退避的重试（此时尚未执行任何命令，重连不会产生重复传输）。
async function sshSession(params, { attempts = 4, delayMs = 5000 } = {}) {
  const localFeral = NODE_ENV === 'development' && params.mount === '/feral'
  const jumps = localFeral
    ? (process.env.FERAL_RCLONE_SSH_JUMPS || '').split(',').map((jump) => jump.trim()).filter(Boolean)
    : []
  const forward = localFeral && !jumps.length
    ? process.env.FERAL_RCLONE_SSH_FORWARD_PORT?.trim()
    : ''
  if (forward) {
    const port = Number(forward)
    if (!/^\d+$/.test(forward) || port < 1 || port > 65535) {
      throw new Error('FERAL_RCLONE_SSH_FORWARD_PORT 必须是有效的 TCP 端口')
    }
    params = { ...params, host: '127.0.0.1', port }
  }
  let lastErr
  for (let i = 0; i < attempts; i++) {
    try {
      const jump = jumps[i % jumps.length]
      return await sshSessionOnce(jump ? { ...params, jump } : params)
    } catch (e) {
      lastErr = e
      if (forward && e.code === 'ECONNREFUSED') {
        throw new Error(`Feral 本地 SSH 转发未监听（127.0.0.1:${params.port}），请先启动转发`)
      }
      if (!isSshHandshakeDrop(e) || i === attempts - 1) throw e
      await sleepMs(delayMs)
    }
  }
  throw lastErr
}

// 按 endpoint 推断 rclone 的 S3 provider（R2 / COS / OSS / AWS / 其它）
const rcloneProviderFor = (endpoint) => {
  const e = String(endpoint).toLowerCase()
  if (e.includes('r2.cloudflarestorage.com')) return 'Cloudflare'
  if (e.includes('myqcloud.com')) return 'TencentCOS'
  if (e.includes('aliyuncs.com')) return 'Alibaba'
  if (e.includes('amazonaws.com')) return 'AWS'
  return 'Other'
}

const rcloneConfigBody = (s3) => {
  const lines = [
    `[${RCLONE_REMOTE}]`,
    'type = s3',
    `provider = ${rcloneProviderFor(s3.endpoint)}`,
    `access_key_id = ${s3.accessKeyId}`,
    `secret_access_key = ${s3.secretAccessKey}`,
    `endpoint = ${s3.endpoint}`,
    'acl = private',
  ]
  if (s3.region && s3.region !== 'auto') lines.push(`region = ${s3.region}`)
  lines.push('')
  return lines.join('\n')
}

// 构建一次性远端脚本：确保 rclone → 写配置 → 逐项 copy/move，全部在一条 SSH exec 内完成。
// 原因：feral 每连接只允许一次 exec，后续 exec 会静默挂起。
function buildRcloneScript({ cred, s3, mode, names, items, dstRel }) {
  const srcBase = String(cred.remotePath || '').replace(/\/+$/, '')
  const verb = mode === 'move' ? 'move' : 'copy'
  const uploadConcurrency = normMount(cred.mount) === '/feral' && rcloneProviderFor(s3.endpoint) === 'Cloudflare'
    ? ' --s3-upload-concurrency 12'
    : ''
  const L = []
  L.push('set -e')
  L.push('exec </dev/null')
  // 1) 确保 rclone（优先 PATH，其次 ~/bin；都没有则下载安装到 ~/bin）
  L.push(
    'if command -v rclone >/dev/null 2>&1; then BIN="$(command -v rclone)"; ' +
      'elif [ -x "$HOME/bin/rclone" ]; then BIN="$HOME/bin/rclone"; else',
  )
  L.push('  echo @install')
  L.push('  mkdir -p "$HOME/bin" && cd "$HOME/bin"')
  L.push(
    '  curl --connect-timeout 15 --max-time 180 --retry 1 --retry-delay 3 -fsSL -o rclone.zip https://downloads.rclone.org/rclone-current-linux-amd64.zip',
  )
  L.push(
    '  if command -v unzip >/dev/null 2>&1; then unzip -o -j rclone.zip \'*/rclone\' >/dev/null; ' +
      'elif command -v python3 >/dev/null 2>&1; then python3 -c "import zipfile;z=zipfile.ZipFile(\'rclone.zip\');m=[n for n in z.namelist() if n.endswith(\'/rclone\')][0];open(\'rclone\',\'wb\').write(z.read(m))"; ' +
      'else echo __NO_UNZIP__ >&2; exit 1; fi',
  )
  L.push('  chmod +x "$HOME/bin/rclone" && rm -f rclone.zip && BIN="$HOME/bin/rclone"')
  L.push('fi')
  // 2) 写配置（引号 heredoc，避免变量展开）
  L.push('echo @config')
  L.push('mkdir -p "$HOME/.config/rclone"')
  L.push('cat > "$HOME/.config/rclone/wdm.conf" <<\'WDM_RCLONE_CONF\'')
  L.push(rcloneConfigBody(s3))
  L.push('WDM_RCLONE_CONF')
  // 先统计所有目录的实际字节，避免把不同大小的选中项等权计算。
  if (names.length) L.push('echo @scan')
  for (const [index, name] of names.entries()) {
    if (!items.get(name)?.is_dir) continue
    const src = shq(`${srcBase}/${name}`)
    L.push(`if SIZE=$("$BIN" size --json ${src}); then printf '@size ${index} %s\\n' "$(printf '%s' "$SIZE" | tr -d '\\n')"; fi`)
  }
  // 统计和阶段标记写入同一流，保证切换选中项时不会串到上一项。
  L.push('echo @transfer')
  for (const [index, name] of names.entries()) {
    const isDir = !!items.get(name)?.is_dir
    const src = shq(`${srcBase}/${name}`)
    const key = [s3.bucket, s3.rootFolder, dstRel, name].filter(Boolean).join('/')
    const dst = shq(`${RCLONE_REMOTE}:${key}`)
    const sub = isDir ? verb : mode === 'move' ? 'moveto' : 'copyto'
    L.push(`echo @item ${index}`)
    L.push(
      `"$BIN" ${sub} --config "$HOME/.config/rclone/wdm.conf" --s3-no-check-bucket --s3-disable-checksum${uploadConcurrency} --stats 1s --use-json-log -v ${src} ${dst} 2>&1`,
    )
    L.push(`echo @item-done ${index}`)
  }
  L.push('echo @done')
  return L.join('\n')
}

const rcloneByteCount = (value) => Number.isFinite(value) && value >= 0 ? value : null

function rcloneProgressSink(job, names, items) {
  const sizes = names.map((name) => {
    const item = items.get(name)
    return item && !item.is_dir ? rcloneByteCount(item.size) : null
  })
  let buf = ''
  let current = -1
  let completedBytes = 0
  const active = () => ({ currentItem: names[current] ?? null, files: [], speedBps: null })
  return (chunk) => {
    buf += chunk
    const lines = buf.split(/\r?\n/)
    buf = lines.pop() || ''
    for (const line of lines) {
      if (line === '@install') job.message = '源服务器安装 rclone（下载中）…'
      else if (line === '@config') job.message = '写入 rclone 配置…'
      else if (line === '@scan') job.message = '统计源文件大小…'
      else if (line === '@transfer') {
        job.message = '开始传输…'
        job.totalBytes = sizes.every((size) => size !== null) ? sizes.reduce((sum, size) => sum + size, 0) : null
      } else if (line === '@done') job.message = '传输完成，刷新缓存…'
      else if (line.startsWith('@size ')) {
        const match = line.match(/^@size (\d+) (.+)$/)
        if (!match || Number(match[1]) >= sizes.length) continue
        try { sizes[Number(match[1])] = rcloneByteCount(JSON.parse(match[2]).bytes) } catch { /* 总大小保持未知 */ }
      } else if (line === `@item ${job.done}` && job.done < names.length) {
        current = job.done
        Object.assign(job, active(), { message: '正在传输…' })
      } else if (current >= 0 && line === `@item-done ${current}`) {
        completedBytes += sizes[current] ?? Math.max(0, job.processedBytes - completedBytes)
        job.done = current + 1
        job.progress = job.done
        current = -1
        Object.assign(job, active(), { processedBytes: completedBytes })
      } else if (current >= 0 && line.startsWith('{')) {
        let stats
        try { stats = JSON.parse(line).stats } catch { continue }
        if (!stats) continue
        const bytes = rcloneByteCount(stats.bytes) ?? 0
        job.processedBytes = completedBytes + Math.min(bytes, sizes[current] ?? bytes)
        job.files = (Array.isArray(stats.transferring) ? stats.transferring : [])
          .filter((file) => typeof file?.name === 'string')
          .map((file) => ({
            name: file.name,
            bytes: rcloneByteCount(file.bytes) ?? 0,
            totalBytes: rcloneByteCount(file.size),
            speedBps: rcloneByteCount(file.speedAvg),
          }))
        // speedAvg 是每个文件的当前平滑速率；stats.speed 是从任务启动算起的平均速率。
        job.speedBps = job.files.length && job.files.every((file) => file.speedBps !== null)
          ? job.files.reduce((sum, file) => sum + file.speedBps, 0)
          : null
      }
    }
  }
}

// 单引号 shell 转义
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

async function readRcloneMetadata(pathname, body) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await olFetch(pathname, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { ...authHeaders(), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        freshConnection: true,
        signal: AbortSignal.timeout(12000),
      })
      const json = await parseJson(res)
      if (res.status >= 200 && res.status < 300 && json.code === 200) return json.data
      const error = new Error(json.message || `OpenList HTTP ${res.status}`)
      error.status = [408, 429, 502, 503, 504].includes(res.status) ? res.status : json.code
      throw error
    } catch (e) {
      const retryable = ['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ABORT_ERR', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']
        .includes(e.code || e.cause?.code) || ['TimeoutError', 'AbortError'].includes(e.name) ||
        [408, 429, 502, 503, 504].includes(e.status)
      if (!retryable || attempt >= 2) throw e
      await sleepMs(500 * (attempt + 1))
    }
  }
}

async function runRcloneTransfer(job, { mode, srcDir, names, dstMount, dstDir }) {
  job.message = '读取 OpenList 挂载配置…'
  const storages = (await readRcloneMetadata('/api/admin/storage/list'))?.content || []
  const cred = await sftpCredsForPath(srcDir, storages)
  const s3 = await s3CredsForMount(dstMount, storages)

  // 源目录清单：判定每个名字是文件还是目录
  job.message = '读取 OpenList 源目录…'
  const data = await readRcloneMetadata('/api/fs/list', { path: srcDir, page: 1, per_page: 0, refresh: false })
  const items = new Map((data?.content || []).map((i) => [i.name, i]))

  const dstRel = String(dstDir).slice(normMount(s3.mount).replace(/\/+$/, '').length).replace(/^\/+/, '')
  const script = buildRcloneScript({ cred, s3, mode, names, items, dstRel })

  // 一次 SSH 连接、一次 exec 跑完整条链路（feral 每连接只允许一次 exec）
  job.message = '连接源服务器 SSH…'
  const session = await sshSession(cred)
  try {
    job.message = '启动远端 rclone…'
    const sink = rcloneProgressSink(job, names, items)
    const code = await session.exec(script, { onStdout: sink, timeoutMs: 0 })
    if (code == null) throw new Error('SSH 通道断开，未收到传输结果；请先检查目标目录')
    if (code !== 0) throw new Error(`源服务器 rclone 传输失败（退出码 ${code}）`)
  } finally {
    session.end()
  }

  // 直传绕过 OpenList 写入流，需刷新目录缓存
  job.message = '刷新目录缓存…'
  try {
    await olJson('/api/fs/list', { path: dstDir, page: 1, per_page: 0, refresh: true })
    if (mode === 'move') await olJson('/api/fs/list', { path: srcDir, page: 1, per_page: 0, refresh: true })
  } catch {
    /* ignore */
  }
  job.state = 'done'
  job.progress = job.done = names.length
  job.message = `完成：${names.length} 项`
}

app.post('/api/rclone/setup', async (req, res) => {
  const { src_dir: srcDir, dst_mount: dstMount } = req.body || {}
  if (!srcDir || !dstMount) return fail(res, new Error('参数不完整'), 400)
  let session
  try {
    const cred = await sftpCredsForPath(srcDir)
    const s3 = await s3CredsForMount(dstMount)
    // names 为空：脚本只做「确保 rclone + 写配置」，不做传输
    const script = buildRcloneScript({ cred, s3, mode: 'copy', names: [], items: new Map(), dstRel: '' })
    session = await sshSession(cred)
    const code = await session.exec(script, { timeoutMs: 600000 })
    if (code !== 0) throw new Error(`初始化失败（退出码 ${code}）`)
    res.json({ code: 200, message: 'success', data: { remote: RCLONE_REMOTE } })
  } catch (e) {
    fail(res, e)
  } finally {
    session?.end()
  }
})

app.post('/api/rclone/transfer', async (req, res) => {
  const { mode, src_dir: srcDir, dst_dir: dstDir, dst_mount: dstMount, names } = req.body || {}
  if (mode !== 'copy' && mode !== 'move') return fail(res, new Error('mode 必须是 copy 或 move'), 400)
  if (!srcDir || !dstDir || !dstMount || !Array.isArray(names) || !names.length) {
    return fail(res, new Error('参数不完整'), 400)
  }
  try {
    const hkDestination = [dstDir, dstMount].some((target) => classifyHkDestination(target))
    if (hkDestination && process.env.WDM_HK_TRANSFER_DISABLED === '1') {
      return fail(res, new Error('香港直传已停用'), 409)
    }
    if ([dstDir, dstMount].some(isDmitTransferDestination)) {
      return fail(res, new Error('DMIT 目标请使用普通复制，不会经 Vultr 中转'), 409)
    }
    if (hkDestination) {
      return fail(res, new Error('香港目标仅支持普通复制或移动，请使用香港直拉任务'), 400)
    }
  } catch (e) {
    return fail(res, e, 400)
  }
  const jobId = crypto.randomUUID()
  const job = {
    state: 'running', mode, progress: 0, done: 0, total: names.length, message: '准备中…', error: '',
    processedBytes: 0, totalBytes: null, currentItem: null, files: [], speedBps: null,
  }
  rcloneJobs.set(jobId, job)
  runRcloneTransfer(job, { mode, srcDir, names, dstMount, dstDir: dstDir || '/' }).catch((e) => {
    job.state = 'error'
    job.speedBps = null
    job.error = `${job.message.replace(/…$/, '')}：${String(e?.message || e)}`
    job.message = job.error
  })
  res.json({ code: 200, message: 'success', data: { jobId } })
})

app.get('/api/rclone/job/:id', (req, res) => {
  const job = rcloneJobs.get(req.params.id)
  if (!job) return fail(res, new Error('任务不存在或已过期'), 404)
  res.json({ code: 200, message: 'success', data: job })
})

// ---- Feral → 123 云盘：递归 MD5、确认后批量秒传 -----------------------------
const feralBatchJobs = new Map()
const feralBatchRead = (url, init, message) =>
  pan123Read(url, { ...init, signal: AbortSignal.timeout(30_000) }, message)
const validBatchPath = (p) => typeof p === 'string' && p.length <= 4096 &&
  p.startsWith('/') && p.slice(1).split('/').every(validBatchName)

async function listFeralBatchDestination(token, parentId) {
  const items = []
  const seen = new Set()
  for (let page = 1; page <= 1000; page++) {
    const query = new URLSearchParams({
      parentFileId: String(parentId), limit: '100', page: String(page),
      orderBy: 'filename', orderDirection: 'asc',
    })
    const data = await feralBatchRead(`/api/v1/file/list?${query}`, {
      headers: { Platform: 'open_platform', Authorization: `Bearer ${token}` },
    }, '列出 123 目录失败')
    if (!Array.isArray(data?.fileList)) throw new Error('123 未返回完整的目录列表')
    for (const item of data.fileList) {
      const id = item.fileID ?? item.fileId
      if (id == null || seen.has(id)) throw new Error('123 目录分页结果不完整，请重试')
      seen.add(id)
      items.push(item)
    }
    if (data.fileList.length < 100) return items
  }
  throw new Error('目标目录项目过多，无法确认是否存在同名目录')
}

function feralBatchJob(id) {
  for (const [key, job] of feralBatchJobs) {
    if (job.expiresAt && job.expiresAt <= Date.now()) feralBatchJobs.delete(key)
  }
  return feralBatchJobs.get(id)
}

async function runFeralBatchPhase(job, state, run) {
  job.expiresAt = null
  try {
    await run()
    job.state = state
  } catch (error) {
    job.state = 'error'
    job.error = error.message
  } finally {
    job.current = null
    job.expiresAt = Date.now() + 2 * 60 * 60 * 1000
    if (job.state !== 'ready') delete job.entries
  }
}

app.post('/api/feral-pan123/batch', (req, res) => {
  const { srcDir, dstDir, dstMount, names } = req.body || {}
  if (![srcDir, dstDir, dstMount].every(validBatchPath) ||
      !(srcDir === '/feral' || srcDir.startsWith('/feral/')) ||
      !(dstDir === dstMount || dstDir.startsWith(dstMount + '/')) ||
      !Array.isArray(names) || !names.length || names.length > 100 ||
      !names.every((name) => validBatchName(name) && Buffer.byteLength(name) <= 255) ||
      new Set(names).size !== names.length) {
    return fail(res, new Error('请选择 Feral 下的 1–100 个文件夹，以及对侧 123 云盘目录'), 400)
  }
  feralBatchJob()
  if ([...feralBatchJobs.values()].some((job) => job.state === 'hashing')) {
    return fail(res, new Error('已有 Feral 批量 MD5 任务正在运行'), 409)
  }
  if (feralBatchJobs.size >= 12) {
    const oldest = [...feralBatchJobs].find(([, job]) => job.state === 'done' || job.state === 'error')
      || [...feralBatchJobs].find(([, job]) => job.state === 'ready')
    if (oldest) feralBatchJobs.delete(oldest[0])
  }
  const jobId = crypto.randomUUID()
  const job = {
    state: 'hashing', dstDir, dstMount, names, current: null, error: null, warning: null,
    scanned: 0, hashed: 0, processed: 0, uploaded: 0, missed: 0, createdDirs: 0, issues: [],
  }
  feralBatchJobs.set(jobId, job)
  void runFeralBatchPhase(job, 'ready', async () => {
    const storages = (await readRcloneMetadata('/api/admin/storage/list'))?.content || []
    if (!storages.some((s) => s.mount_path === dstMount && s.driver === '123 Open')) {
      throw new Error('对侧挂载不是 123 开放平台')
    }
    const cred = await sftpCredsForPath(srcDir, storages)
    const root = await sftpCredsForPath('/feral', storages)
    if (cred.mount !== '/feral') throw new Error('源目录不在 Feral SFTP 挂载下')
    const session = await sshSession(cred)
    try {
      job.entries = await scanFeralBatch(job, {
        session, mountRoot: root.remotePath, remoteDir: cred.remotePath, names,
      })
    } finally {
      session.end()
    }
  })
  res.json({ code: 200, message: 'success', data: { jobId } })
})

app.get('/api/feral-pan123/batch/:id', (req, res) => {
  const job = feralBatchJob(req.params.id)
  if (!job) return fail(res, new Error('任务不存在或已过期'), 404)
  const { entries, expiresAt, dstMount, ...status } = job
  res.json({ code: 200, message: 'success', data: status })
})

app.post('/api/feral-pan123/batch/:id/upload', (req, res) => {
  const job = feralBatchJob(req.params.id)
  if (!job) return fail(res, new Error('任务不存在或已过期'), 404)
  if (job.state !== 'ready') return fail(res, new Error('仅可上传已完成计算且尚未上传的任务'), 409)
  if ([...feralBatchJobs.values()].some((item) => item.state === 'uploading')) {
    return fail(res, new Error('已有 Feral 批量秒传任务正在运行'), 409)
  }
  job.state = 'uploading'
  void runFeralBatchPhase(job, 'done', async () => {
    const storages = (await readRcloneMetadata('/api/admin/storage/list'))?.content || []
    const { token, parentId } = await prepareReuseContext({
      dstMount: job.dstMount, dstDir: job.dstDir, storages,
      listDir: listFeralBatchDestination, read: feralBatchRead,
    })
    await uploadFeralBatch(job, {
      entries: job.entries, names: job.names, parentId,
      listDir: (pid) => listFeralBatchDestination(token, pid),
      mkdir: async (pid, name) => {
        const data = await feralBatchRead('/upload/v1/file/mkdir', {
          method: 'POST',
          headers: { ...PAN123_HEADERS(), Authorization: `Bearer ${token}` },
          body: JSON.stringify({ parentID: pid, name }),
        }, '创建 123 目录失败')
        const id = data?.dirID ?? data?.dirId ?? data?.fileID ?? data?.fileId
        if (!id) throw new Error('创建目录后未取得 ID，未写入此目录')
        return id
      },
      reuse: (pid, file) => reuseWithContext({ token, parentId: pid, signal: AbortSignal.timeout(30_000) }, file),
      refresh: () => readRcloneMetadata('/api/fs/list', { path: job.dstDir, page: 1, per_page: 0, refresh: true }),
    })
  })
  res.json({ code: 200, message: 'success' })
})

// ---- SFTP 挂载：后台定期扫描视频文件并计算 MD5（写入旁支 .md5 缓存） ------------
// 扫描范围：每个 SFTP 挂载的 root_folder_path 下，直接子目录里的 .mkv/.mp4（maxdepth 2）。
// 缓存：源文件旁支 `xxx.mkv.md5`，仅当 .md5 不存在或旧于源文件时才重算。
// 并发：单线程串行（避免拖慢 feral 的下载/做种）。

const scanState = {
  running: false,
  lastStart: null,
  lastFinish: null,
  total: 0,
  done: 0,
  skipped: 0,
  current: null,
  errors: [],
  recent: [], // 最近完成的 { name, md5, size }
}

// 列出某 SFTP 挂载下需要计算 MD5 的视频文件（已有有效 .md5 缓存的跳过）
function sshListTodoVideos({ host, port, username, password, privateKey, passphrase, root }) {
  return new Promise((resolve, reject) => {
    const conn = new SshClient()
    const quotedRoot = `'${String(root).replace(/'/g, `'\\''`)}'`
    // find: maxdepth 2 = 根目录下的电影文件夹里的视频文件
    // 仅保留：.md5 不存在 或 .md5 旧于源文件
    const cmd = `find ${quotedRoot} -maxdepth 2 -type f \\( -iname '*.mkv' -o -iname '*.mp4' \\) -print | while IFS= read -r f; do m="$f.md5"; if [ ! -f "$m" ] || [ "$f" -nt "$m" ]; then printf '%s\\n' "$f"; fi; done`
    let out = ''
    let err = ''
    let settled = false
    const finish = (fn, arg) => {
      if (settled) return
      settled = true
      try {
        conn.end()
      } catch {
        /* ignore */
      }
      fn(arg)
    }
    conn.on('ready', () => {
      conn.exec(cmd, (e, stream) => {
        if (e) return finish(reject, e)
        stream.on('data', (d) => {
          out += d.toString()
        })
        stream.stderr.on('data', (d) => {
          err += d.toString()
        })
        stream.on('close', (code) => {
          if (code !== 0 && code !== null) return finish(reject, new Error(err.trim() || `find 退出码 ${code}`))
          const list = out.split('\n').map((s) => s.trim()).filter(Boolean)
          finish(resolve, list)
        })
      })
    })
    conn.on('error', (e) => finish(reject, e))
    conn.connect({
      host,
      port,
      username,
      password: password || undefined,
      privateKey: privateKey || undefined,
      passphrase: passphrase || undefined,
      readyTimeout: 20000,
    })
  })
}

// 在同一个 SSH 连接上串行计算多个文件的 MD5 并写入旁支 .md5
function sshHashMany({ host, port, username, password, privateKey, passphrase }, files, onProgress) {
  return new Promise((resolve, reject) => {
    const conn = new SshClient()
    let settled = false
    const finish = (fn, arg) => {
      if (settled) return
      settled = true
      try {
        conn.end()
      } catch {
        /* ignore */
      }
      fn(arg)
    }

    const runNext = (i) => {
      if (i >= files.length) return finish(resolve)
      const f = files[i]
      const quoted = `'${String(f).replace(/'/g, `'\\''`)}'`
      const quotedMd5 = `'${String(f + '.md5').replace(/'/g, `'\\''`)}'`
      onProgress?.({ type: 'start', index: i, total: files.length, file: f })
      conn.exec(`md5sum -- ${quoted} | awk '{print $1}' | tee ${quotedMd5}`, (e, stream) => {
        if (e) {
          onProgress?.({ type: 'error', index: i, file: f, error: e.message })
          return runNext(i + 1)
        }
        let out = ''
        let err = ''
        stream.on('data', (d) => {
          out += d.toString()
        })
        stream.stderr.on('data', (d) => {
          err += d.toString()
        })
        stream.on('close', (code) => {
          const md5 = (out.match(/[0-9a-f]{32}/i) || [])[0]
          if (code !== 0 || !md5) {
            onProgress?.({ type: 'error', index: i, file: f, error: err.trim() || `md5sum 退出码 ${code}` })
          } else {
            onProgress?.({ type: 'done', index: i, file: f, md5: md5.toLowerCase() })
          }
          runNext(i + 1)
        })
      })
    }

    conn.on('ready', () => runNext(0))
    conn.on('error', (e) => finish(reject, e))
    conn.connect({
      host,
      port,
      username,
      password: password || undefined,
      privateKey: privateKey || undefined,
      passphrase: passphrase || undefined,
      readyTimeout: 20000,
    })
  })
}

async function runMd5Scan() {
  if (scanState.running) return
  scanState.running = true
  scanState.lastStart = new Date().toISOString()
  scanState.total = 0
  scanState.done = 0
  scanState.skipped = 0
  scanState.current = null
  scanState.errors = []
  scanState.recent = []

  try {
    const { json } = await olGetJson('/api/admin/storage/list')
    const sftpMounts = (json.data?.content || []).filter(
      (s) => s.driver === 'SFTP' && s.status === 'work' && s.mount_path !== STRM_MOUNT,
    )
    for (const rec of sftpMounts) {
      let addition = {}
      try {
        addition = JSON.parse(rec.addition || '{}')
      } catch {
        continue
      }
      const { address, username, password, private_key, passphrase, root_folder_path } = addition
      if (!address || !username || (!password && !private_key) || !root_folder_path) continue
      const [host, portStr] = String(address).split(':')
      const port = Number(portStr) || 22
      const root = String(root_folder_path).replace(/\/+$/, '') || '/'
      const cred = { host, port, username, password, privateKey: private_key, passphrase }

      const todos = await sshListTodoVideos({ ...cred, root })
      scanState.total += todos.length
      if (todos.length === 0) continue

      await sshHashMany(cred, todos, (ev) => {
        if (ev.type === 'start') {
          scanState.current = ev.file
        } else if (ev.type === 'done') {
          scanState.done++
          scanState.current = null
          scanState.recent.unshift({ name: ev.file, md5: ev.md5 })
          if (scanState.recent.length > 20) scanState.recent.pop()
        } else if (ev.type === 'error') {
          scanState.done++
          scanState.current = null
          scanState.errors.push({ file: ev.file, error: ev.error })
        }
      })
    }
  } catch (e) {
    scanState.errors.push({ file: '(scan)', error: e.message })
  } finally {
    scanState.running = false
    scanState.lastFinish = new Date().toISOString()
  }
}

// 启动后 10 秒跑一次，之后每 30 分钟增量扫描
const SCAN_INTERVAL_MS = 30 * 60 * 1000
if (startBackground) {
  setTimeout(() => void runMd5Scan(), 10000)
  setInterval(() => void runMd5Scan(), SCAN_INTERVAL_MS)
}

// 查询扫描状态
app.get('/api/sftp/md5/scan', (_req, res) => {
  res.json({ code: 200, message: 'success', data: scanState })
})

// 手动触发扫描
app.post('/api/sftp/md5/scan', async (_req, res) => {
  if (scanState.running) {
    return res.json({ code: 200, message: '扫描已在进行中', data: scanState })
  }
  res.json({ code: 200, message: '已触发扫描', data: scanState })
  void runMd5Scan()
})

app.post('/api/pan168/search', async (req, res) => {
  const keyword = typeof req.body?.keyword === 'string' ? req.body.keyword.trim() : ''
  if (!keyword || keyword.length > 100) {
    return fail(res, new Error('关键词须为 1 至 100 个字符'), 400)
  }
  try {
    const sections = await searchPan168(keyword)
    res.json({ code: 200, message: 'success', data: sections })
  } catch (error) {
    fail(res, error)
  }
})

// ---- PanSou 资源追新 -------------------------------------------------------
// 参考 ai-emby 的「资源追新」：连接外部 PanSou 服务，做关键词搜索、订阅作品、定时搜索、资源索引。
// 无数据库，配置与数据持久化到 data/pansou.json。

const PANSOU_FILE = path.join(ROOT, 'data', 'pansou.json')

// 云端类型（对应 PanSou 的 cloud_types 取值）
const PANSOU_CLOUDS = {
  mobile: '移动云盘',
  115: '115',
  quark: '夸克',
  guangya: '光鸭',
  aliyun: '阿里云盘',
  baidu: '百度网盘',
  tianyi: '天翼云盘',
  uc: 'UC',
  123: '123 云盘',
  pikpak: 'PikPak',
  xunlei: '迅雷',
}
const PANSOU_SOURCES = { all: '全部', plugin: '搜索插件', tg: 'Telegram 频道' }
const PANSOU_STATUSES = ['new', 'seen', 'ignored']

const defaultPansouConfig = () => ({
  settings: { url: '', token: '', username: '', password: '', enabled: false },
  subscriptions: [],
  resources: [],
})

function loadPansouConfig() {
  const base = defaultPansouConfig()
  try {
    const parsed = JSON.parse(fs.readFileSync(PANSOU_FILE, 'utf8'))
    return {
      settings: { ...base.settings, ...(parsed.settings || {}) },
      subscriptions: Array.isArray(parsed.subscriptions) ? parsed.subscriptions : [],
      resources: Array.isArray(parsed.resources) ? parsed.resources : [],
    }
  } catch {
    return base
  }
}

function savePansouConfig(cfg) {
  fs.mkdirSync(path.dirname(PANSOU_FILE), { recursive: true })
  fs.writeFileSync(PANSOU_FILE, JSON.stringify(cfg, null, 2), 'utf8')
}

// 规范化 PanSou 地址：去尾部 /api/search、/api，仅允许 http/https，禁止含账号/查询/锚点
function normalizePansouUrl(input) {
  let url = String(input || '').trim()
  if (!url) return ''
  url = url.replace(/\/+$/, '')
  url = url.replace(/\/api\/search$/i, '')
  url = url.replace(/\/api$/i, '')
  url = url.replace(/\/+$/, '')
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`盘搜地址无效：${input}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('盘搜地址必须以 http:// 或 https:// 开头')
  if (parsed.username || parsed.password) throw new Error('盘搜地址不能包含账号或密码')
  if (parsed.search || parsed.hash) throw new Error('盘搜地址不能包含查询参数或锚点')
  return url
}

async function pansouFetch(base, method, endpoint, payload, token) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 90000)
  try {
    const res = await fetch(base + endpoint, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: payload === undefined || payload === null ? undefined : JSON.stringify(payload),
      signal: controller.signal,
    })
    if (res.status === 401 || res.status === 403) throw new Error('PanSou 认证失败，请检查令牌或账号密码')
    const text = await res.text()
    let json
    try {
      json = JSON.parse(text)
    } catch {
      throw new Error(`PanSou 返回内容不是合法 JSON（HTTP ${res.status}）`)
    }
    if (!res.ok) throw new Error(json.message || json.error || `PanSou 请求失败（HTTP ${res.status}）`)
    if (json.error) throw new Error(String(json.error))
    if (json.code !== undefined && json.code !== 0) throw new Error(json.message || 'PanSou 返回错误')
    return json
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('PanSou 请求超时（90 秒）')
    throw e
  } finally {
    clearTimeout(timer)
  }
}

async function pansouResolveToken(settings) {
  if (settings.username && settings.password) {
    const json = await pansouFetch(settings.url, 'POST', '/api/auth/login', { username: settings.username, password: settings.password }, '')
    const token = json.token || json.data?.token
    if (!token) throw new Error('PanSou 登录未返回令牌')
    return token
  }
  return String(settings.token || '').replace(/^Bearer\s+/i, '').trim()
}

async function pansouRequest(method, endpoint, payload) {
  const { settings } = loadPansouConfig()
  if (!settings.url) throw new Error('尚未配置 PanSou 服务地址，请先在「盘搜设置」中填写')
  const token = await pansouResolveToken(settings)
  return pansouFetch(settings.url, method, endpoint, payload, token)
}

async function pansouSearch({ query, source, cloudTypes, include, exclude }) {
  const payload = {
    kw: query,
    res: 'merge',
    src: source || 'all',
    cloud_types: Array.isArray(cloudTypes) ? cloudTypes : [],
    filter: { include: include || [], exclude: exclude || [] },
    conc: 8,
    refresh: true,
  }
  let json = await pansouRequest('POST', '/api/search', payload)
  let data = json.data || {}
  // 无结果且非 tg 来源时，等待 8 秒后用 refresh:false 重试（给插件抓取时间）
  if (Number(data.total || 0) === 0 && (source || 'all') !== 'tg') {
    await new Promise((r) => setTimeout(r, 8000))
    json = await pansouRequest('POST', '/api/search', { ...payload, refresh: false })
    data = json.data || {}
  }
  const byType = data.merged_by_type || {}
  const seen = new Set()
  const resources = []
  for (const cloud of Object.keys(byType)) {
    for (const it of byType[cloud] || []) {
      const url = it.URL || it.url || ''
      if (!url || seen.has(url)) continue
      seen.add(url)
      resources.push({
        cloud,
        title: it.Note || it.note || '',
        url,
        password: it.Password || it.password || '',
        source: it.Source || it.source || '',
        published: it.Datetime || it.datetime || '',
      })
      if (resources.length >= 1000) break
    }
    if (resources.length >= 1000) break
  }
  return { total: resources.length, resources }
}

// 全局运行状态（手动/定时搜索共用一把锁）
const pansouState = { running: false, current: null, lastResult: null }

async function pansouRunSubscription(id) {
  const cfg = loadPansouConfig()
  const sub = cfg.subscriptions.find((s) => s.id === id)
  if (!sub) throw new Error('订阅不存在')
  const result = await pansouSearch({
    query: sub.query,
    source: sub.source,
    cloudTypes: sub.cloudTypes,
    include: sub.include,
    exclude: sub.exclude,
  })
  const now = Date.now()
  const byUrl = new Map()
  for (const r of cfg.resources) byUrl.set(r.url, r)
  let added = 0
  for (const r of result.resources) {
    const exist = byUrl.get(r.url)
    if (exist) {
      exist.title = r.title || exist.title
      exist.password = r.password || exist.password
      exist.published = r.published || exist.published
      exist.updated = now
    } else {
      const rec = {
        id: crypto.randomUUID(),
        subscriptionId: sub.id,
        subscriptionTitle: sub.title,
        cloud: r.cloud,
        title: r.title,
        url: r.url,
        password: r.password,
        source: r.source,
        published: r.published,
        status: 'new',
        firstSeen: now,
        updated: now,
      }
      cfg.resources.push(rec)
      byUrl.set(r.url, rec)
      added++
    }
  }
  if (cfg.resources.length > 5000) {
    cfg.resources.sort((a, b) => (b.updated || 0) - (a.updated || 0))
    cfg.resources = cfg.resources.slice(0, 5000)
  }
  const target = cfg.subscriptions.find((s) => s.id === id)
  if (target) {
    target.lastRun = new Date().toISOString()
    target.lastStatus = 'ok'
    target.lastCount = added
  }
  savePansouConfig(cfg)
  return { added, total: result.resources.length }
}

async function pansouRunLocked(id) {
  if (pansouState.running) throw new Error('已有订阅正在搜索中，请稍候')
  pansouState.running = true
  pansouState.current = id
  try {
    pansouState.lastResult = await pansouRunSubscription(id)
    return pansouState.lastResult
  } catch (e) {
    pansouState.lastResult = { error: e.message }
    throw e
  } finally {
    pansouState.running = false
    pansouState.current = null
  }
}

// ---- PanSou 路由 ----

let hotChartStore
const getHotChartStore = () => (hotChartStore ??= createHotChartStore({
  filename: process.env.WDM_HOT_DB_PATH || path.join(ROOT, 'data', `hot-charts-${NODE_ENV}.sqlite`),
  onError: (source, reason) => console.warn(`[hot-charts] ${source}: ${reason}`),
}))
const readHotCharts = (source) => {
  if (!hotChartStore) throw new Error('Hot chart SQLite is not initialized')
  return hotChartStore.get(source)
}

app.get('/api/pansou/hot', hotChartHandler({ get: readHotCharts, defaultSource: 'pan168' }))
app.get('/api/v1/hot-charts', hotChartHandler({
  get: readHotCharts,
  defaultSource: 'all',
  token: process.env.WDM_HOT_API_TOKEN ?? '',
}))

app.get('/api/pansou/settings', (_req, res) => {
  const { settings } = loadPansouConfig()
  res.json({
    code: 200,
    message: 'success',
    data: {
      settings,
      cloudTypes: PANSOU_CLOUDS,
      sources: PANSOU_SOURCES,
      state: { running: pansouState.running, current: pansouState.current },
    },
  })
})

app.put('/api/pansou/settings', (req, res) => {
  try {
    const cfg = loadPansouConfig()
    const old = cfg.settings
    const body = req.body || {}
    const url = typeof body.url === 'string' ? normalizePansouUrl(body.url) : old.url
    const username = typeof body.username === 'string' ? body.username.trim() : old.username
    let token = old.token
    let password = old.password
    if (body.clearCredentials) {
      token = ''
      password = ''
    }
    // 换了地址且未显式清凭据 → 清空旧凭据，避免串号
    if (url !== old.url) {
      token = ''
      password = ''
    }
    if (typeof body.token === 'string' && body.token.trim()) token = body.token.trim().replace(/^Bearer\s+/i, '')
    if (typeof body.password === 'string' && body.password) password = body.password
    // 账号变了但未提供新密码 → 清空旧密码
    if (username !== old.username && !(typeof body.password === 'string' && body.password)) password = ''
    cfg.settings = { url, token, username, password, enabled: !!body.enabled }
    savePansouConfig(cfg)
    res.json({ code: 200, message: 'success', data: cfg.settings })
  } catch (e) {
    fail(res, e, 400)
  }
})

app.post('/api/pansou/connect', async (_req, res) => {
  try {
    const json = await pansouRequest('GET', '/api/health', undefined)
    res.json({ code: 200, message: '连接成功', data: json })
  } catch (e) {
    fail(res, e, 502)
  }
})

app.post('/api/pansou/search', async (req, res) => {
  try {
    const body = req.body || {}
    const query = String(body.query || '').trim()
    if (!query) return fail(res, new Error('请输入搜索关键词'), 400)
    const result = await pansouSearch({
      query,
      source: body.source,
      cloudTypes: body.cloudTypes,
      include: body.include,
      exclude: body.exclude,
    })
    res.json({ code: 200, message: 'success', data: result })
  } catch (e) {
    fail(res, e, 502)
  }
})

app.get('/api/pansou/state', (_req, res) => {
  res.json({ code: 200, message: 'success', data: pansouState })
})

app.get('/api/pansou/subscriptions', (_req, res) => {
  const cfg = loadPansouConfig()
  res.json({ code: 200, message: 'success', data: cfg.subscriptions })
})

app.post('/api/pansou/subscriptions', (req, res) => {
  try {
    const cfg = loadPansouConfig()
    const body = req.body || {}
    const query = String(body.query || '').trim()
    if (!query) return fail(res, new Error('订阅关键词不能为空'), 400)
    const sub = {
      id: crypto.randomUUID(),
      title: String(body.title || query).trim(),
      query,
      source: body.source || 'all',
      cloudTypes: Array.isArray(body.cloudTypes) ? body.cloudTypes : [],
      include: Array.isArray(body.include) ? body.include : [],
      exclude: Array.isArray(body.exclude) ? body.exclude : [],
      enabled: body.enabled !== false,
      intervalMinutes: Number(body.intervalMinutes) > 0 ? Number(body.intervalMinutes) : 1440,
      lastRun: '',
      lastStatus: 'idle',
      lastCount: 0,
    }
    cfg.subscriptions.push(sub)
    savePansouConfig(cfg)
    res.json({ code: 200, message: 'success', data: sub })
  } catch (e) {
    fail(res, e, 400)
  }
})

app.put('/api/pansou/subscriptions/:id', (req, res) => {
  try {
    const cfg = loadPansouConfig()
    const sub = cfg.subscriptions.find((s) => s.id === req.params.id)
    if (!sub) return fail(res, new Error('订阅不存在'), 404)
    const body = req.body || {}
    if (typeof body.title === 'string' && body.title.trim()) sub.title = body.title.trim()
    if (typeof body.query === 'string' && body.query.trim()) sub.query = body.query.trim()
    if (typeof body.source === 'string') sub.source = body.source
    if (Array.isArray(body.cloudTypes)) sub.cloudTypes = body.cloudTypes
    if (Array.isArray(body.include)) sub.include = body.include
    if (Array.isArray(body.exclude)) sub.exclude = body.exclude
    if (typeof body.enabled === 'boolean') sub.enabled = body.enabled
    if (Number(body.intervalMinutes) > 0) sub.intervalMinutes = Number(body.intervalMinutes)
    savePansouConfig(cfg)
    res.json({ code: 200, message: 'success', data: sub })
  } catch (e) {
    fail(res, e, 400)
  }
})

app.delete('/api/pansou/subscriptions/:id', (req, res) => {
  const cfg = loadPansouConfig()
  const before = cfg.subscriptions.length
  cfg.subscriptions = cfg.subscriptions.filter((s) => s.id !== req.params.id)
  if (cfg.subscriptions.length === before) return fail(res, new Error('订阅不存在'), 404)
  savePansouConfig(cfg)
  res.json({ code: 200, message: 'success' })
})

app.post('/api/pansou/subscriptions/:id/run', (req, res) => {
  if (pansouState.running) return fail(res, new Error('已有订阅正在搜索中，请稍候'), 409)
  const cfg = loadPansouConfig()
  if (!cfg.subscriptions.some((s) => s.id === req.params.id)) return fail(res, new Error('订阅不存在'), 404)
  res.json({ code: 200, message: '已开始搜索', data: { running: true } })
  void pansouRunLocked(req.params.id).catch(() => {})
})

app.get('/api/pansou/resources', (req, res) => {
  const cfg = loadPansouConfig()
  const page = Math.max(1, Number(req.query.page) || 1)
  const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize) || 50))
  const { status, subscription, q } = req.query
  let list = cfg.resources.slice()
  if (status && status !== 'all') list = list.filter((r) => r.status === status)
  if (subscription) list = list.filter((r) => r.subscriptionId === subscription)
  if (q) {
    const kw = String(q).toLowerCase()
    list = list.filter((r) => String(r.title || '').toLowerCase().includes(kw) || String(r.url || '').toLowerCase().includes(kw))
  }
  list.sort((a, b) => (b.updated || 0) - (a.updated || 0))
  const total = list.length
  const start = (page - 1) * pageSize
  const content = list.slice(start, start + pageSize)
  res.json({ code: 200, message: 'success', data: { content, total, page, pageSize } })
})

app.put('/api/pansou/resources/:id', (req, res) => {
  try {
    const cfg = loadPansouConfig()
    const rec = cfg.resources.find((r) => r.id === req.params.id)
    if (!rec) return fail(res, new Error('资源不存在'), 404)
    const status = req.body?.status
    if (PANSOU_STATUSES.includes(status)) {
      rec.status = status
      rec.updated = Date.now()
    }
    savePansouConfig(cfg)
    res.json({ code: 200, message: 'success', data: rec })
  } catch (e) {
    fail(res, e, 400)
  }
})

app.delete('/api/pansou/resources/:id', (req, res) => {
  const cfg = loadPansouConfig()
  const before = cfg.resources.length
  cfg.resources = cfg.resources.filter((r) => r.id !== req.params.id)
  if (cfg.resources.length === before) return fail(res, new Error('资源不存在'), 404)
  savePansouConfig(cfg)
  res.json({ code: 200, message: 'success' })
})

// 定时搜索：每分钟检查一次到期订阅
async function pansouSchedulerTick() {
  if (pansouState.running) return
  const cfg = loadPansouConfig()
  if (!cfg.settings.enabled || !cfg.settings.url) return
  const now = Date.now()
  const due = cfg.subscriptions.filter((s) => {
    if (!s.enabled) return false
    const interval = Math.max(5, Number(s.intervalMinutes) || 1440) * 60 * 1000
    const last = s.lastRun ? Date.parse(s.lastRun) : 0
    return now - last >= interval
  })
  for (const sub of due) {
    try {
      await pansouRunLocked(sub.id)
    } catch {
      const c2 = loadPansouConfig()
      const s2 = c2.subscriptions.find((s) => s.id === sub.id)
      if (s2) {
        s2.lastRun = new Date().toISOString()
        s2.lastStatus = 'error'
        s2.lastCount = 0
      }
      savePansouConfig(c2)
    }
  }
}
if (startBackground) setInterval(() => void pansouSchedulerTick(), 60 * 1000)

// ---- Emby 控制面板 ---------------------------------------------------------
// 目标 Emby 与 Web 管理器同机（阿里云 VPS），后端走 127.0.0.1 直连，避免暴露公网端口。
// 系统层挂载（rclone/systemd）与容器状态通过 .env 中的 SSH 凭据执行只读查询与「重启服务」。

const EMBY_URL = (process.env.EMBY_URL || 'http://127.0.0.1:5177').replace(/\/+$/, '')
const EMBY_API_KEY = (process.env.EMBY_API_KEY || '').trim()

// 系统层操作（rclone/systemd/docker）所需 SSH 凭据（默认指向阿里云同机）
const EMBY_SSH_HOST = (process.env.EMBY_SSH_HOST || '').trim()
const EMBY_SSH_PORT = Number(process.env.EMBY_SSH_PORT || 22)
const EMBY_SSH_USER = (process.env.EMBY_SSH_USER || 'root').trim()
const EMBY_SSH_PASSWORD = process.env.EMBY_SSH_PASSWORD || ''

// 允许通过面板重启的服务（白名单，避免任意命令执行）
// 容器目标形如 docker:<name>，仅放行名字安全且含 emby 的容器（如 emby / ai-emby）
const EMBY_RESTART_ALLOW = new Set([
  'rclone-emby-cdn.service',
  'emby-tmdb-hosts.service',
])

function isAllowedEmbyRestart(target) {
  if (EMBY_RESTART_ALLOW.has(target)) return true
  const m = /^docker:([A-Za-z0-9][A-Za-z0-9_.-]*)$/.exec(target)
  return !!m && /emby/i.test(m[1])
}

const embyAuthHeaders = () => (EMBY_API_KEY ? { 'X-Emby-Token': EMBY_API_KEY } : {})

// Emby 请求入口：默认 fetch；带鉴权头（query 兜底，兼容只认 api_key 的接口）。
async function embyFetch(pathname, init = {}) {
  const headers = { ...(init.headers || {}), ...embyAuthHeaders() }
  return fetch(EMBY_URL + pathname, { ...init, headers })
}

async function embyJson(pathname, init = {}) {
  const res = await embyFetch(pathname, init)
  const json = await parseJson(res)
  return { status: res.status, json }
}

function embyFail(res, e, code = 502) {
  res.status(code).json({ code, message: `Emby: ${String(e?.message || e)}` })
}

// Emby 返回的媒体库对象 → 前端友好的结构
function normalizeEmbyLibrary(f) {
  return {
    name: f.Name || '',
    itemId: f.ItemId || '',
    collectionType: f.CollectionType || '',
    paths: Array.isArray(f.Locations) ? f.Locations : [],
  }
}

// 兼容 /Library/VirtualFolders 的两种返回形态：
// 旧版为裸数组 [ ... ]，新版为分页对象 { Items: [ ... ], TotalRecordCount }。
function embyLibList(json) {
  if (Array.isArray(json)) return json
  if (json && Array.isArray(json.Items)) return json.Items
  return []
}

app.get('/api/emby/config', (_req, res) => {
  res.json({ url: EMBY_URL, hasKey: !!EMBY_API_KEY, hasSsh: !!(EMBY_SSH_HOST && EMBY_SSH_PASSWORD) })
})

// 服务器信息（合并公开信息与鉴权后的详细信息）
app.get('/api/emby/info', async (_req, res) => {
  try {
    const pub = await embyJson('/System/Info/Public')
    let detail = null
    if (EMBY_API_KEY) {
      const d = await embyJson('/System/Info')
      if (d.status >= 200 && d.status < 300) detail = d.json
    }
    res.json({ code: 200, message: 'success', data: { public: pub.json, detail } })
  } catch (e) {
    embyFail(res, e)
  }
})

// 列出全部媒体库
app.get('/api/emby/libraries', async (_req, res) => {
  try {
    const { status, json } = await embyJson('/Library/VirtualFolders')
    if (status < 200 || status >= 300) {
      return res.status(status).json({ code: status, message: `Emby: ${json?.message || status}` })
    }
    res.json({ code: 200, message: 'success', data: embyLibList(json).map(normalizeEmbyLibrary) })
  } catch (e) {
    embyFail(res, e)
  }
})

// 内容类型 → Emby 媒体条目类型映射（用于生成新建库的默认 TypeOptions）
const EMBY_LIBRARY_ITEM_TYPES = {
  movies: ['Movie'],
  tvshows: ['Series', 'Season', 'Episode'],
  mixed: ['Movie', 'Series', 'Season', 'Episode'],
}

// 新建库默认的元数据语言 / 国家（与现有「COS Emby」库保持一致）
const EMBY_DEFAULT_METADATA_LANGUAGE = 'zh-CN'
const EMBY_DEFAULT_METADATA_COUNTRY = 'CN'

// 取 Emby 官方默认库选项，生成指定条目类型的 TypeOptions（补齐元数据/图片抓取器）
async function embyDefaultTypeOptions(itemTypes) {
  const { status, json } = await embyJson('/Libraries/AvailableOptions')
  if (status < 200 || status >= 300 || !Array.isArray(json?.TypeOptions)) return []
  const byType = new Map(json.TypeOptions.map((t) => [t.Type, t]))
  const names = (arr) => (Array.isArray(arr) ? arr.map((f) => f.Name) : [])
  return itemTypes
    .map((type) => byType.get(type))
    .filter(Boolean)
    .map((t) => ({
      Type: t.Type,
      MetadataFetchers: names(t.MetadataFetchers),
      MetadataFetcherOrder: names(t.MetadataFetchers),
      ImageFetchers: names(t.ImageFetchers),
      ImageFetcherOrder: names(t.ImageFetchers),
      ImageOptions: [],
    }))
}

// 新建媒体库
app.post('/api/emby/libraries', async (req, res) => {
  try {
    const { name, collectionType = 'movies', paths = [] } = req.body || {}
    if (!name) return res.status(400).json({ code: 400, message: '缺少媒体库名称' })
    const list = (Array.isArray(paths) ? paths : []).filter(Boolean)
    const qs = buildQuery({ name, collectionType, refreshLibrary: 'false' })
    // 补齐默认库选项：语言/国家 + 按内容类型生成的抓取器（缺这些会建出「空配置」库，扫不出剧集）
    const itemTypes = EMBY_LIBRARY_ITEM_TYPES[collectionType] || []
    let typeOptions = []
    if (itemTypes.length) {
      try {
        typeOptions = await embyDefaultTypeOptions(itemTypes)
      } catch {
        typeOptions = []
      }
    }
    const body = {
      LibraryOptions: {
        PathInfos: list.map((p) => ({ Path: p })),
        PreferredMetadataLanguage: EMBY_DEFAULT_METADATA_LANGUAGE,
        MetadataCountryCode: EMBY_DEFAULT_METADATA_COUNTRY,
        ContentType: collectionType,
        TypeOptions: typeOptions,
      },
    }
    const { status, json } = await embyJson('/Library/VirtualFolders' + qs, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (status < 200 || status >= 300) {
      return res.status(status).json({ code: status, message: `Emby: ${json?.message || json?.Message || status}` })
    }
    res.json({ code: 200, message: '已创建媒体库' })
  } catch (e) {
    embyFail(res, e)
  }
})

// 删除媒体库
app.delete('/api/emby/libraries', async (req, res) => {
  try {
    const name = String(req.query.name || '')
    if (!name) return res.status(400).json({ code: 400, message: '缺少媒体库名称' })
    // Emby 的 DELETE /Library/VirtualFolders 只认 Id（传 name 会 500 "Object reference not set"），
    // 故先按名称查出 ItemId，再按 Id 删除。
    const lr = await embyJson('/Library/VirtualFolders')
    if (lr.status < 200 || lr.status >= 300) {
      return res.status(lr.status || 502).json({ code: lr.status || 502, message: 'Emby: 无法读取媒体库列表' })
    }
    const lib = embyLibList(lr.json).find((x) => x.Name === name)
    if (!lib) return res.status(404).json({ code: 404, message: `未找到媒体库「${name}」` })
    const qs = buildQuery({ Id: lib.ItemId, refreshLibrary: 'true' })
    const { status, json } = await embyJson('/Library/VirtualFolders' + qs, { method: 'DELETE' })
    if (status < 200 || status >= 300) {
      return res.status(status).json({ code: status, message: `Emby: ${json?.message || json?.Message || status}` })
    }
    res.json({ code: 200, message: '已删除媒体库' })
  } catch (e) {
    embyFail(res, e)
  }
})

// 向媒体库新增目录
app.post('/api/emby/libraries/paths', async (req, res) => {
  try {
    const { name, path: p } = req.body || {}
    if (!name || !p) return res.status(400).json({ code: 400, message: '缺少媒体库名称或目录路径' })
    const qs = buildQuery({ refreshLibrary: 'false' })
    const body = { Name: name, PathInfo: { Path: p } }
    const { status, json } = await embyJson('/Library/VirtualFolders/Paths' + qs, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (status < 200 || status >= 300) {
      return res.status(status).json({ code: status, message: `Emby: ${json?.message || json?.Message || status}` })
    }
    res.json({ code: 200, message: '已添加目录' })
  } catch (e) {
    embyFail(res, e)
  }
})

// 从媒体库移除目录
app.delete('/api/emby/libraries/paths', async (req, res) => {
  try {
    const name = String(req.query.name || '')
    const p = String(req.query.path || '')
    if (!name || !p) return res.status(400).json({ code: 400, message: '缺少媒体库名称或目录路径' })
    const qs = buildQuery({ name, path: p, refreshLibrary: 'false' })
    const { status, json } = await embyJson('/Library/VirtualFolders/Paths' + qs, { method: 'DELETE' })
    if (status < 200 || status >= 300) {
      return res.status(status).json({ code: status, message: `Emby: ${json?.message || json?.Message || status}` })
    }
    res.json({ code: 200, message: '已移除目录' })
  } catch (e) {
    embyFail(res, e)
  }
})

// 刷新媒体库：不传 itemId 刷新全部，传则刷新指定库
app.post('/api/emby/refresh', async (req, res) => {
  try {
    const itemId = String(req.body?.itemId || '')
    const recursive = req.body?.recursive !== false
    const pathname = itemId
      ? `/Items/${encodeURIComponent(itemId)}/Refresh` + buildQuery({ Recursive: recursive ? 'true' : 'false' })
      : '/Library/Refresh'
    const { status, json } = await embyJson(pathname, { method: 'POST' })
    if (status < 200 || status >= 300) {
      return res.status(status).json({ code: status, message: `Emby: ${json?.message || json?.Message || status}` })
    }
    res.json({ code: 200, message: itemId ? '已触发该媒体库刷新' : '已触发全部媒体库刷新' })
  } catch (e) {
    embyFail(res, e)
  }
})

// 只读诊断：列出媒体库条目并标注缺失字段，用于排查客户端渲染报错（如 reading 'includes'）
// 纯查询，不修改任何数据。参数：parentId（库 ItemId，可空=全部）、recursive、limit。
app.get('/api/emby/items', async (req, res) => {
  try {
    const parentId = String(req.query.parentId || '')
    const recursive = req.query.recursive !== 'false'
    const limit = Math.min(Math.max(Number(req.query.limit) || 200, 1), 1000)
    const fields = 'Path,LocationType,MediaSources,Container,Type,MediaType,IsFolder'
    const qs = buildQuery({
      ParentId: parentId || undefined,
      Recursive: recursive ? 'true' : 'false',
      Limit: String(limit),
      Fields: fields,
      api_key: EMBY_API_KEY || undefined,
    })
    const { status, json } = await embyJson('/Items' + qs)
    if (status < 200 || status >= 300) {
      return res.status(status).json({ code: status, message: `Emby: ${json?.message || json?.Message || status}` })
    }
    const raw = Array.isArray(json?.Items) ? json.Items : []
    const EXPECT = ['Type', 'LocationType', 'Path', 'Container']
    const items = raw.map((it) => ({
      id: it.Id || '',
      name: it.Name || '',
      type: it.Type || '',
      isFolder: !!it.IsFolder,
      locationType: it.LocationType || '',
      path: it.Path || '',
      container: it.Container || '',
      mediaSources: Array.isArray(it.MediaSources) ? it.MediaSources.length : 0,
      missing: EXPECT.filter((k) => it[k] === undefined || it[k] === null || it[k] === ''),
    }))
    res.json({
      code: 200,
      message: 'success',
      data: { total: json?.TotalRecordCount ?? items.length, count: items.length, items },
    })
  } catch (e) {
    embyFail(res, e)
  }
})

// ---- Emby 系统层：挂载与服务状态（SSH 只读） ------------------------------

function embySshCred() {
  if (!EMBY_SSH_HOST || !EMBY_SSH_PASSWORD) {
    throw new Error('未配置 Emby SSH 凭据（EMBY_SSH_HOST / EMBY_SSH_PASSWORD）')
  }
  return { host: EMBY_SSH_HOST, port: EMBY_SSH_PORT, username: EMBY_SSH_USER, password: EMBY_SSH_PASSWORD }
}

async function probePan123OnEmby(url) {
  const cred = embySshCred()
  const portText = (process.env.PAN123_PROBE_SSH_LOOPBACK_PORT || '').trim()
  const port = Number(portText)
  if (portText && (!/^\d+$/.test(portText) || port < 1 || port > 65535)) return null
  const fingerprint = (process.env.PAN123_PROBE_SSH_FINGERPRINT || '').trim()
  if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) return null
  const session = await sshSessionOnce({
    ...cred,
    ...(portText ? { host: '127.0.0.1', port } : {}),
    readyTimeout: 14000,
    algorithms: { serverHostKey: ['ssh-ed25519'] },
    hostVerifier: (key) => `SHA256:${crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}` === fingerprint,
  })
  try {
    return await probeVideoDurationOnEmby(url, session.exec)
  } finally {
    session.end()
  }
}

async function embySshRun(script, { timeoutMs = 30000 } = {}) {
  const session = await sshSession(embySshCred())
  let out = ''
  let err = ''
  try {
    const code = await session.exec(script, {
      onStdout: (d) => (out += d),
      onStderr: (d) => (err += d),
      timeoutMs,
    })
    return { code, out, err }
  } finally {
    session.end()
  }
}

// 采集服务/容器/挂载状态：远端输出 TSV，Node 侧解析为结构化 JSON
const EMBY_STATUS_SCRIPT = [
  'set +e',
  'for s in rclone-emby-cdn.service emby-tmdb-hosts.service; do',
  '  act=$(systemctl show -p ActiveState --value "$s" 2>/dev/null)',
  '  sub=$(systemctl show -p SubState --value "$s" 2>/dev/null)',
  '  since=$(systemctl show -p ExecMainStartTimestamp --value "$s" 2>/dev/null)',
  '  printf "SVC\\t%s\\t%s\\t%s\\t%s\\n" "$s" "$act" "$sub" "$since"',
  'done',
  'docker ps -a --format "{{.Names}}" 2>/dev/null | grep -i emby | while IFS= read -r n; do',
  '  cs=$(docker inspect -f "{{.State.Status}}|{{.State.StartedAt}}" "$n" 2>/dev/null)',
  '  printf "DOCKER\\t%s\\t%s\\n" "$n" "$cs"',
  'done',
  'for m in /srv/emby-cos /srv/emby-cdn; do',
  '  src=$(findmnt -no SOURCE --mountpoint "$m" 2>/dev/null)',
  '  printf "MOUNT\\t%s\\t%s\\n" "$m" "$src"',
  'done',
].join('\n')

function parseEmbyStatus(out) {
  const services = []
  const containers = []
  const mounts = []
  for (const line of String(out || '').split('\n')) {
    if (!line.trim()) continue
    const cols = line.split('\t')
    if (cols[0] === 'SVC') {
      services.push({ name: cols[1] || '', active: cols[2] || '', sub: cols[3] || '', since: cols[4] || '' })
    } else if (cols[0] === 'DOCKER' && cols[1]) {
      const [status = '', startedAt = ''] = String(cols[2] || '').split('|')
      containers.push({ name: cols[1], status, startedAt })
    } else if (cols[0] === 'MOUNT') {
      const source = cols[2] || ''
      mounts.push({ target: cols[1] || '', source, mounted: !!source })
    }
  }
  // 主容器：优先取运行中的（多个运行则优先名字含 ai-emby 的），否则取第一个
  const container =
    containers.find((c) => c.status === 'running' && /ai.?emby/i.test(c.name)) ||
    containers.find((c) => c.status === 'running') ||
    containers[0] ||
    null
  return { services, containers, container, mounts }
}

app.get('/api/emby/system/status', async (_req, res) => {
  try {
    const { out, err, code } = await embySshRun(EMBY_STATUS_SCRIPT)
    res.json({ code: 200, message: 'success', data: { ...parseEmbyStatus(out), sshExit: code, stderr: err.trim() } })
  } catch (e) {
    fail(res, e)
  }
})

// 重启白名单内的服务 / 容器
app.post('/api/emby/system/restart', async (req, res) => {
  try {
    const target = String(req.body?.target || '')
    if (!isAllowedEmbyRestart(target)) {
      return res.status(400).json({ code: 400, message: `不允许重启该目标：${target || '(空)'}` })
    }
    const cmd = target.startsWith('docker:')
      ? `docker restart ${target.slice('docker:'.length)}`
      : `systemctl restart ${target} && systemctl is-active ${target}`
    const { out, err, code } = await embySshRun(cmd, { timeoutMs: 60000 })
    if (code !== 0) {
      return res.status(502).json({ code: 502, message: `重启失败：${err.trim() || out.trim() || `exit ${code}`}` })
    }
    res.json({ code: 200, message: `已重启 ${target}`, data: { output: out.trim() } })
  } catch (e) {
    fail(res, e)
  }
})

// ---- 生产环境托管前端静态资源 --------------------------------------------

async function readCategoryStrm(filePath) {
  const signal = AbortSignal.timeout(15000)
  const { json } = await olJson('/api/fs/get', { path: filePath }, signal)
  if (json?.code !== 200) throw new Error(json?.message || '无法读取 STRM 文件')
  const url = new URL(json.data?.raw_url || '/', OPENLIST_URL)
  if (url.origin !== new URL(OPENLIST_URL).origin || !url.pathname.startsWith(`/p${STRM_MOUNT}/`)) {
    throw new Error('STRM 代理下载地址无效')
  }
  const response = await olFetch(url.pathname + url.search, {
    headers: { Range: 'bytes=0-16384' }, redirect: 'error', signal,
  })
  if (![200, 206].includes(response.status)) throw new Error(`无法比较 STRM 内容（HTTP ${response.status}）`)
  const text = await response.text()
  if (Buffer.byteLength(text) > 16384) throw new Error('STRM 文件过大，不能自动匹配')
  return text
}

if (!strmOnly) {
  registerEmbyCategories(app, { olJson, fail, rootPath: strmRoot, readStrm: readCategoryStrm })
  const distDir = path.resolve(__dirname, '../dist')
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir))
    app.get('*', (_req, res) => res.sendFile(path.join(distDir, 'index.html')))
  }
}

if (tvSync) {
  locator.status(TV_MOUNT)
  const server = tvSync.createTvHttpServer({
    token: tvSync.token, store: tvSync.store, accountKey: tvSync.accountKey, createReader: () => createTvReader(),
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(tvSync.port, '127.0.0.1', resolve)
  })
  console.log(`[mdo-tv-sync] listening on http://127.0.0.1:${tvSync.port}`)
}

if (strmEnabled) {
  let t9
  try {
    const { readStrmConfig, startStrmService } = await import('./mdo-strm-http.mjs')
    const { StrmError } = await import('./mdo-strm-artifact.mjs')
    const config = readStrmConfig(process.env)
    const verifiedId = process.env.WDM_MDO_STRM_PLAYBACK_CLIENT_ID_SHA256
    const originText = process.env.STRM_FILE_ID_ORIGIN || STRM_FILE_ID_ORIGIN
    const origin = new URL(originText)
    if (!STRM_FILE_ID_SECRET || STRM_FILE_ID_SECRET === 'wdm-strm' ||
        !/^[a-f0-9]{64}$/.test(verifiedId) || /[\s\x00-\x1f\x7f]/.test(originText) ||
        origin.protocol !== 'https:' || origin.href !== `${origin.origin}/` ||
        isIP(origin.hostname) || origin.hostname.startsWith('[') ||
        [TOKEN, STRM_FILE_ID_SECRET, tvSync?.token].some(value =>
          value && config.token.equals(Buffer.from(`Bearer ${value}`)))) {
      throw new Error()
    }

    const unavailable = transient => new StrmError('SOURCE_UNAVAILABLE', transient)
    const credentials = async signal => {
      let creds
      try {
        creds = await pan123CredsForPath('/123pan', () => olGetJson('/api/admin/storage/list', {}, signal))
      } catch (error) {
        throw unavailable(signal.aborted || error instanceof TypeError ||
          ['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ETIMEDOUT'].includes(error?.code))
      }
      if (crypto.createHash('sha256').update(creds.ClientID).digest('hex') !== verifiedId) throw unavailable()
      return creds
    }
    await credentials(AbortSignal.timeout(10000))
    const tokenCache = new Map()

    t9 = await startStrmService(config, async fileId => {
      if (!STRM_FILE_ID_PATTERN.test(fileId)) throw unavailable()
      const signal = AbortSignal.timeout(10000)
      const { ClientID, ClientSecret } = await credentials(signal)
      const checkedFetch = async (url, init) => {
        try {
          return await fetch(url, { ...init, redirect: 'manual', signal })
        } catch {
          throw unavailable(true)
        }
      }
      const transientStatus = status => status === 408 || status === 429 || (status >= 500 && status <= 599)
      const read = async (endpoint, init) => {
        const res = await checkedFetch(PAN123_BASE + endpoint, init)
        let json
        try { json = await parseJson(res) } catch { throw unavailable(signal.aborted || transientStatus(res.status)) }
        if (!res.ok || json?.code !== 0) throw unavailable(transientStatus(res.status) || Number(json?.code) === 429)
        return json.data
      }

      try {
        const token = await pan123Token(ClientID, ClientSecret, read, tokenCache)
        const raw = await pan123RawLinkById(token, fileId, read)
        if (/[\s\x00-\x1f\x7f]/.test(raw)) throw unavailable()
        const target = pan123PlaybackTarget(raw)
        if (PAN123_AUTH_KEY) target.searchParams.delete('auth_key')
        const response = await checkedFetch(pan123SignDirectLink(target.href), { headers: { Range: 'bytes=0-0' } })
        try {
          if (response.status !== 206 || !/^bytes 0-0\/[1-9][0-9]*$/.test(response.headers.get('content-range') ?? '')) {
            throw unavailable(transientStatus(response.status))
          }
          const reader = response.body?.getReader()
          try {
            if ((await reader?.read())?.value?.length !== 1) throw unavailable()
          } finally {
            await reader?.cancel().catch(() => {})
            reader?.releaseLock()
          }
        } finally {
          await response.body?.cancel().catch(() => {})
        }
        return `${origin.origin}/api/stream/pan123/${fileId}?sign=${strmFileIdSignature(fileId).toString('hex')}\n`
      } catch (error) {
        throw error instanceof StrmError ? error : unavailable(signal.aborted)
      }
    }, () => console.error('[mdo-strm] worker failed'))
    console.log(`[mdo-strm] listening on http://127.0.0.1:${config.port}`)
  } catch {
    throw new Error('Cannot start private T-9 service')
  }
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    void t9.close().then(() => process.exit(0), () => process.exit(1))
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}

if (!strmOnly) {
  const mainServer = app.listen(PORT, NODE_ENV === 'test' ? '127.0.0.1' : undefined, () => {
    console.log(`[web-disk-managerment] server on http://127.0.0.1:${mainServer.address().port}`)
    console.log(`[web-disk-managerment] env=${NODE_ENV} OpenList -> ${OPENLIST_URL} (token: ${TOKEN ? 'set' : 'empty'})${OPENLIST_ORIGIN ? ` | 直连源站 ${OPENLIST_ORIGIN}${OPENLIST_HOST ? ` (Host: ${OPENLIST_HOST})` : ''}` : ''}`)
    try {
      getHotChartStore()
    } catch (error) {
      console.warn('[hot-charts] SQLite initialization failed:', error?.code || error?.name)
    }
    startHotChartScheduler({
      enabled: startBackground && process.env.WDM_HOT_COLLECT_ENABLED !== '0',
      collect: async () => {
        const { hotChartSources } = await import('./hot-chart-sources.mjs')
        await getHotChartStore().collectDue(hotChartSources)
      },
      onError: (error) => console.warn('[hot-charts] scheduler failed:', error?.code || error?.name),
    })
  })
}
