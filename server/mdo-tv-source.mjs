const TV_ROOT = '/123pan/tv'
const PAGE_LIMIT = 100
const MAX_DIRECTORY_PAGES = 1000

function decimal(value, field, { zero = false, optional = false } = {}) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error(`Unsafe 123 OpenAPI ${field}`)
    value = String(value)
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const canonical = value.replace(/^0+(?=\d)/, '')
    if (zero || canonical !== '0') return canonical
  }
  if (optional) return null
  throw new Error(`Invalid 123 OpenAPI ${field}`)
}

function itemId(item, fields, options) {
  const values = fields.filter(key => item[key] != null)
    .map(key => decimal(item[key], key, options))
  if (values.some(value => value !== values[0])) {
    throw new Error(`Conflicting 123 OpenAPI ${fields.join('/')}`)
  }
  return values[0] ?? null
}

export async function readTvOpenApiPage({ read, token, parentId, cursor }) {
  const query = new URLSearchParams({
    parentFileId: decimal(parentId, 'parentFileId', { zero: true }),
    limit: String(PAGE_LIMIT),
  })
  if (cursor !== null) query.set('lastFileId', decimal(cursor, 'lastFileId'))
  const data = await read(`/api/v2/file/list?${query}`, {
    method: 'GET',
    headers: { Platform: 'open_platform', Authorization: `Bearer ${token}` },
  }, '读取 123 云盘目录失败')
  if (!Array.isArray(data?.fileList) || data.fileList.length > PAGE_LIMIT) {
    throw new Error('Invalid 123 OpenAPI fileList')
  }
  const last = data.lastFileId
  const nextCursor = last === -1 || last === '-1' ? null : decimal(last, 'lastFileId')
  return { items: data.fileList, nextCursor }
}

function isPathSegment(name) {
  return typeof name === 'string' && name.length > 0
    && name !== '.' && name !== '..' && !/[/\\\0]/.test(name)
}

