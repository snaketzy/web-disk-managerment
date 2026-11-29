// 123 云盘「本地目录递归上传」脚本（开放平台 API，直连，不经 OpenList / 海外 VPS 中转）
//
// 用法:
//   node scripts/123pan-upload-dir.mjs <本地目录> [远端目录]
// 例:
//   node scripts/123pan-upload-dir.mjs ~/Movies/郭德纲             # 传到 123 根目录下的「郭德纲」
//   node scripts/123pan-upload-dir.mjs ~/Downloads 备份/2026-11    # 传到 /备份/2026-11 下
//
// 选项:
//   --concurrency <n>  单文件分片并发（默认 3）
//   --no-skip          不跳过已存在（同名同大小）的文件，改用覆盖写
//   --dry-run          只扫描并打印计划，不实际写入 123
//
// 说明:
//   - 文件先算 MD5 走秒传（reuse=true 时不传字节，不受 10GB 上限约束）；
//     未命中秒传则按官方分片流程上传，新文件超过 10GB 会直接跳过并提示。
//   - 目录按需在 123 上逐级创建；远端目录默认放在根目录下。
//   - 凭证读取 .env 中的 client_id / client_secret（与 123pan-upload-speed.mjs 一致）。
import 'dotenv/config'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

const BASE = 'https://open-api.123pan.com'
const PLATFORM = 'open_platform'
const MAX_NEW_SIZE = 10 * 1024 ** 3 // 新文件（未命中秒传）10GB 上限
const INVALID_NAME = /["\\/:*?|><]/ // 123 文件名禁止字符
const SKIP_NAMES = new Set(['.DS_Store', 'Thumbs.db'])

const CLIENT_ID = process.env.client_id || process.env.CLIENT_ID || ''
const CLIENT_SECRET = process.env.client_secret || process.env.CLIENT_SECRET || ''

function parseArgs(argv) {
  const positional = []
  const opts = { concurrency: 3, skip: true, dryRun: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--concurrency') opts.concurrency = Math.max(1, Number(argv[++i]) || 3)
    else if (a === '--no-skip') opts.skip = false
    else if (a === '--dry-run') opts.dryRun = true
    else positional.push(a)
  }
  return { positional, opts }
}

async function api(pathname, body, token) {
  const res = await fetch(BASE + pathname, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Platform: PLATFORM,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body ?? {}),
  })
  const text = await res.text()
  try {
    return JSON.parse(text)
  } catch {
    return { code: res.status, message: text }
  }
}

function rate(bytes, ms) {
  const mbps = bytes / 1024 / 1024 / (ms / 1000)
  return `${mbps.toFixed(1)} MB/s`
}

function human(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let n = bytes
  let i = 0
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024
    i++
  }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

async function getToken() {
  const json = await api('/api/v1/access_token', {
    clientID: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
  })
  if (json.code !== 0 || !json.data?.accessToken)
    throw new Error(`获取 token 失败: ${json.code} ${json.message}`)
  return json.data.accessToken
}

// ---- 目录列表 / 解析 / 创建 ------------------------------------------------

const listCache = new Map() // parentId -> items[]

async function listDir(token, parentId, invalidate = false) {
  if (!invalidate && listCache.has(parentId)) return listCache.get(parentId)
  const out = []
  for (let page = 1; page <= 1000; page++) {
    const q = new URLSearchParams({
      parentFileId: String(parentId),
      limit: '100',
      page: String(page),
      orderBy: 'filename',
      orderDirection: 'asc',
    })
    const res = await fetch(`${BASE}/api/v1/file/list?${q}`, {
      headers: { Platform: PLATFORM, Authorization: `Bearer ${token}` },
    })
    const json = await res.json()
    if (json.code !== 0) throw new Error(json.message || '列出 123 目录失败')
    const list = json.data?.fileList || []
    out.push(...list)
    if (list.length < 100) break
  }
  listCache.set(parentId, out)
  return out
}

