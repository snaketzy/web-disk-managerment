import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, open, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createHkFileShareHandler, isHkShareFilePath, issueHkFileShare, openHkShareFile } from './hk-file-share.mjs'

const secret = 'cd'.repeat(32)
const publicOrigin = 'https://downloads.example.test:8443'
const name = '測試片段.mp4'
const text = '0123456789'
const now = 1_800_000_000

async function fixture(t, site = 'hk') {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'wdm-hk-share-'))
  const diskPath = join(root, name)
  await writeFile(diskPath, text)
  const info = await stat(diskPath)
  let time = now
  let opens = 0
  const issue = (changes = {}) => issueHkFileShare({
    secret, publicOrigin, site, path: `/${site === 'dmit' ? 'dmit' : 'aliyun-hk'}/${name}`,
    size: info.size, modified: info.mtime.toISOString(),
    clock: () => now, ...changes,
  })
  const handler = createHkFileShareHandler({
    secret, root, site, clock: () => time,
    openFile: async (base, parts) => {
      opens++
      return process.platform === 'linux' ? openHkShareFile(base, parts) : open(join(base, ...parts), 'r')
    },
  })
  const server = createServer(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    await rm(root, { recursive: true, force: true })
  })
  const request = (url, options) => fetch(`http://127.0.0.1:${server.address().port}${new URL(url).pathname}`, options)
  return { issue, request, root, diskPath, opens: () => opens, expire: () => { time = now + 86400 } }
}

test('only canonical Hong Kong file paths can be signed', () => {
  assert.ok(isHkShareFilePath(`/aliyun-hk/nested/${name}`))
  for (const path of ['/aliyun-hk', '/aliyun-hk/', '/aliyun-hk//a', '/aliyun-hk/.wdm-health/a',
    '/aliyun-hk-backup/a', '/cos/a', '/aliyun-hk/../a', '/aliyun-hk/nested\\a', '/aliyun-hk/a\nb']) {
    assert.equal(isHkShareFilePath(path), false, path)
  }
})

test('DMIT serves its own files and rejects Hong Kong URLs on both routes', async (t) => {
  const dmit = await fixture(t, 'dmit')
  const hk = await fixture(t)
  assert.ok(isHkShareFilePath(`/dmit/nested/${name}`, 'dmit'))
  for (const path of ['/dmit', '/dmit-backup/a', '/dmit/../a', '/dmit/.wdm-private/a', `/aliyun-hk/${name}`]) {
    assert.equal(isHkShareFilePath(path, 'dmit'), false, path)
  }
  const { url } = dmit.issue()
  assert.equal(new URL(url).pathname.startsWith('/dmit-share/'), true)
  const range = await dmit.request(url, { headers: { Range: 'bytes=2-4' } })
  assert.equal(range.status, 206)
  assert.equal(await range.text(), '234')
  const hkUrl = hk.issue().url
  assert.equal((await dmit.request(hkUrl)).status, 404)
  assert.equal((await dmit.request(hkUrl.replace('/hk-share/', '/dmit-share/'))).status, 404)
  assert.equal((await hk.request(url.replace('/dmit-share/', '/hk-share/'))).status, 404)
  assert.equal(dmit.opens(), 1)
  assert.equal(hk.opens(), 0)
})

test('signed URL streams an attachment for 24 hours without login', async (t) => {
  const f = await fixture(t)
  const link = f.issue()
  assert.equal(new URL(link.url).origin, publicOrigin)
  assert.equal(Date.parse(link.expiresAt), (now + 86400) * 1000)
  const r = await f.request(link.url)
  assert.equal(r.status, 200)
  assert.equal(await r.text(), text)
  assert.equal(r.headers.get('content-disposition'), `attachment; filename*=UTF-8''${encodeURIComponent(name)}`)
  assert.equal(r.headers.get('cache-control'), 'private, no-store')
})

test('HEAD, ranges, and invalid ranges do not stream unintended bytes', async (t) => {
  const f = await fixture(t)
  const { url } = f.issue()
  const head = await f.request(url, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), '10')
  assert.equal(await head.text(), '')
  for (const [range, body, contentRange] of [
    ['bytes=2-4', '234', 'bytes 2-4/10'], ['bytes=-3', '789', 'bytes 7-9/10'], ['bytes=9-', '9', 'bytes 9-9/10'],
  ]) {
    const r = await f.request(url, { headers: { Range: range } })
    assert.equal(r.status, 206)
    assert.equal(r.headers.get('content-range'), contentRange)
    assert.equal(await r.text(), body)
  }
  for (const range of ['bytes=10-', 'bytes=-0', 'bytes=0-1,3-4']) {
    const r = await f.request(url, { headers: { Range: range } })
    assert.equal(r.status, 416)
    assert.equal(r.headers.get('content-range'), 'bytes */10')
  }
})

test('tampered, expired, and unsigned URLs never open a file', async (t) => {
  const f = await fixture(t)
  const { url } = f.issue()
  const tampered = new URL(url)
  tampered.pathname = tampered.pathname.replace(/\.([A-Za-z0-9_-])/, (_, x) => '.' + (x === 'a' ? 'b' : 'a'))
  assert.equal((await f.request(tampered.href)).status, 404)
  assert.equal((await f.request(`${publicOrigin}/hk-share/`)).status, 404)
  assert.equal((await f.request(url, { method: 'POST' })).status, 405)
  f.expire()
  assert.equal((await f.request(url)).status, 404)
  assert.equal(f.opens(), 0)
})

test('a modified file does not satisfy the old signed metadata', async (t) => {
  const f = await fixture(t)
  const { url } = f.issue()
  await writeFile(f.diskPath, `${text} changed`)
  assert.equal((await f.request(url)).status, 404)
})

test('the Linux reader rejects leaf and ancestor symlinks', { skip: process.platform !== 'linux' }, async (t) => {
  const f = await fixture(t)
  await symlink(f.diskPath, join(f.root, 'linked'))
  await symlink(f.root, join(f.root, 'nested'))
  for (const path of ['/aliyun-hk/linked', `/aliyun-hk/nested/${name}`]) {
    assert.equal((await f.request(f.issue({ path }).url)).status, 404)
  }
})
