import assert from 'node:assert/strict'
import test from 'node:test'
import { registerEmbyCategories } from './emby-categories.mjs'
import { STRM_MOUNT } from './strm-storage.mjs'

const prefix = '/api/emby-categories'
function fixture() {
  const routes = new Map()
  const root = STRM_MOUNT
  const files = new Map(Object.entries({
    '/': null, [root]: null,
    [`${root}/来源`]: null, [`${root}/已有`]: null, [`${root}/新类`]: null,
    [`${root}/来源/A`]: null, [`${root}/来源/A/Season 1`]: null,
    [`${root}/来源/A/Season 1/1.strm`]: 'stream-a',
    [`${root}/来源/A/Season 1/2.strm`]: 'stream-b',
    [`${root}/来源/A/poster.jpg`]: 'poster',
    [`${root}/来源/B`]: null, [`${root}/来源/B/B.STRM`]: 'stream-c',
    [`${root}/已有/A`]: null, [`${root}/已有/A/Season 1`]: null,
    [`${root}/已有/A/Season 1/1.strm`]: 'stream-a',
    [`${root}/已有/A/Season 1/2.strm`]: 'other-id',
    [`${root}/已有/A/poster.jpg`]: 'other poster',
  }))
  const mutations = []
  const olJson = async (route, body) => {
    const { path, dir, names, src_dir: src, dst_dir: dst } = body
    if (route.endsWith('/list')) {
      if (files.get(path) !== null) return { json: { code: 404, message: '找不到目录' } }
      const prefix = path === '/' ? '/' : `${path}/`
      const content = [...files].filter(([key]) => key !== path && key.startsWith(prefix) && !key.slice(prefix.length).includes('/'))
        .map(([key, value]) => ({ name: key.slice(prefix.length), is_dir: value === null, size: value?.length ?? 0, modified: value }))
      return { json: { code: 200, data: { content } } }
    }
    mutations.push([route, body])
    if (route.endsWith('/mkdir')) files.set(path, null)
    if (route.endsWith('/copy')) for (const name of names) files.set(`${dst}/${name}`, files.get(`${src}/${name}`))
    if (route.endsWith('/remove')) {
      assert.equal(path, undefined)
      assert.ok(dir)
      for (const name of names) files.delete(`${dir}/${name}`)
    }
    return { json: { code: 200 } }
  }
  registerEmbyCategories({
    get: (path, handler) => routes.set(`GET ${path}`, handler),
    post: (path, handler) => routes.set(`POST ${path}`, handler),
  }, { olJson, rootPath: async () => root, readStrm: async (path) => files.get(path),
    fail: (res, error, code = 502) => res.json({ code, message: error.message }) })
  const invoke = async (route, req) => {
    let result
    await routes.get(route)(req, { json: (data) => { result = data } })
    return result
  }
  return {
    files, mutations, root,
    folders: (path) => invoke(`GET ${prefix}/folders`, { query: { path } }),
    matches: (source) => invoke(`GET ${prefix}/matches`, { query: { source } }),
    apply: (body) => invoke(`POST ${prefix}`, { body }),
  }
}

test('浏览目录，按作品相对路径发现已有分类和部分匹配', async () => {
  const { folders, matches } = fixture()
  assert.deepEqual((await folders('来源')).data.folders, ['A', 'B'])
  const { data } = await matches('来源/A')
  assert.equal(data.total, 2)
  assert.deepEqual(data.matches.map(({ target, count }) => ({ target, count })), [{ target: '已有', count: 1 }])
})

test('浏览左栏仅返回当前目录的 STRM 文件，不含海报或下级文件', async () => {
  const { folders } = fixture()
  const { data } = await folders('来源/A')
  assert.deepEqual(data.folders, ['Season 1'])
  assert.deepEqual(data.strmFiles, [])
  assert.deepEqual((await folders('来源/A/Season 1')).data.strmFiles, ['1.strm', '2.strm'])
  assert.deepEqual((await folders('来源/B')).data.strmFiles, ['B.STRM'])
})

test('批量复制保留作品的子目录，只复制 STRM，不覆盖同名文件', async () => {
  const { apply, root, files } = fixture()
  const { data } = await apply({ sources: ['来源/A', '来源/B'], targets: ['已有', '新类', '来源'] })
  assert.deepEqual(data, { copied: 4, removed: 0, skipped: 2, pending: 0, errors: [] })
  assert.equal(files.get(`${root}/新类/A/Season 1/2.strm`), 'stream-b')
  assert.equal(files.get(`${root}/已有/A/Season 1/2.strm`), 'other-id')
  assert.equal(files.get(`${root}/已有/B/B.STRM`), 'stream-c')
  assert.equal(files.get(`${root}/新类/B/B.STRM`), 'stream-c')
  assert.equal(files.has(`${root}/新类/A/poster.jpg`), false)
})

test('删除仅影响已确认的目标 STRM，保留原件和其他文件', async () => {
  const { apply, matches, root, files } = fixture()
  const { data: { matches: removals } } = await matches('来源/A')
  const { data } = await apply({ sources: ['来源/A'], targets: [], removals })
  assert.equal(data.removed, 1)
  assert.equal(files.has(`${root}/已有/A/Season 1/1.strm`), false)
  assert.equal(files.has(`${root}/来源/A/Season 1/1.strm`), true)
  assert.equal(files.has(`${root}/已有/A/Season 1/2.strm`), true)
  assert.equal(files.has(`${root}/已有/A/poster.jpg`), true)
})

test('拒绝越界路径和批量删除；目标文件变更后必须重新确认', async () => {
  const { apply, matches, root, files, mutations } = fixture()
  const { data: { matches: removals } } = await matches('来源/A')
  assert.equal((await apply({ sources: ['来源/../A'], targets: ['已有'] })).code, 400)
  assert.equal((await apply({ sources: ['来源/A'], targets: ['../已有'] })).code, 400)
  assert.equal((await apply({ sources: ['来源/A', '来源/B'], targets: [], removals })).code, 400)
  files.set(`${root}/已有/A/Season 1/1.strm`, 'stream-z')
  const { data } = await apply({ sources: ['来源/A'], targets: [], removals })
  assert.match(data.errors[0], /重新查看并确认/)
  assert.equal(mutations.length, 0)
})
