import dotenv from 'dotenv'
import express from 'express'
import multer from 'multer'
import { Client as SshClient } from 'ssh2'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

// 按环境加载变量：先加载 .env.<NODE_ENV>（若存在，优先级更高），再用 .env 兜底。
// dotenv 不覆盖已存在的变量，因此 .env.<NODE_ENV> 会优先于 .env。
// 开发（development）默认连本地 OpenList，生产（production）默认连线上 OpenList。
const NODE_ENV = process.env.NODE_ENV || 'development'
const isProd = NODE_ENV === 'production'
dotenv.config({ path: path.join(ROOT, `.env.${NODE_ENV}`) })
dotenv.config({ path: path.join(ROOT, '.env') })

const PORT = Number(process.env.PORT || 3001)
const DEFAULT_OPENLIST_URL = isProd ? 'https://openlist.laybackzzz.com' : 'http://127.0.0.1:5244'
const OPENLIST_URL = (process.env.OPENLIST_URL || DEFAULT_OPENLIST_URL).replace(/\/+$/, '')
const TOKEN = (process.env.OPENLIST_TOKEN || '').trim()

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

async function olJson(pathname, body) {
  const res = await fetch(OPENLIST_URL + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body ?? {}),
  })
  return { status: res.status, json: await parseJson(res) }
}

