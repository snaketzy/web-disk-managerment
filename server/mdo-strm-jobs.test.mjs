import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createStrmArtifact, StrmError } from './mdo-strm-artifact.mjs'
import { createStrmJobs } from './mdo-strm-jobs.mjs'

const id = '550e8400-e29b-41d4-a716-446655440000'
const otherId = '550e8400-e29b-41d4-a716-446655440001'
const body = {
  episodeId: '42', bindingRevision: 'opaque', accountKey: 'test', fileId: '1234567890123456789',
  targetKey: 'private', relativePath: 'series-1/ep-42.strm',
}
const content = 'http://127.0.0.1/api/stream/pan123/1234567890123456789?sign=fixture\n'

function fixture(t) {
  const state = mkdtempSync(join(realpathSync(tmpdir()), 'wdm-jobs-'))
  const root = join(state, 'files')
  mkdirSync(root, { mode: 0o700 })
  const dbPath = join(state, 'jobs.sqlite')
  const instances = []
  t.after(async () => {
    for (const instance of instances) await instance.close()
    rmSync(state, { recursive: true, force: true })
  })
  return { root, dbPath, open(options = {}) {
    const instance = createStrmJobs({
      dbPath, artifact: createStrmArtifact(root), source: async () => content, allow: () => true, ...options,
    })
    instances.push(instance)
    return instance
  } }
}

test('durable acceptance, strict equality, competing target and single ledger worker', async t => {
  const f = fixture(t)
  let jobs = f.open()
  assert.throws(() => f.open(), /locked/)
  assert.equal(jobs.submit(id, body).status, 202)
  await jobs.close()
  jobs = f.open()
  assert.equal(jobs.get(id).state, 'queued')
  assert.equal(jobs.submit(id, { ...body, bindingRevision: 'different' }).status, 409)
  assert.equal(jobs.submit(otherId, body).status, 202)
  await jobs.runDue()
  await jobs.runDue()
  assert.equal(jobs.get(id).artifact.disposition, 'created')
  assert.equal(jobs.get(otherId).state, 'conflict')
  assert.equal(jobs.submit(otherId, body).body.errorCode, 'TARGET_CONFLICT')
  assert.equal(jobs.submit(id, body).status, 200)
  assert.deepEqual(readdirSync(join(f.root, 'series-1')), ['ep-42.strm'])
})

test('real SIGKILL between link and SQLite success recovers without resolving source again', async t => {
  const f = fixture(t)
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createStrmArtifact } from ${JSON.stringify(new URL('./mdo-strm-artifact.mjs', import.meta.url).href)}
    import { createStrmJobs } from ${JSON.stringify(new URL('./mdo-strm-jobs.mjs', import.meta.url).href)}
    const artifact = createStrmArtifact(${JSON.stringify(f.root)}, { afterLink: () => process.kill(process.pid, 'SIGKILL') })
    const jobs = createStrmJobs({ dbPath: ${JSON.stringify(f.dbPath)}, artifact,
      source: async () => ${JSON.stringify(content)}, allow: () => true })
    jobs.submit(${JSON.stringify(id)}, ${JSON.stringify(body)})
    await jobs.runDue()
  `], { timeout: 5000 })
  assert.equal(result.signal, 'SIGKILL', result.stderr?.toString())
  const jobs = f.open({ source: () => assert.fail('recovery should not resolve source') })
  assert.equal(jobs.get(id).state, 'running')
  await jobs.runDue()
  assert.equal(jobs.get(id).artifact.disposition, 'recovered')
  assert.equal(readFileSync(join(f.root, body.relativePath), 'utf8'), content)
  assert.deepEqual(readdirSync(join(f.root, 'series-1')), ['ep-42.strm'])
  assert.equal(existsSync(join(f.root, '.t9-stage', id)), false)
})

test('persisted retry schedule only runs at 1/5/30 seconds and terminal replay does not rerun', async t => {
  const f = fixture(t)
  let time = 0
  let calls = 0
  const options = { now: () => time, source() {
    calls++
    throw new StrmError('SOURCE_UNAVAILABLE', true)
  } }
  let jobs = f.open(options)
  jobs.submit(id, body)
  await jobs.runDue()
  await jobs.close()
  jobs = f.open(options)
  for (const due of [1000, 6000, 36000]) {
    time = due - 1
    assert.equal(await jobs.runDue(), false)
    time = due
    assert.equal(await jobs.runDue(), true)
  }
  assert.equal(calls, 4)
  assert.deepEqual(jobs.submit(id, body).body, {
    jobId: id, state: 'failed', episodeId: body.episodeId, bindingRevision: body.bindingRevision,
    accountKey: body.accountKey, fileId: body.fileId, errorCode: 'SOURCE_UNAVAILABLE', retryable: false,
  })
  time += 60000
  assert.equal(await jobs.runDue(), false)
})

test('withdrawn sample and 32-digit ID cannot invoke the source or write after restart', async t => {
  const f = fixture(t)
  let jobs = f.open()
  jobs.submit(id, body)
  const long = '12345678901234567890123456789012'
  jobs.submit(otherId, { ...body, fileId: long })
  await jobs.close()
  let policyCalls = 0
  jobs = f.open({
    source: () => assert.fail('must not sign or resolve'),
    allow: () => (++policyCalls, false),
    admit: () => 'SAMPLE_UNAPPROVED',
  })
  assert.equal(jobs.submit(id, body).status, 200)
  assert.deepEqual(jobs.submit(otherId, body), { status: 409, body: { errorCode: 'JOB_CONFLICT' } })
  assert.deepEqual(jobs.submit('550e8400-e29b-41d4-a716-446655440002', body),
    { status: 400, body: { errorCode: 'SAMPLE_UNAPPROVED' } })
  await jobs.runDue()
  await jobs.runDue()
  assert.equal(policyCalls, 1)
  assert.equal(jobs.get(id).errorCode, 'SOURCE_UNAVAILABLE')
  assert.equal(jobs.get(otherId).errorCode, 'SOURCE_UNAVAILABLE')
  assert.equal(jobs.get(otherId).fileId, long)
  assert.deepEqual(readdirSync(f.root), ['.t9-stage'])
})

test('scheduler faults halt without changing a durable 202 or spinning', async t => {
  const f = fixture(t)
  let reads = 0
  let faults = 0
  let jobs = f.open({ now() {
    if (++reads === 1) return 0
    throw new Error('clock failure after durable acceptance')
  } })
  jobs.start(() => faults++)
  assert.equal(jobs.submit(id, body).status, 202)
  assert.equal(jobs.submit(id, body).status, 200)
  assert.equal(jobs.get(id).state, 'queued')
  assert.throws(() => jobs.submit(otherId, body), { code: 'STORAGE_UNAVAILABLE' })
  assert.equal(await jobs.runDue(), false)
  assert.equal(faults, 1)
  assert.equal(reads, 2)
  await jobs.close()
  jobs = f.open()
  await jobs.runDue()
  assert.equal(jobs.get(id).state, 'succeeded')
})
