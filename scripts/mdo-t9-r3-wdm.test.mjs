import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createR3Verifier, dmitOnlyCheck } from './mdo-t9-r3-verifier.mjs'

const script = fileURLToPath(new URL('./mdo-t9-r3-wdm.mjs', import.meta.url))
const snapshotToken = 'fake-r3-snapshot-token'
const strmToken = 'fake-r3-strm-token'
const snapshot = 'http://127.0.0.1:43132/api/internal/mdo/pan123-tv'
const strm = 'http://127.0.0.1:43129/api/internal/mdo/strm/v1/jobs/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'

async function files(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'wdm-r3-wdm-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const accountKey = 'r3-local-fixture'
  const path = '/123pan/tv/Synthetic/E13.mkv'
  const fileId = '42'
  const digest = createHash('sha256').update(JSON.stringify(['1', accountKey, fileId, path, 42])).digest('hex')
  const origin = { sample: 'R3-SMOKE', snapshotVersion: '1', targetKey: 'tv-strm-test' }
  const packet = { ...origin, digest, relativePath: 'series-25/ep-1043.strm',
    records: [{ accountKey, fileId, path, byteSize: 42 }] }
  const approval = { ...origin, accountKey, fileId, seriesId: 25, episodeId: 1043, expectedDigest: digest }
  const write = (name, content) => writeFile(join(root, name), content, { mode: 0o600 })
  await Promise.all([write('snapshot.json', JSON.stringify(packet)), write('approval.json', JSON.stringify(approval)),
    write('snapshot.token', snapshotToken), write('strm.token', strmToken),
    mkdir(join(root, 'state'), { mode: 0o700 }), mkdir(join(root, 'artifacts'), { mode: 0o700 })])
  return { root, packet, write }
}

function run(t, role, root, mode = '--smoke-no-upstream') {
  const child = spawn(process.execPath, [script, role, mode, root], {
    env: {}, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
  const exit = new Promise((resolve, reject) => {
    child.on('error', reject)
    child.on('close', resolve)
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exit
  })
  const ready = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(output)), 4000)
    function onReady() {
      if (!output.includes(`T9_R3_READY role=${role} loopback=1 mode=smoke`)) return
      clearTimeout(timer)
      child.stdout.off('data', onReady)
      resolve()
    }
    child.stdout.on('data', onReady)
    void exit.then(() => { clearTimeout(timer); reject(new Error(output)) }, reject)
    onReady()
  })
  return { ready, exit, stop: () => child.kill('SIGTERM'), switchVersion: () => child.kill('SIGUSR2'),
    output: () => output }
}

const get = (url, token) => fetch(url, {
  headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1500),
})

test('R3-01 starts two isolated endpoints, separates tokens, and closes both on TERM',
  { timeout: 10000 }, async t => {
    const { root } = await files(t)
    const snapshots = run(t, 'snapshot', root)
    await snapshots.ready()
    const worker = run(t, 'strm', root)
    await worker.ready()

    const metadata = await get(`${snapshot}/snapshots/latest`, snapshotToken)
    assert.equal(metadata.status, 200)
    assert.equal((await metadata.json()).snapshotVersion, '1')
    for (const [url, token] of [[`${snapshot}/snapshots/latest`, strmToken], [strm, snapshotToken]]) {
      const denied = await get(url, token)
      assert.equal(denied.status, 401)
      await denied.text()
    }
    const missing = await get(strm, strmToken)
    assert.equal(missing.status, 404)
    await missing.text()
    const denied = await fetch(strm, { method: 'PUT', headers: { Authorization: `Bearer ${strmToken}` },
      body: JSON.stringify({ episodeId: '1043', bindingRevision: 'test', accountKey: 'r3-local-fixture',
        fileId: '43', targetKey: 'tv-strm-test', relativePath: 'series-25/ep-1043.strm' }),
      signal: AbortSignal.timeout(1500) })
    assert.equal((await denied.json()).errorCode, 'SAMPLE_UNAPPROVED')
    assert.deepEqual(await readdir(join(root, 'artifacts')), ['.t9-stage'])
    worker.stop()
    assert.equal(await worker.exit, 0)
    snapshots.stop()
    assert.equal(await snapshots.exit, 0)
    for (const port of [43129, 43132]) {
      const socket = createServer()
      await new Promise((resolve, reject) => {
        socket.once('error', reject)
        socket.listen(port, '127.0.0.1', resolve)
      })
      await new Promise(resolve => socket.close(resolve))
    }
  })

test('R3-01 rejects a modified snapshot and an occupied target before serving', async t => {
  const { root, packet, write } = await files(t)
  const amended = structuredClone(packet)
  amended.records[0].fileId = '43'
  await write('snapshot.json', JSON.stringify(amended))
  const snapshot = run(t, 'snapshot', root)
  assert.equal(await snapshot.exit, 1)
  assert.doesNotMatch(snapshot.output(), /T9_R3_READY/)
  await write('snapshot.json', JSON.stringify(packet))
  await write('artifacts/unrelated', 'fixture')
  const worker = run(t, 'strm', root)
  assert.equal(await worker.exit, 1)
  assert.doesNotMatch(worker.output(), /T9_R3_READY/)
})

