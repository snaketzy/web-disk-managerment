import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createStrmArtifact, sha256 } from './mdo-strm-artifact.mjs'

const job = { jobId: '550e8400-e29b-41d4-a716-446655440000', relativePath: 'series-24/ep-1042.strm' }
const content = 'http://127.0.0.1/api/stream/pan123/42?sign=fixture\n'
const digest = sha256(content)
const fixture = t => {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), 'wdm-artifact-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, stage: join(root, '.t9-stage', job.jobId), target: join(root, job.relativePath) }
}
const conflict = { code: 'TARGET_CONFLICT' }

test('same-content independently created target is not claimed', t => {
  const { root, target } = fixture(t)
  const store = createStrmArtifact(root)
  fs.mkdirSync(join(root, 'series-24'), { mode: 0o700 })
  fs.writeFileSync(target, content, { mode: 0o600 })
  assert.throws(() => store.write(job, content, digest), conflict)
  assert.equal(fs.readFileSync(target, 'utf8'), content)
})

test('target created at the link race is not overwritten or claimed', t => {
  const { root, target } = fixture(t)
  const store = createStrmArtifact(root)
  const realLink = fs.linkSync
  const mock = t.mock.method(fs, 'linkSync', (stage, path) => {
    fs.writeFileSync(path, 'manual', { mode: 0o600, flag: 'wx' })
    realLink(stage, path)
  })
  syncBuiltinESMExports()
  try {
    assert.throws(() => store.write(job, content, digest), conflict)
    assert.equal(fs.readFileSync(target, 'utf8'), 'manual')
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('SIGKILL recovery requires both the hard-linked stage and matching digest', t => {
  const { root, stage, target } = fixture(t)
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { createStrmArtifact } from ${JSON.stringify(new URL('./mdo-strm-artifact.mjs', import.meta.url).href)}
    createStrmArtifact(${JSON.stringify(root)}, { afterLink: () => process.kill(process.pid, 'SIGKILL') })
      .write(${JSON.stringify(job)}, ${JSON.stringify(content)}, ${JSON.stringify(digest)})
  `], { timeout: 5000 })
  assert.equal(result.signal, 'SIGKILL')
  const s = fs.statSync(stage, { bigint: true })
  const d = fs.statSync(target, { bigint: true })
  assert.deepEqual([s.dev, s.ino], [d.dev, d.ino])
  const store = createStrmArtifact(root)
  assert.equal(store.recover(job, digest), true)
  assert.throws(() => store.recover(job, sha256('other bytes')), conflict)
  store.cleanup(job, digest)
  assert.throws(() => store.recover(job, digest), conflict)
  assert.equal(fs.readFileSync(target, 'utf8'), content)
})

test('rejects a symlink root, stage directory or series directory', t => {
  const { root } = fixture(t)
  const other = join(root, 'other')
  fs.mkdirSync(other, { mode: 0o700 })
  fs.symlinkSync(other, join(root, 'alias'))
  assert.throws(() => createStrmArtifact(join(root, 'alias')))
  const store = createStrmArtifact(root)
  fs.symlinkSync(other, join(root, 'series-24'))
  assert.throws(() => store.write(job, content, digest), conflict)
  fs.rmdirSync(join(root, '.t9-stage'))
  fs.symlinkSync(other, join(root, '.t9-stage'))
  assert.throws(() => createStrmArtifact(root))
  assert.deepEqual(fs.readdirSync(other), [])
})