// 逐级解析（不存在则创建）远端目录，返回目录 fileID（根为 0）
async function resolveDir(token, segs, opts) {
  let pid = 0
  for (let i = 0; i < segs.length; i++) {
    const name = segs[i]
    const list = await listDir(token, pid)
    const hit = list.find((it) => it.filename === name && it.type === 1)
    if (hit) {
      pid = hit.fileID ?? hit.fileId
      continue
    }
    if (opts.dryRun) {
      pid = -1 // dry-run 下目录不存在，仅占位
      continue
    }
    const res = await api('/upload/v1/file/mkdir', { parentID: pid, name }, token)
    if (res.code !== 0) {
      const again = (await listDir(token, pid, true)).find(
        (it) => it.filename === name && it.type === 1,
      )
      if (!again) throw new Error(`创建目录失败「${name}」: ${res.code} ${res.message}`)
      pid = again.fileID ?? again.fileId
    } else {
      const id = res.data?.dirID ?? res.data?.fileId ?? res.data?.fileID
      if (id != null) {
        listCache.get(pid)?.push({ filename: name, type: 1, fileID: id })
        pid = id
      } else {
        const again = (await listDir(token, pid, true)).find(
          (it) => it.filename === name && it.type === 1,
        )
        if (!again) throw new Error(`创建目录后无法解析 fileID「${name}」`)
        pid = again.fileID ?? again.fileId
      }
    }
  }
  return pid
}

// ---- 文件 MD5 / 分片上传 ---------------------------------------------------

function md5File(filePath, onProgress) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5')
    let read = 0
    const stream = fs.createReadStream(filePath, { highWaterMark: 1 << 20 })
    stream.on('data', (chunk) => {
      hash.update(chunk)
      read += chunk.length
      onProgress?.(read)
    })
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', reject)
  })
}

async function putSlice(token, preuploadID, sliceNo, chunk) {
  let lastErr
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const urlRes = await api(
        '/upload/v1/file/get_upload_url',
        { preuploadID, sliceNo },
        token,
      )
      if (urlRes.code !== 0) throw new Error(`获取上传地址失败: ${urlRes.code} ${urlRes.message}`)
      const put = await fetch(urlRes.data.presignedURL, { method: 'PUT', body: chunk })
      if (!put.ok) throw new Error(`HTTP ${put.status}`)
      return
    } catch (e) {
      lastErr = e
      await new Promise((r) => setTimeout(r, 500 * attempt))
    }
  }
  throw lastErr
}

async function uploadSlices(token, preuploadID, sliceSize, filePath, size, concurrency) {
  const totalSlices = Math.ceil(size / sliceSize)
  const fd = await fsp.open(filePath, 'r')
  let next = 0
  let uploaded = 0
  let lastLog = 0
  const upStart = Date.now()

  async function worker() {
    while (true) {
      const i = next++
      if (i >= totalSlices) return
      const start = i * sliceSize
      const end = Math.min(start + sliceSize, size)
      const len = end - start
      const buf = Buffer.allocUnsafe(len)
      await fd.read(buf, 0, len, start)
      await putSlice(token, preuploadID, i + 1, buf)
      uploaded += len
      const now = Date.now()
      if (now - lastLog > 500 || uploaded >= size) {
        lastLog = now
        process.stdout.write(
          `\r      ${((uploaded / size) * 100).toFixed(1)}%  ${rate(uploaded, now - upStart)}   `,
        )
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: concurrency }, worker))
  } finally {
    await fd.close()
  }
  process.stdout.write('\n')
  return Date.now() - upStart
}

async function completeUpload(token, preuploadID) {
  const complete = await api('/upload/v1/file/upload_complete', { preuploadID }, token)
  if (complete.code !== 0) throw new Error(`上传完毕失败: ${complete.code} ${complete.message}`)
  let result = complete.data || {}
  let poll = 0
  while (!result.completed && poll < 120) {
    await new Promise((r) => setTimeout(r, 1500))
    const asyncRes = await api('/upload/v1/file/upload_async_result', { preuploadID }, token)
    if (asyncRes.code === 0 && asyncRes.data) result = asyncRes.data
    poll++
  }
  if (!result.completed) throw new Error('服务端合并超时（可稍后在 123 网页确认）')
}

// 上传单个文件：先秒传（MD5），未命中则分片上传。返回 'reuse' | 'upload'
async function uploadFile(token, parentId, filePath, name, size, opts) {
  const md5 = await md5File(filePath)
  const created = await api(
    '/upload/v1/file/create',
    {
      parentFileId: parentId,
      filename: name,
      etag: md5,
      size,
      ...(opts.skip ? {} : { duplicate: 2 }),
    },
    token,
  )
  if (created.code !== 0) throw new Error(`创建文件失败: ${created.code} ${created.message}`)

  const d = created.data || {}
  if (d.reuse) return 'reuse'

  if (size > MAX_NEW_SIZE)
    throw new Error(
      `非秒传且超过 10GB 上限（${human(size)}），已跳过；如需上传需先在 123 上存在同 MD5 的文件`,
    )

  const preuploadID = d.preuploadID
  const sliceSize = d.sliceSize
  if (!preuploadID || !sliceSize) throw new Error('创建文件响应缺少 preuploadID / sliceSize')

  await uploadSlices(token, preuploadID, sliceSize, filePath, size, opts.concurrency)
  await completeUpload(token, preuploadID)
  return 'upload'
}