function modifiedAt(value) {
  if (typeof value !== 'string') return null
  const parts = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(Z|[+-]\d{2}:?\d{2})$/.exec(value)
  if (!parts) return null
  const [, day, clock, zone] = parts
  const wallTime = Date.parse(`${day}T${clock}Z`)
  if (!Number.isFinite(wallTime) || !new Date(wallTime).toISOString().startsWith(`${day}T${clock.slice(0, 8)}`)) {
    return null
  }
  const time = Date.parse(`${day}T${clock}${zone}`)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

function readItem(item, parentId) {
  if (!item || !isPathSegment(item.filename)) throw new Error('Invalid 123 OpenAPI filename')
  if (itemId(item, ['parentFileId', 'parentFileID'], { zero: true }) !== parentId) {
    throw new Error('123 OpenAPI item belongs to a different or unknown parent')
  }
  const fileId = itemId(item, ['fileId', 'fileID'], { optional: true })
  const trashed = decimal(item.trashed, 'trashed', { zero: true })
  if (trashed !== '0' && trashed !== '1') throw new Error('Invalid 123 OpenAPI trashed flag')
  if (trashed === '1') return { fileId, trashed: true }

  const type = decimal(item.type, 'type', { zero: true })
  if (type !== '0' && type !== '1') throw new Error('Invalid 123 OpenAPI item type')
  return {
    name: item.filename,
    isDirectory: type === '1',
    byteSize: decimal(item.size, 'size', { zero: true, optional: true }),
    modifiedAt: modifiedAt(item.updateAt),
    md5: typeof item.etag === 'string' && /^[\da-f]{32}$/i.test(item.etag)
      ? item.etag.toLowerCase() : null,
    fileId,
  }
}

export function isTvDirectoryPath(path) {
  return typeof path === 'string' && (path === TV_ROOT || path.startsWith(`${TV_ROOT}/`))
    && path.slice('/123pan/'.length).split('/').every(isPathSegment)
}

export function createTvSource({ rootFolderId, readPage, allowedParents, rootIsTv = false }) {
  const rootId = decimal(rootFolderId, 'mount root ID', { zero: true })
  if (typeof readPage !== 'function') throw new TypeError('readPage is required')
  if (typeof rootIsTv !== 'boolean') throw new TypeError('rootIsTv must be a boolean')
  const rootPath = rootIsTv ? TV_ROOT : '/123pan'
  const restricted = allowedParents !== undefined
  if (restricted && (!Array.isArray(allowedParents) || !allowedParents.length ||
      !Array.from(allowedParents).every(isTvDirectoryPath))) throw new Error('Invalid approved TV parents')
  const targets = restricted ? new Set(allowedParents) : null
  const readable = new Set([rootPath])
  for (const target of targets ?? []) {
    for (let path = target; path !== rootPath; path = path.slice(0, path.lastIndexOf('/'))) readable.add(path)
  }
  const pathsById = new Map([[rootId, rootPath]])
  function bind(path, id) {
    if (!restricted) return
    if (!readable.has(path)) throw new Error('Directory is outside the approved TV traversal')
    if (pathsById.has(id) && pathsById.get(id) !== path) {
      throw new Error('123 directory ID reused across approved paths')
    }
    pathsById.set(id, path)
  }
  // One source per scan or request. Share in-flight reads, but never cache a partial directory.
  const directories = new Map()

  async function readDirectory(parentId) {
    const entries = new Map()
    const ids = new Set()
    let cursor = null
    for (let pageIndex = 0; pageIndex < MAX_DIRECTORY_PAGES; pageIndex++) {
      const page = await readPage({ parentId, cursor })
      if (!Array.isArray(page?.items)) throw new Error('Invalid 123 directory page')
      const next = page.nextCursor === null ? null : decimal(page.nextCursor, 'nextCursor')
      if (next !== null && (page.items.length === 0 || (cursor !== null && BigInt(next) <= BigInt(cursor)))) {
        throw new Error('123 directory cursor did not advance')
      }
      for (const raw of page.items) {
        const item = readItem(raw, parentId)
        if (item.fileId !== null) {
          if (item.fileId === parentId || ids.has(item.fileId)) {
            throw new Error('Duplicate or self-referencing 123 directory item ID')
          }
          ids.add(item.fileId)
        }
        if (item.trashed) continue
        if (entries.has(item.name)) throw new Error('Duplicate 123 directory item name')
        entries.set(item.name, item)
      }
      if (next === null) return entries
      cursor = next
    }
    throw new Error('123 directory page limit exceeded')
  }

  function getDirectory(path, parentId) {
    bind(path, parentId)
    if (!directories.has(parentId)) {
      const pending = readDirectory(parentId).catch(error => {
        directories.delete(parentId)
        throw error
      })
      directories.set(parentId, pending)
    }
    return directories.get(parentId)
  }

  async function listDirectory(parentPath) {
    if (typeof parentPath !== 'string') throw new TypeError('TV directory path is required')
    const path = restricted ? parentPath : parentPath.replace(/\/$/, '')
    if (restricted && !targets.has(path)) throw new Error('Directory is not an approved TV parent')
    if (path !== TV_ROOT && !path.startsWith(`${TV_ROOT}/`)) {
      throw new Error('Directory path is outside /123pan/tv')
    }
    const segments = path === rootPath ? [] : path.slice(rootPath.length + 1).split('/')
    if (!segments.every(isPathSegment)) throw new Error('Invalid TV directory path')

    let parentId = rootId
    let currentPath = rootPath
    const ancestors = new Set([rootId])
    for (const name of segments) {
      const entry = (await getDirectory(currentPath, parentId)).get(name)
      currentPath += `/${name}`
      if (!entry?.isDirectory) {
        if (restricted) throw new Error('Approved TV directory is missing or not a directory')
        return []
      }
      if (entry.fileId === null) throw new Error('123 directory has no usable ID')
      if (ancestors.has(entry.fileId)) throw new Error('Cyclic 123 directory IDs')
      parentId = entry.fileId
      ancestors.add(parentId)
    }
    return Array.from((await getDirectory(currentPath, parentId)).values(), entry => {
      if (ancestors.has(entry.fileId)) throw new Error('Cyclic 123 directory IDs')
      return { path: `${path}/${entry.name}`, ...entry }
    })
  }

  return { listDirectory }
}
