import { createHash } from 'node:crypto'

const prefix = '/api/emby-categories'
const validName = (name) => typeof name === 'string' && name.length > 0
  && name !== '.' && name !== '..' && !/[/\\\0]/.test(name)
const pathParts = (value) => typeof value === 'string' && value.split('/').every(validName)
  ? value.split('/') : null
const append = (base, name) => `${base.replace(/\/$/, '')}/${name}`
const strm = (it) => !it.is_dir && /\.strm$/i.test(it.name)
const unique = (values) => [...new Set(values)]

export function registerEmbyCategories(app, { olJson, fail, rootPath, readStrm }) {
  const call = async (route, body) => {
    const { json } = await olJson(`/api/fs/${route}`, body)
    if (json?.code !== 200) throw new Error(json?.message || `OpenList ${route} 失败`)
    return json.data
  }
  const list = async (path, refresh = false) => {
    const data = await call('list', { path, page: 1, per_page: 0, refresh })
    return (data?.content ?? []).filter((it) => validName(it.name))
  }
  const dirs = (items) => items.filter((it) => it.is_dir).map((it) => it.name)
  async function tree(base, refresh) {
    const folders = new Map()
    const pending = ['']
    while (pending.length) {
      if (folders.size >= 5000) throw new Error('作品目录过大，无法安全扫描')
      const relative = pending.pop()
      const items = await list(relative ? append(base, relative) : base, refresh)
      folders.set(relative, new Map(items.map((it) => [it.name, it])))
      for (const name of dirs(items)) pending.push(relative ? append(relative, name) : name)
    }
    return folders
  }
  async function destination(root, source, target, sourceTree, refresh, sourceDigests) {
    let base = append(root, target)
    for (const part of source.slice(1)) {
      const entry = (await list(base, refresh)).find((it) => it.name === part)
      base = append(base, part)
      if (!entry) return { base: append(append(root, target), source.slice(1).join('/')), folders: new Map(), matches: [] }
      if (!entry.is_dir) throw new Error(`目标目录与文件同名：${base}`)
    }
    const folders = await tree(base, refresh)
    const matches = []
    if (!sourceDigests) return { base, folders, matches }
    const digest = async (filePath) => createHash('sha256').update(await readStrm(filePath)).digest('hex')
    const sourceBase = append(root, source.join('/'))
    for (const [relative, files] of sourceTree) {
      for (const item of files.values()) {
        const found = folders.get(relative)?.get(item.name)
        if (strm(item) && found && strm(found) && item.size > 0 && item.size <= 16384 && item.size === found.size) {
          const file = [relative, item.name].filter(Boolean).join('/')
          if (!sourceDigests.has(file)) sourceDigests.set(file, await digest(append(sourceBase, file)))
          const hash = await digest(append(base, file))
          if (hash === sourceDigests.get(file)) matches.push([relative, item.name, hash, found.modified])
        }
      }
    }
    return { base, folders, matches }
  }
  const snapshot = (matches) => createHash('sha256').update(JSON.stringify(
    [...matches].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  )).digest('hex')
  const count = (folders) => [...folders.values()]
    .reduce((sum, files) => sum + [...files.values()].filter(strm).length, 0)
  async function mkdirs(root, relative, refresh) {
    let path = root
    for (const part of relative.split('/')) {
      const found = (await list(path, refresh)).find((it) => it.name === part)
      path = append(path, part)
      if (!found) await call('mkdir', { path })
      else if (!found.is_dir) throw new Error(`目标目录与文件同名：${path}`)
    }
    return path
  }
  const route = (handler) => async (req, res) => {
    try { res.json({ code: 200, data: await handler(req) }) }
    catch (error) { fail(res, error, error.status) }
  }
  const invalid = (message) => Object.assign(new Error(message), { status: 400 })
  app.get(`${prefix}/folders`, route(async ({ query }) => {
    const parts = query.path === undefined || query.path === '' ? [] : pathParts(query.path)
    if (!parts) throw invalid('目录路径无效')
    const root = await rootPath()
    const rootItems = await list(root)
    const categories = dirs(rootItems)
    if (parts.length && !categories.includes(parts[0])) throw invalid('分类不存在')
    const items = parts.length ? await list(append(root, parts.join('/'))) : rootItems
    return { categories, folders: dirs(items), strmFiles: items.filter(strm).map((it) => it.name) }
  }))
  app.get(`${prefix}/matches`, route(async ({ query }) => {
    const source = pathParts(query.source)
    if (!source || source.length < 2) throw invalid('请选择分类中的作品目录')
    const root = await rootPath()
    const categories = dirs(await list(root))
    if (!categories.includes(source[0])) throw invalid('来源分类不存在')
    const sourceTree = await tree(append(root, source.join('/')), true)
    const total = count(sourceTree)
    const matches = []
    const sourceDigests = new Map()
    if (total) for (const target of categories.filter((name) => name !== source[0])) {
      const { matches: files } = await destination(root, source, target, sourceTree, true, sourceDigests)
      if (files.length) matches.push({ target, count: files.length, snapshot: snapshot(files) })
    }
    return { total, matches }
  }))
  let writing = false
  app.post(prefix, route(async ({ body }) => {
    const { sources, targets, removals = [] } = body ?? {}
    if (!Array.isArray(sources) || !sources.length || sources.length > 100
      || !sources.every((source) => pathParts(source)?.length >= 2)
      || !Array.isArray(targets) || targets.length > 100 || !targets.every(validName)
      || !Array.isArray(removals) || removals.length > 100 || (removals.length && sources.length !== 1)
      || !removals.every((it) => validName(it?.target) && /^[a-f0-9]{64}$/.test(it.snapshot) && !targets.includes(it.target))
      || (!targets.length && !removals.length)) throw invalid('分类操作参数无效')
    if (writing) throw Object.assign(new Error('已有分类操作正在执行，请稍后重试'), { status: 409 })
    writing = true
    const result = { copied: 0, removed: 0, skipped: 0, pending: 0, errors: [] }
    try {
      const root = await rootPath()
      const categories = dirs(await list(root, true))
      if (![...sources.map((source) => source.split('/')[0]), ...targets, ...removals.map((it) => it.target)]
        .every((name) => categories.includes(name))) throw invalid('所选分类已不存在')
      for (const sourcePath of unique(sources)) {
        const source = pathParts(sourcePath)
        const srcBase = append(root, sourcePath)
        let sourceTree
        try {
          sourceTree = await tree(srcBase, true)
          if (!count(sourceTree)) throw new Error('没有可操作的 .strm 文件')
        } catch (error) { result.errors.push(`${sourcePath}：${error.message}`); continue }
        for (const target of unique([...targets, ...removals.map((it) => it.target)])) {
          if (target === source[0]) continue
          try {
            const remove = removals.find((it) => it.target === target)
            const dst = await destination(root, source, target, sourceTree, true, remove ? new Map() : null)
            if (remove && (!dst.matches.length || snapshot(dst.matches) !== remove.snapshot)) {
              throw new Error('目标内容已变化，请重新查看并确认删除')
            }
            for (const [relative, files] of sourceTree) {
              if (remove) {
                const names = dst.matches.filter(([dir]) => dir === relative).map(([, name]) => name)
                if (!names.length) continue
                const dir = relative ? append(dst.base, relative) : dst.base
                await call('remove', { dir, names })
                result.removed += names.length
              } else {
                const names = [...files.values()].filter(strm).map((it) => it.name)
                const missing = names.filter((name) => !dst.folders.get(relative)?.has(name))
                result.skipped += names.length - missing.length
                if (!missing.length) continue
                const dstRelative = [target, ...source.slice(1), relative].filter(Boolean).join('/')
                const dstDir = await mkdirs(root, dstRelative, false)
                const data = await call('copy', { src_dir: relative ? append(srcBase, relative) : srcBase,
                  dst_dir: dstDir, names: missing, no_task: true, overwrite: false })
                if (data?.tasks?.length) result.pending += missing.length
                else result.copied += missing.length
              }
            }
          } catch (error) { result.errors.push(`${sourcePath} → ${target}：${error.message}`) }
        }
      }
      return result
    } finally { writing = false }
  }))
}
