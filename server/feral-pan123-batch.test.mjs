import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { scanFeralBatch, uploadFeralBatch } from './feral-pan123-batch.mjs'

const newJob = () => ({
  scanned: 0, hashed: 0, uploaded: 0, missed: 0, processed: 0, createdDirs: 0, issues: [],
})

test('walks real nested files in one exec, preserves names, and does not follow symlinks', async (t) => {
  const mountRoot = await mkdtemp(join(tmpdir(), 'feral-md5-'))
  t.after(() => rm(mountRoot, { recursive: true, force: true }))
  const root = "film's [cut]"
  const relative = `${root}/nested/one\ntwo.mkv`
  await mkdir(join(mountRoot, root, 'nested', 'empty'), { recursive: true })
  await writeFile(join(mountRoot, relative), 'abc')
  await symlink(join(mountRoot, relative), join(mountRoot, root, 'link'))
  const env = { ...process.env }
  if (process.platform === 'darwin') {
    // Match the GNU utility options used on Feral.
    env.BASH_ENV = join(mountRoot, 'gnu-shims.bash')
    await writeFile(env.BASH_ENV, `
stat() { /usr/bin/stat -f '%z:%m:%c:%i' "$3"; }
md5sum() { printf '%s  -\\n' "$(/sbin/md5 -q)"; }
realpath() { /bin/realpath "$3"; }
`)
  }
  let child
  let executions = 0
  const session = {
    exec(script, { onStdout, onStderr }) {
      executions++
      return new Promise((resolve, reject) => {
        child = spawn('bash', ['-c', script], { env })
        child.stdout.setEncoding('utf8').on('data', (text) => {
          for (const char of text) onStdout(char)
        })
        child.stderr.setEncoding('utf8').on('data', onStderr)
        child.on('error', reject).on('close', resolve)
      })
    },
    end() { child?.kill() },
  }
  const job = newJob()
  const entries = await scanFeralBatch(job, { session, mountRoot, remoteDir: mountRoot, names: [root] })
  assert.equal(executions, 1)
  assert.deepEqual(entries.map((entry) => entry.path).sort(), [
    root, `${root}/nested`, `${root}/nested/empty`, relative,
  ].sort())
  assert.deepEqual(entries.find((entry) => entry.path === relative), {
    path: relative, size: 3, md5: createHash('md5').update('abc').digest('hex'),
  })
  assert.equal(job.scanned, 1)
  assert.equal(job.hashed, 1)
  assert.deepEqual(job.issues, [])
})

test('creates nested directories and continues after a reuse miss without uploading bytes', async () => {
  const job = newJob()
  const entries = [
    { path: 'Film/sub', directory: true }, { path: 'Film', directory: true },
    { path: 'Film/sub/a', size: 3, md5: 'aaa' }, { path: 'Film/a', size: 4, md5: 'bbb' },
  ]
  const calls = []
  await uploadFeralBatch(job, {
    entries, names: ['Film'], parentId: 8,
    listDir: async () => [],
    mkdir: async (pid, name) => { calls.push(['mkdir', pid, name]); return pid + 1 },
    reuse: async (pid, file) => { calls.push(['reuse', pid, file]); return { reuse: pid === 9 } },
    refresh: async () => { calls.push(['refresh']) },
  })
  assert.deepEqual(calls, [
    ['mkdir', 8, 'Film'], ['mkdir', 9, 'sub'],
    ['reuse', 10, { filename: 'a', size: 3, md5: 'aaa' }],
    ['reuse', 9, { filename: 'a', size: 4, md5: 'bbb' }], ['refresh'],
  ])
  assert.equal(job.createdDirs, 2)
  assert.equal(job.uploaded, 1)
  assert.equal(job.processed, 2)
  assert.equal(job.missed, 1)
  assert.deepEqual(job.issues.map(({ path, kind }) => [path, kind]), [['Film/sub/a', 'miss']])
})

test('preflights every selected root and makes no writes on a conflict', async () => {
  const unexpectedWrite = async () => assert.fail('must not write or refresh on conflict')
  await assert.rejects(uploadFeralBatch(newJob(), {
    entries: [{ path: 'First', directory: true }], names: ['First', 'Existing'], parentId: 8,
    listDir: async () => [{ filename: 'Existing', type: 0 }],
    mkdir: unexpectedWrite, reuse: unexpectedWrite, refresh: unexpectedWrite,
  }), /本批未写入：Existing/)
})

test('never writes files under a directory whose creation failed', async () => {
  const job = newJob()
  await uploadFeralBatch(job, {
    entries: [{ path: 'Film', directory: true }, { path: 'Film/a', size: 3, md5: 'aaa' }],
    names: ['Film'], parentId: 8, listDir: async () => [],
    mkdir: async () => { throw new Error('duplicate') },
    reuse: async () => assert.fail('must not reuse inside an existing directory'),
    refresh: async () => {},
  })
  assert.deepEqual(job.issues.map(({ path }) => path), ['Film', 'Film/a'])
  assert.equal(job.uploaded, 0)
})