// ---- 主流程 ---------------------------------------------------------------

async function main() {
  const { positional, opts } = parseArgs(process.argv.slice(2))
  if (!CLIENT_ID || !CLIENT_SECRET) {
    console.error('缺少 client_id / client_secret，请检查 .env')
    process.exit(1)
  }
  if (!positional[0]) {
    console.error('用法: node scripts/123pan-upload-dir.mjs <本地目录> [远端目录] [--concurrency n] [--no-skip] [--dry-run]')
    process.exit(1)
  }

  const localRoot = path.resolve(positional[0])
  const remoteSegs = String(positional[1] || path.basename(localRoot))
    .split('/')
    .filter(Boolean)

  const rootStat = await fsp.stat(localRoot).catch(() => null)
  if (!rootStat?.isDirectory()) {
    console.error(`本地目录不存在或不是目录: ${localRoot}`)
    process.exit(1)
  }

  console.log(`本地目录: ${localRoot}`)
  console.log(`远端目录: /${remoteSegs.join('/')}${opts.dryRun ? '  (dry-run)' : ''}`)

  const token = await getToken()

  const stats = { files: 0, reused: 0, uploaded: 0, skipped: 0, failed: 0, reuseBytes: 0, upBytes: 0 }
  const failures = []

  async function handleFile(absPath, parentId, name, relDir) {
    stats.files++
    const label = relDir ? `${relDir}/${name}` : name
    const size = (await fsp.stat(absPath)).size

    if (INVALID_NAME.test(name)) {
      stats.failed++
      failures.push(`${label}: 文件名含 123 禁止字符，已跳过`)
      console.log(`[跳过] ${label} — 文件名含禁止字符`)
      return
    }

    try {
      if (opts.skip && parentId >= 0) {
        const list = await listDir(token, parentId)
        const hit = list.find((it) => it.filename === name && it.type === 0 && it.size === size)
        if (hit) {
          stats.skipped++
          console.log(`[已存在] ${label} (${human(size)})`)
          return
        }
      }
      if (opts.dryRun) {
        console.log(`[计划] ${label} (${human(size)})`)
        return
      }
      process.stdout.write(`[上传] ${label} (${human(size)}) `)
      const mode = await uploadFile(token, parentId, absPath, name, size, opts)
      if (mode === 'reuse') {
        stats.reused++
        stats.reuseBytes += size
        console.log('→ 秒传')
      } else {
        stats.uploaded++
        stats.upBytes += size
        console.log('→ 完成')
      }
    } catch (e) {
      stats.failed++
      failures.push(`${label}: ${e.message}`)
      console.log(`→ 失败: ${e.message}`)
    }
  }

  async function walk(localDir, segs) {
    const parentId = opts.dryRun ? -1 : await resolveDir(token, segs, opts)
    const entries = await fsp.readdir(localDir, { withFileTypes: true })
    for (const entry of entries) {
      if (SKIP_NAMES.has(entry.name)) continue
      const abs = path.join(localDir, entry.name)
      if (entry.isDirectory()) await walk(abs, [...segs, entry.name])
      else if (entry.isFile()) await handleFile(abs, parentId, entry.name, segs.join('/'))
    }
  }

  const t0 = Date.now()
  await walk(localRoot, remoteSegs)

  console.log('\n==== 汇总 ====')
  console.log(`文件总数 : ${stats.files}`)
  console.log(`秒传     : ${stats.reused}  (${human(stats.reuseBytes)})`)
  console.log(`实际上传 : ${stats.uploaded}  (${human(stats.upBytes)})`)
  console.log(`已存在跳过: ${stats.skipped}`)
  console.log(`失败     : ${stats.failed}`)
  console.log(`耗时     : ${((Date.now() - t0) / 1000).toFixed(1)} s`)
  if (failures.length) {
    console.log('\n失败明细:')
    for (const f of failures) console.log(`  - ${f}`)
  }
}

main().catch((e) => {
  console.error('\n执行失败:', e.message)
  process.exit(1)
})
