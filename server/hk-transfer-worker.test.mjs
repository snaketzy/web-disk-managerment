import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createFeralSftpReader } from './dmit-feral-sftp.mjs'
import { createHkTransferWorker, createOpenListAdapter } from './hk-transfer-worker.mjs'

const TOKEN = 'test-worker-token'
const sha256 = text => createHash('sha256').update(text).digest('hex')
const deferred = () => Promise.withResolvers()
const file = (text, changes = {}) => ({
  kind: 'file', text, size: Buffer.byteLength(text), sha256: sha256(text), revision: 'v1', ...changes,
})
const directory = (changes = {}) => ({ kind: 'directory', revision: 'v1', ...changes })
const job = (changes = {}) => ({
  id: 'job-1', mode: 'copy', src_dir: '/drive', dst_dir: '/aliyun-hk', names: ['a'], ...changes,
})

function synthetic(records) {
  const entries = new Map(Object.entries(records).map(([path, entry]) => [path, { identity: `id:${path}`, ...entry }]))
  const calls = { opens: [], deletes: [], pages: [] }
  const adapter = {
    async stat(path) {
      return entries.get(path)
    },
    async list(path, { page, pageSize }) {
      calls.pages.push({ path, page })
      const children = [...entries.keys()].filter(key => key.startsWith(`${path}/`))
        .map(key => key.slice(path.length + 1)).filter(name => !name.includes('/'))
      const offset = (page - 1) * pageSize
      return { names: children.slice(offset, offset + pageSize), more: children.length > offset + pageSize }
    },
    async open(path) {
      calls.opens.push(path)
      return Readable.from([Buffer.from(entries.get(path).text)])
    },
    async supportsExactDelete() {
      return true
    },
    async deleteExact(root, expected) {
      calls.deletes.push({ root, expected })
      const members = [...entries.keys()].filter(path => path === root || path.startsWith(`${root}/`))
      if (members.length !== expected.length || !expected.every(({ path, identity, revision }) =>
        entries.get(path)?.identity === identity && entries.get(path)?.revision === revision)) return false
      for (const path of members) entries.delete(path)
      return true
    },
  }
  return { entries, calls, adapter }
}

function closeAfter(t, server) {
  t.after(() => {
    server.closeAllConnections()
    return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  })
}

