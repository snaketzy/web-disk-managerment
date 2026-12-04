const quote = (value) => "'" + value.replace(/'/g, "'\\''") + "'"
const MAX_ENTRIES = 20_000

export function validBatchName(name) {
  return typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && !/[/\\\0]/.test(name)
}

export async function scanFeralBatch(job, { session, mountRoot, remoteDir, names }) {
  const worker = `
for file do
  if [ -d "$file" ]; then
    printf 'dir\\0%s\\0\\0\\0' "$file"
    continue
  fi
  printf 'current\\0%s\\0\\0\\0' "$file"
  if before=$(stat --printf='%s:%y:%z:%i' -- "$file") &&
     sum=$(md5sum < "$file") &&
     after=$(stat --printf='%s:%y:%z:%i' -- "$file") &&
     [ "$before" = "$after" ]; then
    printf 'file\\0%s\\0%s\\0%s\\0' "$file" "\${before%%:*}" "\${sum%% *}"
  else
    printf 'error\\0%s\\0%s\\0\\0' "$file" '文件读取失败或在计算期间被修改'
  fi
done`
  const script = `
set -eu
anchor=$(realpath -e -- ${quote(mountRoot)})
base=$(realpath -e -- ${quote(remoteDir)})
case "$base/" in "\${anchor%/}/"*) ;; *) echo '源目录不在 Feral 挂载根下' >&2; exit 1;; esac
cd -- "$base"
for root in ${names.map(quote).join(' ')}; do
  if [ -L "./$root" ] || [ ! -d "./$root" ]; then
    echo "不是可扫描的目录：$root" >&2
    exit 1
  fi
done
find -P ${names.map((name) => quote('./' + name)).join(' ')} \\( -type f -o -type d \\) -exec bash -c ${quote(worker)} bash {} +
`

  let buffer = ''
  let stderr = ''
  let parseError
  const entries = new Map()
  const fields = []
  const receive = (chunk) => {
    if (parseError) return
    try {
      buffer += chunk
      let end
      while ((end = buffer.indexOf('\0')) !== -1) {
        fields.push(buffer.slice(0, end))
        buffer = buffer.slice(end + 1)
        if (fields.length !== 4) continue
        const [kind, raw, size, md5] = fields.splice(0)
        const relative = raw.slice(2)
        const segments = relative.split('/')
        if (!raw.startsWith('./') || !names.includes(segments[0]) || !segments.every(validBatchName)) {
          throw new Error(`不支持的源路径：${relative}`)
        }
        if (kind === 'current') {
          job.current = relative
          continue
        }
        if (entries.size >= MAX_ENTRIES || entries.has(relative)) throw new Error('扫描条目重复或超过 20,000 项上限')
        if (kind === 'dir') entries.set(relative, { path: relative, directory: true })
        else if (kind === 'error') {
          entries.set(relative, null)
          job.issues.push({ path: relative, kind: 'hash', message: size })
          job.scanned++
        } else if (kind === 'file' && /^\d+$/.test(size) && Number.isSafeInteger(Number(size)) && /^[a-f0-9]{32}$/.test(md5)) {
          entries.set(relative, { path: relative, size: Number(size), md5 })
          job.hashed++
          job.scanned++
        } else throw new Error(`无法解析 MD5 结果：${relative}`)
      }
      if (buffer.length > 16_384) throw new Error('SSH 返回的路径过长')
    } catch (error) {
      parseError = error
      session.end()
    }
  }
  const code = await session.exec(script, {
    onStdout: receive,
    onStderr: (chunk) => { stderr = (stderr + chunk).slice(-2000) },
    timeoutMs: 8 * 60 * 60 * 1000,
  }).catch((error) => { throw parseError || error })
  if (parseError) throw parseError
  if (code !== 0) throw new Error(stderr.trim() || 'Feral SSH 已断开或扫描未正常退出')
  if (buffer || fields.length || !names.every((name) => entries.get(name)?.directory)) {
    throw new Error('Feral 返回的目录扫描结果不完整')
  }
  return [...entries.values()].filter(Boolean)
}

export async function uploadFeralBatch(job, { entries, names, parentId, listDir, mkdir, reuse, refresh }) {
  const existing = await listDir(parentId)
  const conflicts = names.filter((name) => existing.some((item) => item.filename === name))
  if (conflicts.length) throw new Error(`目标已存在同名项目，本批未写入：${conflicts.join('、')}`)
  const dirs = entries.filter((entry) => entry.directory)
    .sort((a, b) => a.path.split('/').length - b.path.split('/').length)
  const ids = new Map([['', parentId]])
  const count = { written: 0, attempted: false }
  const location = (relative) => {
    const parts = relative.split('/')
    const filename = parts.pop()
    return { filename, pid: ids.get(parts.join('/')) }
  }
  try {
    for (const entry of dirs) {
      job.current = entry.path
      const { filename, pid } = location(entry.path)
      if (pid == null) continue
      try {
        count.attempted = true
        ids.set(entry.path, await mkdir(pid, filename))
        count.written++
        job.createdDirs++
      } catch (error) {
        job.issues.push({ path: entry.path, kind: 'upload', message: error.message })
      }
    }
    for (const entry of entries) {
      if (entry.directory) continue
      job.current = entry.path
      const { filename, pid } = location(entry.path)
      try {
        if (pid == null) throw new Error('父目录未成功创建')
        const result = await reuse(pid, { filename, size: entry.size, md5: entry.md5 })
        if (result.reuse) {
          job.uploaded++
          count.written++
        } else {
          job.missed++
          job.issues.push({ path: entry.path, kind: 'miss', message: 'MD5 未命中，未进行普通上传' })
        }
      } catch (error) {
        job.issues.push({ path: entry.path, kind: 'upload', message: error.message })
      } finally {
        job.processed++
      }
    }
  } finally {
    if (count.written || count.attempted) {
      try {
        await refresh()
      } catch (error) {
        job.warning = `目标目录缓存刷新失败：${error.message}`
      }
    }
  }
}
