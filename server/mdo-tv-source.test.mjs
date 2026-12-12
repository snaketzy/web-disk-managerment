import assert from 'node:assert/strict'
import test from 'node:test'
import { createTvSource, readTvOpenApiPage } from './mdo-tv-source.mjs'

const TV = '/123pan/tv'
const ETAG = '0123456789ABCDEF0123456789ABCDEF'

function file(filename, fileId, parentFileId, overrides = {}) {
  return { filename, fileId, parentFileId, type: 0, size: 23, etag: ETAG, trashed: 0, ...overrides }
}

function dir(filename, fileId, parentFileId) {
  return file(filename, fileId, parentFileId, { type: 1, size: 0, etag: '' })
}

function page(...items) {
  return { items, nextCursor: null }
}

function makeSource(readPage, rootFolderId = 0) {
  return createTvSource({ rootFolderId, readPage })
}

test('v2 adapter reads every page via file IDs and carries same-item evidence', async () => {
  const mountId = '90071992547409910'
  const cursorId = '90071992547410019'
  const fileId = '90071992547410020'
  const episode = file('ep101.mkv', undefined, undefined, {
    fileID: fileId, parentFileID: 11, size: '90071992547413333', updateAt: '2026-12-08 08:01:02+0800',
  })
  const calls = []
  async function read(path, init, message) {
    const url = new URL(path, 'https://example.test')
    assert.equal(url.pathname, '/api/v2/file/list')
    assert.equal(url.searchParams.get('limit'), '100')
    assert.deepEqual(init, { method: 'GET', headers: { Platform: 'open_platform', Authorization: 'Bearer test' } })
    assert.ok(message)
    const id = url.searchParams.get('parentFileId')
    const cursor = url.searchParams.get('lastFileId')
    calls.push([id, cursor])
    if (id === mountId) return { fileList: [dir('other', 9, mountId), dir('tv', 10, mountId)], lastFileId: -1 }
    if (id === '10') return { fileList: [dir('Show', 11, 10)], lastFileId: '-1' }
    assert.equal(id, '11')
    if (cursor === null) {
      const rows = Array.from({ length: 100 }, (_, i) => file(`ep${i + 1}.mkv`, String(BigInt(cursorId) - 99n + BigInt(i)), 11))
      return { fileList: rows, lastFileId: cursorId }
    }
    assert.equal(cursor, cursorId)
    return { fileList: [episode, file('ep101.mkv', '90071992547410021', 11, { trashed: 1 })], lastFileId: -1 }
  }
  const source = makeSource(args => readTvOpenApiPage({ read, token: 'test', ...args }), mountId)
  const [rows, again] = await Promise.all([source.listDirectory(`${TV}/Show`), source.listDirectory(`${TV}/Show/`)])
  assert.equal(rows.length, 101)
  assert.deepEqual(rows, again)
  assert.deepEqual(rows.at(-1), {
    path: `${TV}/Show/ep101.mkv`, name: 'ep101.mkv', isDirectory: false,
    byteSize: '90071992547413333', modifiedAt: '2026-12-08T00:01:02.000Z',
    md5: ETAG.toLowerCase(), fileId,
  })
  rows[0].fileId = '1'
  assert.equal((await source.listDirectory(`${TV}/Show`))[0].fileId, again[0].fileId)
  assert.deepEqual(calls, [[mountId, null], ['10', null], ['11', null], ['11', cursorId]])
})

test('a new source re-reads an unchanged path and sees a replacement object ID', async () => {
  let id = 30
  const read = ({ parentId }) => parentId === '0' ? page(dir('tv', 10, 0)) : page(file('ep.mkv', id, 10))
  const [prior] = await makeSource(read).listDirectory(TV)
  id = 31
  const [current] = await makeSource(read).listDirectory(TV)
  assert.equal(prior.fileId, '30')
  assert.deepEqual(current, { ...prior, fileId: '31' })
})

test('missing and file-replaced paths require a completed parent, even if seen on page one', async () => {
  const failed = new Error('upstream 429')
  let fail = true
  const cursors = []
  const source = makeSource(({ parentId, cursor }) => {
    assert.equal(parentId, '0')
    cursors.push(cursor)
    if (cursor === null) return { items: [file('tv', 12, 0)], nextCursor: '12' }
    if (fail) throw failed
    return page(dir('other', 13, 0))
  })
  await assert.rejects(source.listDirectory(TV), error => error === failed)
  fail = false
  assert.deepEqual(await source.listDirectory(`${TV}/Show`), [])
  assert.deepEqual(cursors, [null, '12', null, '12'])
  const missing = makeSource(({ parentId }) => parentId === '0' ? page(dir('tv', 10, 0)) : page())
  assert.deepEqual(await missing.listDirectory(`${TV}/Show`), [])
})