async function fixture(t, adapter, limits, targetMount, feralReader) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'hk-worker-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, 'target')
  const stage = join(root, 'stage')
  await mkdir(target)
  await mkdir(stage, { mode: 0o700 })
  const worker = createHkTransferWorker({ token: TOKEN, targetRoot: target, stagingRoot: stage, adapter, limits, targetMount, feralReader })
  await once(worker.listen(0), 'listening')
  closeAfter(t, worker.server)
  assert.equal(worker.server.address().address, '127.0.0.1')
  const origin = `http://127.0.0.1:${worker.server.address().port}`
  async function request(path, body, token = TOKEN) {
    const response = await fetch(`${origin}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(2000),
    })
    return { status: response.status, ...(await response.json()) }
  }
  async function finished(id = 'job-1') {
    for (let attempt = 0; attempt < 200; attempt++) {
      const response = await request(`/jobs/${id}`)
      assert.equal(response.status, 200)
      if (response.data.state !== 'running') return response.data
      await delay(10)
    }
    assert.fail(`Job ${id} never reached a terminal state`)
  }
  return { root, target, stage, request, finished }
}

test('DMIT worker publishes only under the DMIT mount', async t => {
  const { adapter } = synthetic({ '/drive/a': file('alpha') })
  const { request, finished, target } = await fixture(t, adapter, undefined, '/dmit')
  assert.equal((await request('/jobs', job())).status, 400)
  assert.equal((await request('/jobs', job({ dst_dir: '/dmit-backup' }))).status, 400)
  assert.equal((await request('/jobs', job({ dst_dir: '/dmit' }))).code, 200)
  assert.equal((await finished()).state, 'done')
  assert.equal(await readFile(join(target, 'a'), 'utf8'), 'alpha')
})

test('DMIT uses native SFTP only for Feral copy data and never falls back on native failure', async t => {
  const { adapter, calls } = synthetic({
    '/feral/a': file('alpha'),
    '/feral/b': file('beta'),
    '/feral-old/c': file('gamma'),
  })
  const reads = []
  const native = (path, { signal }) => {
    assert.ok(signal instanceof AbortSignal)
    reads.push(path)
    if (path.endsWith('/b')) throw new Error('private diagnostic')
    return Readable.from([Buffer.from('alpha')])
  }
  const { request, finished, target } = await fixture(t, adapter, undefined, '/dmit', native)
  const copy = (id, src_dir, name) => request('/jobs', job({ id, src_dir, dst_dir: '/dmit', names: [name] }))
  assert.equal((await copy('native', '/feral', 'a')).code, 200)
  assert.equal((await finished('native')).state, 'done')
  assert.equal(await readFile(join(target, 'a'), 'utf8'), 'alpha')
  assert.equal((await copy('failed', '/feral', 'b')).code, 200)
  assert.match((await finished('failed')).message, /Native Feral SFTP/)
  await assert.rejects(lstat(join(target, 'b')), { code: 'ENOENT' })
  assert.equal((await copy('other', '/feral-old', 'c')).code, 200)
  assert.equal((await finished('other')).state, 'done')
  assert.deepEqual(reads, ['/feral/a', '/feral/b'])
  assert.deepEqual(calls.opens, ['/feral-old/c'])
})

test('native Feral reader constrains the endpoint and rejects a failing subprocess after its output', async () => {
  const signal = new AbortController().signal
  const entry = { size: 4 }
  const open = createFeralSftpReader({
    root: '/source/data', credentialsDirectory: '/run/credentials', knownHostsHome: '/etc/host-pins',
    run(binary, args, options) {
      assert.equal(binary, '/usr/bin/python3')
      assert.ok(args[0].endsWith('/wdm-dmit-feral-parallel.py'))
      assert.deepEqual(args.slice(1), [
        '/etc/host-pins/.ssh/known_hosts', '/run/credentials/feral-curl', '/source/data/a #.txt', '4',
      ])
      assert.equal(options.signal, signal)
      return spawn(process.execPath, ['-e', 'process.stdout.write("test", () => process.exit(2))'], options)
    },
  })
  for (const path of ['/feral', '/feral/../a', '/feral-old/a']) {
    assert.throws(() => open(path, { signal, entry }), /Invalid Feral source path/)
  }
  assert.throws(() => open('/feral/a', { signal, entry: { size: -1 } }), /Invalid Feral source size/)
  const chunks = []
  await assert.rejects(async () => {
    for await (const chunk of open('/feral/a #.txt', { signal, entry })) chunks.push(chunk)
  }, /Native Feral SFTP read failed/)
  assert.equal(Buffer.concat(chunks).toString(), 'test')
})

test('copies a paginated directory and empty directory without deleting anything', async t => {
  const { adapter, calls } = synthetic({
    '/drive/folder': directory(), '/drive/folder/a': file('alpha'), '/drive/folder/b': file('beta'),
    '/drive/folder/empty': directory(),
  })
  const { request, finished, target, stage } = await fixture(t, adapter, { pageSize: 1 })
  await mkdir(join(target, 'nested'))
  assert.equal((await request('/jobs', job({ names: ['folder'], dst_dir: '/aliyun-hk/nested' }))).code, 200)
  const result = await finished()
  assert.equal(result.state, 'done', result.message)
  assert.equal(result.published, true)
  assert.equal(result.cancelable, false)
  assert.equal(result.processedBytes, 9)
  assert.equal(result.totalBytes, 9)
  assert.deepEqual(result.files, ['folder', 'folder/a', 'folder/b', 'folder/empty'].map(name => `/aliyun-hk/nested/${name}`))
  assert.equal(await readFile(join(target, 'nested/folder/a'), 'utf8'), 'alpha')
  assert.equal(await readFile(join(target, 'nested/folder/b'), 'utf8'), 'beta')
  assert.ok((await lstat(join(target, 'nested/folder/empty'))).isDirectory())
  assert.equal(calls.pages.filter(({ path }) => path === '/drive/folder').length, 3)
  assert.deepEqual(calls.deletes, [])
  assert.deepEqual(await readdir(stage), [])
})

test('rejects invalid destinations, source paths, names and root moves', async t => {
  const { adapter, calls } = synthetic({ '/drive/a': file('alpha') })
  const { request } = await fixture(t, adapter)
  for (const fields of [
    { dst_dir: '/aliyun-hk-other' }, { dst_dir: '/aliyun-hk/../elsewhere' },
    { dst_dir: '/aliyun-hk//nested' }, { dst_dir: '/aliyun-hk/' },
    { src_dir: 'http://untrusted.invalid' }, { src_dir: '/drive/%2e%2e' },
    { names: ['a', 'a'] }, { names: ['../a'] }, { names: ['a\\b'] },
    { mode: 'move', src_dir: '/' }, { url: 'http://127.0.0.1/' },
  ]) assert.equal((await request('/jobs', job(fields))).status, 400, JSON.stringify(fields))
  assert.deepEqual(calls.opens, [])
})

test('rejects target ancestors and source symlinks as well as preexisting targets', async t => {
  const { adapter, calls } = synthetic({ '/drive/a': file('alpha'), '/drive/link': { kind: 'symlink' } })
  const { root, target, request, finished } = await fixture(t, adapter)
  const outside = join(root, 'outside')
  await mkdir(outside)
  await symlink(outside, join(target, 'via-link'))
  await writeFile(join(target, 'a'), 'preserve me')
  await symlink(join(outside, 'a'), join(target, 'dangling'))
  for (const input of [
    job(), job({ id: 'ancestor', dst_dir: '/aliyun-hk/via-link' }),
    job({ id: 'dangling', names: ['dangling'] }), job({ id: 'source-link', names: ['link'] }),
  ]) {
    assert.equal((await request('/jobs', input)).status, 200)
    const result = await finished(input.id)
    assert.equal(result.state, 'error')
    assert.equal(result.published, undefined)
    assert.equal(result.reason, { 'job-1': 'destination_exists', ancestor: 'publish_failed',
      dangling: 'destination_exists', 'source-link': 'source_unavailable' }[input.id])
  }
  assert.equal(await readFile(join(target, 'a'), 'utf8'), 'preserve me')
  assert.deepEqual(await readdir(outside), [])
  assert.deepEqual(calls.opens, [])
})

test('rolls back its own outputs when a target appears after preflight without overwriting it', async t => {
  const { adapter, calls } = synthetic({ '/drive/a': file('alpha'), '/drive/b': file('beta') })
  const { target, request, finished } = await fixture(t, adapter)
  const open = adapter.open
  adapter.open = async path => {
    if (path === '/drive/b') await writeFile(join(target, 'b'), 'late collision', { flag: 'wx' })
    return open(path)
  }
  await request('/jobs', job({ mode: 'move', names: ['a', 'b'] }))
  const result = await finished()
  assert.equal(result.state, 'error')
  assert.equal(result.reason, 'destination_exists')
  assert.equal(result.published, undefined)
  assert.deepEqual(await readdir(target), ['b'])
  assert.equal(await readFile(join(target, 'b'), 'utf8'), 'late collision')
  assert.deepEqual(calls.deletes, [])
})

test('checksum failure in a batch publishes nothing and deletes nothing', async t => {
  const { adapter, calls, entries } = synthetic({
    '/drive/a': file('alpha'), '/drive/b': file('beta', { sha1: createHash('sha1').update('oops').digest('hex') }),
  })
  const { request, finished, target, stage } = await fixture(t, adapter)
  await request('/jobs', job({ mode: 'move', names: ['a', 'b'] }))
  const result = await finished()
  assert.equal(result.state, 'error')
  assert.match(result.message, /checksum verification/)
  assert.equal(result.reason, 'checksum_failed')
  assert.equal(result.published, undefined)
  assert.deepEqual(await readdir(target), [])
  assert.deepEqual(await readdir(stage), [])
  assert.equal(entries.size, 2)
  assert.deepEqual(calls.deletes, [])
})

test('source revision or subtree changes prevent any deletion and report published targets', async t => {
  const { adapter, calls, entries } = synthetic({
    '/drive/a': file('alpha'), '/drive/folder': directory(), '/drive/folder/b': file('beta'),
  })
  const open = adapter.open
  adapter.open = async path => {
    const stream = await open(path)
    if (path === '/drive/folder/b') {
      entries.get('/drive/a').revision = 'v2'
      entries.set('/drive/folder/new', file('new arrival', { identity: 'id:new' }))
    }
    return stream
  }
  const { request, finished, target } = await fixture(t, adapter)
  await request('/jobs', job({ mode: 'move', names: ['a', 'folder'] }))
  const result = await finished()
  assert.equal(result.state, 'error')
  assert.match(result.message, /Source changed/)
  assert.equal(result.reason, 'source_changed')
  assert.equal(result.published, true)
  assert.deepEqual(result.undeleted, ['/drive/a', '/drive/folder'])
  assert.deepEqual(calls.deletes, [])
  assert.equal(await readFile(join(target, 'folder/b'), 'utf8'), 'beta')
})

test('moves exact revisions and reports only unconfirmed source paths on deletion failure', async t => {
  const { adapter, entries, calls } = synthetic({
    '/drive/folder': directory(), '/drive/folder/b': file('beta'), '/drive/a': file('alpha'), '/drive/c': file('gamma'),
  })
  const started = deferred()
  const release = deferred()
  t.after(() => release.resolve())
  const remove = adapter.deleteExact
  adapter.deleteExact = async (path, manifest, options) => {
    assert.ok(options.signal instanceof AbortSignal)
    if (path === '/drive/folder') {
      started.resolve()
      await release.promise
    }
    if (path === '/drive/a') entries.get(path).revision = 'v2'
    if (path === '/drive/c') throw new Error('provider could not confirm')
    return remove(path, manifest)
  }
  const { request, finished, target } = await fixture(t, adapter)
  await request('/jobs', job({ mode: 'move', names: ['folder', 'a', 'c'] }))
  await Promise.race([started.promise, delay(2000, undefined, { ref: false }).then(() => assert.fail('Deletion did not start'))])
  try {
    const { data } = await request('/jobs/job-1')
    assert.equal(data.state, 'running')
    assert.equal(data.published, true)
    assert.equal(data.cancelable, false)
    assert.equal((await request('/jobs/job-1/cancel', {})).status, 409)
    assert.equal(await readFile(join(target, 'folder/b'), 'utf8'), 'beta')
  } finally {
    release.resolve()
  }
  const result = await finished()
  assert.equal(result.state, 'error')
  assert.equal(result.reason, 'source_remove_failed')
  assert.equal(result.published, true)
  assert.deepEqual(result.undeleted, ['/drive/a', '/drive/c'])
  assert.deepEqual(calls.deletes[0].expected.map(({ path, identity, revision }) => ({ path, identity, revision })), [
    { path: '/drive/folder', identity: 'id:/drive/folder', revision: 'v1' },
    { path: '/drive/folder/b', identity: 'id:/drive/folder/b', revision: 'v1' },
  ])
  assert.deepEqual([...entries.keys()], ['/drive/a', '/drive/c'])
  assert.equal(await readFile(join(target, 'a'), 'utf8'), 'alpha')
  assert.equal(await readFile(join(target, 'c'), 'utf8'), 'gamma')
})

test('refuses moves without exact deletion support or when selection is a mount root', async t => {
  const { adapter, calls } = synthetic({ '/drive/a': file('alpha'), '/drive/mount': directory({ isRoot: true }) })
  adapter.supportsExactDelete = async path => path !== '/drive/a'
  const { request, finished } = await fixture(t, adapter)
  await request('/jobs', job({ mode: 'move' }))
  assert.equal((await finished()).reason, 'move_unsupported')
  await request('/jobs', job({ id: 'mount', mode: 'move', names: ['mount'] }))
  assert.match((await finished('mount')).message, /mount root/)
  assert.deepEqual(calls.opens, [])
  assert.deepEqual(calls.deletes, [])
})

test('requires authentication, deduplicates job IDs and cancels a running download', async t => {
  const { adapter, calls } = synthetic({ '/drive/a': file('alpha') })
  const streaming = deferred()
  adapter.open = async path => {
    calls.opens.push(path)
    streaming.resolve()
    return new Readable({ read() {} })
  }
  const { request, finished, target, stage } = await fixture(t, adapter)
  assert.equal((await request('/jobs', job(), 'incorrect')).status, 401)
  const first = await request('/jobs', job())
  assert.equal(first.data.cancelable, true)
  await streaming.promise
  assert.equal((await request('/jobs', job())).data.id, first.data.id)
  assert.equal((await request('/jobs', job({ mode: 'move' }))).status, 409)
  assert.equal((await request('/jobs', job({ id: 'another' }))).status, 503)
  assert.equal((await request('/jobs/job-1/cancel', {})).data.cancelable, false)
  assert.equal((await finished()).state, 'canceled')
  assert.equal((await request('/jobs/job-1/cancel', {})).data.state, 'canceled')
  assert.equal((await request('/jobs', job())).data.state, 'canceled')
  assert.deepEqual(calls.opens, ['/drive/a'])
  assert.deepEqual(calls.deletes, [])
  assert.deepEqual(await readdir(target), [])
  assert.deepEqual(await readdir(stage), [])
})

test('enforces tree depth, pagination, entry, byte and time budgets', async t => {
  for (const [limits, message, stall] of [
    [{ depth: 1 }, /depth/], [{ pageSize: 1, pages: 1 }, /pagination/],
    [{ entries: 2 }, /entry/], [{ bytes: 4 }, /byte limit/],
    [{ timeoutMs: 50 }, /deadline/, true],
  ]) {
    await t.test(JSON.stringify(limits), async sub => {
      const { adapter, calls } = synthetic({ '/drive/folder': directory(), '/drive/folder/a': file('alpha'),
        '/drive/folder/b': file('beta') })
      if (stall) adapter.open = async () => new Readable({ read() {} })
      const { request, finished, target, stage } = await fixture(sub, adapter, limits)
      await request('/jobs', job({ names: ['folder'] }))
      const result = await finished()
      assert.equal(result.state, 'error')
      assert.match(result.message, message)
      assert.equal(result.reason, stall ? 'deadline_exceeded' : 'source_unavailable')
      assert.deepEqual(calls.deletes, [])
      assert.deepEqual(await readdir(target), [])
      assert.deepEqual(await readdir(stage), [])
    })
  }
})

test('production adapter is loopback and allowlisted, ignores raw URLs, and refuses redirects or moves', async t => {
  const requests = []
  const upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined
    requests.push({ route: req.url, token: req.headers.authorization, body })
    if (req.url === '/api/fs/get') {
      const text = 'alpha'
      const name = body.path.split('/').at(-1)
      res.end(JSON.stringify({ code: 200, data: {
        name, is_dir: body.path === '/drive', size: text.length,
        hashinfo: { SHA1: createHash('sha1').update(text).digest('hex') },
        raw_url: `${origin}/must-not-fetch`, sign: 'safe+sign',
      } }))
    } else if (req.url === '/p/drive/a?sign=safe%2Bsign') {
      res.end('alpha')
    } else if (req.url === '/p/drive/redirect?sign=safe%2Bsign') {
      res.writeHead(302, { Location: `${origin}/must-not-fetch` }).end()
    } else {
      res.writeHead(404).end()
    }
  })
  await once(upstream.listen(0, '127.0.0.1'), 'listening')
  closeAfter(t, upstream)
  const origin = `http://127.0.0.1:${upstream.address().port}`
  const config = { origin, token: 'local-openlist', sourceRoots: ['/drive'] }
  for (const invalid of [
    { origin: 'http://192.0.2.1:5244' }, { origin: `${origin}/api` }, { origin: `${origin}/?x=1` },
    { sourceRoots: [] }, { sourceRoots: ['/'] }, { sourceRoots: ['/aliyun-hk'] },
  ]) assert.throws(() => createOpenListAdapter({ ...config, ...invalid }))
  const { request, finished, target } = await fixture(t, createOpenListAdapter(config))
  for (const input of [
    job({ id: 'deny', src_dir: '/drive-lookalike' }),
    job({ id: 'move', mode: 'move' }),
  ]) {
    await request('/jobs', input)
    const failed = await finished(input.id)
    assert.equal(failed.state, 'error')
    assert.equal(failed.reason, input.mode === 'move' ? 'move_unsupported' : 'source_unavailable')
    assert.deepEqual(requests, [])
  }
  await request('/jobs', job())
  const copied = await finished()
  assert.equal(copied.state, 'done', copied.message)
  assert.equal(await readFile(join(target, 'a'), 'utf8'), 'alpha')
  await request('/jobs', job({ id: 'redirect', names: ['redirect'] }))
  const redirect = await finished('redirect')
  assert.equal(redirect.state, 'error')
  assert.equal(redirect.reason, 'source_unavailable')
  assert.deepEqual(await readdir(target), ['a'])
  assert.ok(requests.every(({ token }) => token === config.token))
  assert.equal(requests.some(({ route }) => route === '/must-not-fetch'), false)
})