async function olPut(filePath, buffer) {
  const res = await fetch(OPENLIST_URL + '/api/fs/put', {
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

async function olGetJson(pathname, query = {}) {
  const res = await fetch(OPENLIST_URL + pathname + buildQuery(query), { headers: authHeaders() })
  return { status: res.status, json: await parseJson(res) }
}

async function olPostQuery(pathname, query = {}) {
  const res = await fetch(OPENLIST_URL + pathname + buildQuery(query), {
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

const forward = (pathname) => async (req, res) => {
  try {
    const { status, json } = await olJson(pathname, req.body)
    res.status(status).json(json)
  } catch (e) {
    fail(res, e)
  }
}

app.post('/api/fs/mkdir', forward('/api/fs/mkdir'))
app.post('/api/fs/rename', forward('/api/fs/rename'))
app.post('/api/fs/remove', forward('/api/fs/remove'))
app.post('/api/fs/copy', forward('/api/fs/copy'))
app.post('/api/fs/move', forward('/api/fs/move'))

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

// ---- 123 云盘「秒传」（按 MD5 复用，绕过 10GB 单文件上限） -------------------
// 秒传原理：123 开放平台 create 接口带 etag(md5) 调用，若服务端已存在同 md5 的文件
// 则返回 reuse=true，只加引用、不传字节，因此不受「新上传文件」的 10GB 大小限制。
// 限制：etag 只接受 MD5（sha1 会返回 The Etag value is invalid）。

const PAN123_BASE = 'https://open-api.123pan.com'
const PAN123_HEADERS = () => ({ 'Content-Type': 'application/json', Platform: 'open_platform' })

async function pan123Token(clientId, clientSecret) {
  const res = await fetch(`${PAN123_BASE}/api/v1/access_token`, {
    method: 'POST',
    headers: PAN123_HEADERS(),
    body: JSON.stringify({ clientID: clientId, clientSecret: clientSecret }),
  })
  const json = await parseJson(res)
  if (json.code !== 0 || !json.data?.accessToken) throw new Error(json.message || '获取 123 访问令牌失败')
  return json.data.accessToken
}

async function pan123List(token, parentId) {
  const query = new URLSearchParams({
    parentFileId: String(parentId),
    limit: '100',
    page: '1',
    orderBy: 'filename',
    orderDirection: 'asc',
  })
  const res = await fetch(`${PAN123_BASE}/api/v1/file/list?${query}`, {
    headers: { Platform: 'open_platform', Authorization: `Bearer ${token}` },
  })
  const json = await parseJson(res)
  if (json.code !== 0) throw new Error(json.message || '列出 123 目录失败')
  return json.data?.fileList || []
}

// 把挂载下的相对路径逐级解析成 123 的目录 fileID（根为 0）
async function pan123ResolveParent(token, segments) {
  let pid = 0
  for (const seg of segments) {
    const list = await pan123List(token, pid)
    const hit = list.find((i) => i.filename === seg && i.type === 1)
    if (!hit) throw new Error(`123 上找不到目录：${seg}`)
    pid = hit.fileID ?? hit.fileId
  }
  return pid
}

async function reuseToPan123({ dstMount, dstDir, filename, size, md5 }) {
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
  const allSegs = String(dstDir || '/').split('/').filter(Boolean)
  const parentId = await pan123ResolveParent(token, allSegs.slice(mountSegs.length))

  const res = await fetch(`${PAN123_BASE}/upload/v1/file/create`, {
    method: 'POST',
    headers: { ...PAN123_HEADERS(), Authorization: `Bearer ${token}` },
    body: JSON.stringify({ parentFileId: parentId, filename, etag: md5, size: Number(size) }),
  })
  const out = await parseJson(res)
  if (out.code !== 0) throw new Error(out.message || '123 秒传请求失败')
  if (!out.data?.reuse) return { reuse: false, message: '123 上不存在该文件，无法秒传（普通上传会超 10GB 上限）' }

  // 秒传绕过了 OpenList，直接在 123 上建了文件；OpenList 会缓存目录列表，
  // 这里主动 refresh 一次，否则前端刷新时仍拿到旧（看起来是空）的列表
  try {
    await olJson('/api/fs/list', { path: dstDir || '/', page: 1, per_page: 0, refresh: true })
  } catch {
    /* 刷新缓存失败不影响秒传结果 */
  }
  return { reuse: true, fileId: out.data.fileId ?? out.data.fileID }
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
  let md5 = item.hash_info?.md5 || item.hashinfo?.md5 || ''
  if (!md5) {
    job.phase = 'md5'
    job.message = '读取源文件计算 MD5…'
    md5 = await md5OfRemoteFile(srcPath, (read) => {
      job.readBytes = read
      job.progress = size ? Math.min(0.99, read / size) : 0
    })
  }
  job.phase = 'submit'
  job.message = '提交 123 秒传…'
  const out = await reuseToPan123({ dstMount, dstDir, filename: name, size, md5 })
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
async function pan123CredsForPath(filePath) {
  const { json } = await olGetJson('/api/admin/storage/list')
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
async function pan123FileId(token, segments) {
  if (!segments.length) throw new Error('请选择文件')
  const name = segments[segments.length - 1]
  const parentId = await pan123ResolveParent(token, segments.slice(0, -1))
  const list = await pan123List(token, parentId)
  const hit = list.find((i) => i.filename === name)
  if (!hit) throw new Error(`123 上找不到文件：${name}`)
  if (hit.type === 1) throw new Error('目录不支持生成直链')
  return hit.fileID ?? hit.fileId
}

async function pan123DirectLink(filePath) {
  const { mount, ClientID, ClientSecret } = await pan123CredsForPath(filePath)
  const mountSegs = mount.split('/').filter(Boolean)
  const allSegs = String(filePath).split('/').filter(Boolean)
  const token = await pan123Token(ClientID, ClientSecret)
  const fileId = await pan123FileId(token, allSegs.slice(mountSegs.length))
  const res = await fetch(`${PAN123_BASE}/api/v1/direct-link/url?fileID=${fileId}`, {
    headers: {
      'Content-Type': 'application/json',
      Platform: 'open_platform',
      Authorization: `Bearer ${token}`,
    },
  })
  const out = await parseJson(res)
  if (out.code !== 0) throw new Error(out.message || '获取 123 直链失败')
  const url = out.data?.url
  if (typeof url !== 'string' || !url) throw new Error('123 未返回有效直链')
  return url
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

// ---- SFTP 挂载：SSH 到源服务器跑 md5sum ------------------------------------
// 场景：feralhosting 等远端服务器的文件通过 OpenList 的 SFTP 驱动挂载。
// 计算 MD5 时不必把整个文件经 OpenList 下载回来（几十 GB 会极慢），
// 直接用挂载里保存的凭据 SSH 登录源服务器执行 `md5sum`，秒出结果。

// 找到路径所属的 SFTP 挂载，并解析出连接参数（取匹配到的最长挂载路径）
async function sftpCredsForPath(filePath) {
  const { json } = await olGetJson('/api/admin/storage/list')
  const records = (json.data?.content || []).filter(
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
      (s) => s.driver === 'SFTP' && s.status === 'work',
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
setTimeout(() => void runMd5Scan(), 10000)
setInterval(() => void runMd5Scan(), SCAN_INTERVAL_MS)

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

// ---- 生产环境托管前端静态资源 --------------------------------------------

const distDir = path.resolve(__dirname, '../dist')
if (fs.existsSync(distDir)) {
  app.use(express.static(distDir))
  app.get('*', (_req, res) => res.sendFile(path.join(distDir, 'index.html')))
}

app.listen(PORT, () => {
  console.log(`[web-disk-managerment] server on http://127.0.0.1:${PORT}`)
  console.log(`[web-disk-managerment] env=${NODE_ENV} OpenList -> ${OPENLIST_URL} (token: ${TOKEN ? 'set' : 'empty'})`)
})