async function verifier(t, root, verify) {
  const { worker, control } = createR3Verifier({ fileId: '42', verify })
  const paths = [join(root, 'verify.sock'), join(root, 'recheck.sock')]
  for (const [hostname, server] of [[paths[0], worker], [paths[1], control]]) {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(hostname, resolve)
    })
    t.after(() => new Promise(resolve => server.close(resolve)))
    await chmod(hostname, 0o600)
  }
  return (path, value, toControl = false) => new Promise((resolve, reject) => {
    const body = JSON.stringify(value)
    const req = request({ socketPath: paths[Number(toControl)], method: 'POST', path,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      signal: AbortSignal.timeout(2000) }, res => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end(body)
  })
}

async function eventually(read, ready) {
  for (let attempt = 0; attempt < 40; ++attempt) {
    const value = await read()
    if (ready(value)) return value
    await delay(25)
  }
  assert.fail('Fixture did not reach expected state')
}

test('DMIT failure consumes the initial attempt and does not bypass or reopen it', async t => {
  const { root } = await files(t)
  const calls = []
  const verify = dmitOnlyCheck({
    byteSize: 42, async resolve() { calls.push('official'); return 'https://fixture.cdn.123clouddisk.com/v' },
  }, async () => { calls.push('dmit'); throw Error('fake route unavailable') })
  const post = await verifier(t, root, verify)
  assert.equal(await post('/r3/verify', { fileId: '43' }), 403)
  assert.equal(await post('/r3/recheck', {}, true), 409)
  assert.deepEqual(calls, [])
  assert.equal(await post('/r3/verify', { fileId: '42' }), 502)
  assert.equal(await post('/r3/verify', { fileId: '42' }), 409)
  assert.equal(await post('/r3/recheck', {}, true), 409)
  assert.deepEqual(calls, ['official', 'dmit'])
})

test('WDM publishes v2 after generation, preserves the STRM, and supports exactly one recheck',
  { timeout: 10000 }, async t => {
    const { root, packet } = await files(t)
    const calls = []
    const verify = dmitOnlyCheck({
      byteSize: 42, async resolve() { return 'https://fixture.cdn.123clouddisk.com/v' },
    }, async payload => { calls.push(payload) })
    const post = await verifier(t, root, verify)
    const snapshots = run(t, 'snapshot', root, '--smoke-local-verifier')
    await snapshots.ready()
    snapshots.switchVersion()
    await eventually(snapshots.output, value => value.includes('T9_R3_CUTOVER_REJECTED'))
    const worker = run(t, 'strm', root, '--smoke-local-verifier')
    await worker.ready()
    const submit = () => fetch(strm, { method: 'PUT', headers: { Authorization: `Bearer ${strmToken}` },
      body: JSON.stringify({ episodeId: '1043', bindingRevision: 'test', accountKey: 'r3-local-fixture',
        fileId: '42', targetKey: 'tv-strm-test', relativePath: packet.relativePath }),
      signal: AbortSignal.timeout(1500) })
    const accepted = await submit()
    assert.equal(accepted.status, 202)
    await accepted.text()
    await eventually(async () => (await get(strm, strmToken)).json(), job => job.state === 'succeeded')
    const artifact = join(root, 'artifacts', packet.relativePath)
    const before = await stat(artifact)
    const contents = await readFile(artifact, 'utf8')
    assert.match(contents, /^https:\/\/playback\.fixture\.invalid\/api\/stream\/pan123\/42\?sign=[0-9a-f]{64}\n$/)
    assert.equal(calls.length, 1)

    snapshots.switchVersion()
    await eventually(async () => (await get(`${snapshot}/snapshots/latest`, snapshotToken)).json(),
      row => row.snapshotVersion === '2')
    const v1 = (await (await get(`${snapshot}/snapshots/1/items`, snapshotToken)).json()).items
    const v2 = (await (await get(`${snapshot}/snapshots/2/items`, snapshotToken)).json()).items
    assert.deepEqual(v2, [{ ...v1[0], path: '/123pan/tv/Synthetic/E13-r3-moved.mkv' }])
    assert.equal(await post('/r3/recheck', {}), 403)
    assert.equal(await post('/r3/recheck', {}, true), 204)
    assert.equal(await post('/r3/recheck', {}, true), 409)
    snapshots.switchVersion()
    await (await submit()).text()
    const after = await stat(artifact)
    assert.equal(after.dev, before.dev)
    assert.equal(after.ino, before.ino)
    assert.equal(await readFile(artifact, 'utf8'), contents)
    assert.deepEqual(await readdir(join(root, 'artifacts', 'series-25')), ['ep-1043.strm'])
    assert.deepEqual(calls, Array(2).fill({ url: 'https://fixture.cdn.123clouddisk.com/v', byteSize: 42 }))
    worker.stop()
    assert.equal(await worker.exit, 0)
    snapshots.stop()
    assert.equal(await snapshots.exit, 0)
  })