test('incomplete, duplicated, or mixed pages fail the entire directory', async () => {
  const first = file('one.mkv', 20, 10)
  for (const [lastPage, expected] of [
    [{ items: [file('two.mkv', 21, 10)], nextCursor: '020' }, /cursor did not advance/],
    [{ items: [file('two.mkv', 21, 10)], nextCursor: '19' }, /cursor did not advance/],
    [{ items: [], nextCursor: '21' }, /cursor did not advance/],
    [{ items: [] }, /Invalid 123 OpenAPI nextCursor/],
    [page(first), /Duplicate.*ID/],
    [page(file('one.mkv', 21, 10)), /Duplicate.*name/],
    [page(file('two.mkv', 21, 99)), /different or unknown parent/],
    [page(file('two.mkv', 21, undefined)), /different or unknown parent/],
  ]) {
    const source = makeSource(({ parentId, cursor }) => {
      if (parentId === '0') return page(dir('tv', 10, 0))
      return cursor === null ? { items: [first], nextCursor: '20' } : lastPage
    })
    await assert.rejects(source.listDirectory(TV), expected)
  }
})

test('unsafe numeric IDs, sizes and cursors are rejected; unknown evidence stays null', async () => {
  const unsafe = JSON.parse('9007199254740993')
  const withRow = row => makeSource(({ parentId }) => parentId === '0' ? page(dir('tv', 10, 0)) : page(row))
  await assert.rejects(withRow(file('a', unsafe, 10)).listDirectory(TV), /Unsafe.*fileId/)
  await assert.rejects(withRow(file('a', 20, 10, { size: unsafe })).listDirectory(TV), /Unsafe.*size/)
  const [unknown] = await withRow(file('a', null, 10, {
    size: null, etag: 'not-md5', createAt: '2026-12-08T00:01:02Z',
  })).listDirectory(TV)
  assert.deepEqual(unknown, {
    path: `${TV}/a`, name: 'a', isDirectory: false, byteSize: null, modifiedAt: null, md5: null, fileId: null,
  })
  await assert.rejects(withRow(dir('Show', null, 10)).listDirectory(`${TV}/Show`), /no usable ID/)
  for (const lastFileId of [undefined, null, 0, unsafe]) {
    const read = async () => ({ fileList: [], lastFileId })
    await assert.rejects(readTvOpenApiPage({ read, token: 'test', parentId: 0, cursor: null }), /lastFileId/)
  }
})

test('modification time is UTC ISO Z only, without guessing a timezone', async () => {
  const timestamps = ['2026-12-08T01:02:03.123-03:30', '2026-12-08 08:00:00', '2026-02-31T00:00:00Z']
  const source = makeSource(({ parentId }) => parentId === '0' ? page(dir('tv', 10, 0))
    : page(...timestamps.map((updateAt, i) => file(`ep${i}`, i + 20, 10, { updateAt }))))
  assert.deepEqual((await source.listDirectory(TV)).map(row => row.modifiedAt), [
    '2026-12-08T04:32:03.123Z', null, null,
  ])
})

test('scope and traversal are rejected before calling upstream', async () => {
  const source = makeSource(() => assert.fail('unexpected directory read'))
  for (const path of ['/123pan', '/123pan/tvx', `${TV}/../other`, `${TV}/./a`, `${TV}//a`, `${TV}/a\\b`, `${TV}//`]) {
    await assert.rejects(source.listDirectory(path), /outside|Invalid TV directory path/)
  }
})

test('ever-advancing cursors are bounded to 1000 pages', async () => {
  let reads = 0
  const source = makeSource(({ parentId }) => {
    if (parentId === '0') return page(dir('tv', 10, 0))
    const id = ++reads + 10
    return { items: [file(`ep${id}`, id, 10)], nextCursor: String(id) }
  })
  await assert.rejects(source.listDirectory(TV), /page limit exceeded/)
  assert.equal(reads, 1000)
})
