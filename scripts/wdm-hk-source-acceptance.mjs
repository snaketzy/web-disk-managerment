import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, readFileSync } from 'node:fs'
import { chown, lstat, mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const profiles = new Map([
  ['/cos', ['S3', 'cos.ap-hongkong.myqcloud.com', 443]],
  ['/r2', ['S3', /^[a-f0-9]+\.r2\.cloudflarestorage\.com$/, 443]],
  ['/feral', ['SFTP', 'menoetius.feralhosting.com', 22222]],
  ['/Emby-strm', ['SFTP', '139.196.121.33', 22]],
  ['/123pan', ['123 Open', null, 443]],
  ['/quark', ['Quark', null, 443]],
  ['/baidu', ['BaiduNetdisk', null, 443]],
])
const [action, mount] = process.argv.slice(2)
const profile = profiles.get(mount)
const origin = 'http://127.0.0.1:5244'
const maxSample = 32 * 1024 * 1024
const env = readFileSync('/etc/wdm-hk-transfer.env', 'utf8')
const token = env.match(/^HK_TRANSFER_OPENLIST_TOKEN=(\S+)$/m)?.[1]
const safeName = (value) => typeof value === 'string' && value !== '.' && value !== '..' &&
  value === value.trim() && value.length > 0 && !/[\\/?#\x00-\x1f\x7f-\x9f]|%[a-f0-9]{2}/i.test(value)

async function api(route, body) {
  const r = await fetch(origin + route, {
    headers: { Authorization: token, 'Content-Type': 'application/json' },
    ...(body && { method: 'POST', body: JSON.stringify(body) }),
    redirect: 'error', signal: AbortSignal.timeout(18_000),
  })
  const j = await r.json()
  if (!r.ok || j.code !== 200) throw new Error(`${route} HTTP ${r.status} API ${Number(j.code)}`)
  return j.data
}

async function register() {
  const [driver, expected, port] = profile
  assert.ok(expected, 'Provider needs independent authorization')
  let input = ''
  for await (const chunk of process.stdin) {
    input += chunk
    assert.ok(input.length <= 256 * 1024, 'Mount input too large')
  }
  let rows, addition
  try {
    rows = JSON.parse(input)
    if (!Array.isArray(rows) || rows.length !== 1) throw new Error()
    addition = JSON.parse(rows[0].addition)
  } catch {
    throw new Error('Invalid mount input')
  }
  assert.ok(rows[0].mount_path === mount && rows[0].driver === driver, 'Mismatched mount')
  let endpoint
  try {
    const address = driver === 'SFTP' ? addition.address : addition.endpoint
    endpoint = new URL(address.includes('://') ? address : `https://${address}`)
  } catch {
    throw new Error('Invalid source endpoint')
  }
  const hostOK = typeof expected === 'string' ? endpoint.hostname === expected : expected.test(endpoint.hostname)
  assert.ok(hostOK && Number(endpoint.port || 443) === port && !endpoint.username && !endpoint.password &&
    !endpoint.search && !endpoint.hash && endpoint.pathname === '/' && !addition.custom_host, 'Unapproved endpoint')
  if (driver === 'S3') assert.ok(endpoint.protocol === 'https:', 'S3 endpoint must use HTTPS')
  const stored = (await api('/api/admin/storage/list')).content ?? []
  assert.ok(!stored.some((item) => item.mount_path === mount), 'Mount is already registered; do not replace')
  await api('/api/admin/storage/create', {
    mount_path: mount, driver, addition: JSON.stringify(addition), disable_index: true,
    web_proxy: true, webdav_policy: 'native_proxy', cache_expiration: 1,
  })
  console.log(`mount=${mount} registered=yes`)
}

async function sample() {
  const queue = [{ path: mount, depth: 0 }]
  for (let visits = 0; queue.length && visits < 16; visits++) {
    const { path, depth } = queue.shift()
    const data = await api('/api/fs/list', { path, page: 1, per_page: 100, refresh: true })
    const items = data.content ?? []
    const files = items.filter((x) => !x.is_dir && safeName(x.name) && Number.isSafeInteger(x.size) &&
      x.size >= 64 && x.size <= maxSample).sort((a, b) => a.size - b.size)
    if (files.length) return { dir: path, name: files[0].name, size: files[0].size }
    if (depth < 3) {
      for (const x of items) if (x.is_dir && safeName(x.name)) queue.push({ path: `${path}/${x.name}`, depth: depth + 1 })
    }
  }
  throw new Error('No eligible 64-byte to 32-MiB sample found within the bounded search')
}

async function probe() {
  const port = profile[2]
  const pid = execFileSync('systemctl', ['show', '-p', 'MainPID', '--value', 'wdm-hk-openlist'],
    { encoding: 'utf8' }).trim()
  const peers = new Set()
  const observe = () => {
    for (const line of execFileSync('ss', ['-Hntp'], { encoding: 'utf8' }).split('\n')) {
      if (!line.includes(`pid=${pid},`)) continue
      const peer = line.trim().split(/\s+/)[4]
      if (peer?.endsWith(`:${port}`)) peers.add(peer)
    }
  }
  const timer = setInterval(observe, 75)
  try {
    const file = await sample()
    const path = `${file.dir}/${file.name}`
    const item = await api('/api/fs/get', { path })
    assert.ok(item.size === file.size && item.name === file.name, 'Source sample changed')
    const route = '/p/' + path.slice(1).split('/').map(encodeURIComponent).join('/') +
      (item.sign ? `?${new URLSearchParams({ sign: item.sign })}` : '')
    const count = Math.min(1024 * 1024, file.size)
    const response = await fetch(origin + route, {
      headers: { Authorization: token, Range: `bytes=0-${count - 1}`, 'Accept-Encoding': 'identity' },
      redirect: 'manual', signal: AbortSignal.timeout(25_000),
    })
    try {
      assert.ok(response.status === 206 || (response.status === 200 && count === file.size),
        `Unexpected proxy response HTTP ${response.status}`)
      let bytes = 0
      for await (const chunk of response.body) {
        bytes += chunk.length
        assert.ok(bytes <= count, 'Sample exceeded requested size')
      }
      assert.ok(bytes === count, 'Unexpected sample size')
      observe()
      await delay(100)
      assert.ok(peers.size && ![...peers].some((p) => p.startsWith('45.32.56.92:')), 'Expected external port not observed or Vultr peer seen')
      console.log(`mount=${mount} proxy_read=${response.status} bytes=${bytes} hk_peer_count=${peers.size}`)
    } finally {
      if (!response.bodyUsed) await response.body?.cancel()
    }
  } finally {
    clearInterval(timer)
  }
}

async function copy() {
  const bearer = env.match(/^HK_TRANSFER_TOKEN=(\S+)$/m)?.[1]
  const file = await sample()
  const account = ['-u', 'wdm-hk-transfer']
  const uid = Number(execFileSync('id', account, { encoding: 'utf8' }))
  const gid = Number(execFileSync('id', ['-g', account[1]], { encoding: 'utf8' }))
  assert.ok(uid > 0 && gid > 0 && bearer, 'Invalid worker account or authentication')
  const id = randomUUID()
  const directory = await mkdtemp('/srv/wdm-hk/incoming/.wdm-accept-')
  const target = join(directory, file.name)
  let terminal = true
  async function job(route, body) {
    const r = await fetch(`http://127.0.0.1:3071/jobs${route}`, {
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
      redirect: 'error', signal: AbortSignal.timeout(5000),
    })
    const j = await r.json()
    if (!r.ok || j.code !== 200 || j.data?.id !== id) throw new Error(`Worker HTTP ${r.status} API ${Number(j.code)}`)
    return j.data
  }
  try {
    await chown(directory, uid, gid)
    terminal = false
    console.log(`mount=${mount} copy_job=${id} expected_bytes=${file.size}`)
    let status = await job('', {
      id, mode: 'copy', src_dir: file.dir, dst_dir: `/aliyun-hk/${basename(directory)}`, names: [file.name],
    })
    const deadline = Date.now() + 90_000
    while (status.state === 'running' && Date.now() < deadline) {
      await delay(250)
      status = await job(`/${id}`)
    }
    terminal = status.state !== 'running'
    assert.ok(status.state === 'done', `Worker state: ${status.state} (${status.reason ?? 'not completed'})`)
    assert.ok(status.processedBytes === file.size && (await lstat(target)).size === file.size, 'Destination size mismatch')
    const item = await api('/api/fs/get', { path: `${file.dir}/${file.name}` })
    const hashes = item.hash_info ?? item.hashinfo ?? {}
    const known = [['sha256', 64], ['sha1', 40], ['md5', 32]].find(([key, length]) =>
      new RegExp(`^[a-f0-9]{${length}}$`, 'i').test(hashes[key] ?? hashes[key.toUpperCase()] ?? ''))
    if (known) {
      const [key] = known
      const digest = createHash(key)
      for await (const block of createReadStream(target)) digest.update(block)
      assert.ok(digest.digest('hex') === (hashes[key] ?? hashes[key.toUpperCase()]).toLowerCase(), 'Destination hash mismatch')
    }
    console.log(`mount=${mount} validated_copy=passed bytes=${file.size} verification=${known?.[0] ?? 'size'}`)
  } finally {
    if (terminal) {
      await unlink(target).catch((error) => { if (error.code !== 'ENOENT') throw error })
      await rmdir(directory)
    }
  }
}

try {
  if (!token || !profile || !['register', 'probe', 'copy'].includes(action)) throw new Error('Invalid acceptance configuration')
  await ({ register, probe, copy })[action]()
} catch (error) {
  console.error(`${profiles.has(mount) ? mount : 'unknown mount'}: ${error.message}`)
  process.exitCode = 1
}
