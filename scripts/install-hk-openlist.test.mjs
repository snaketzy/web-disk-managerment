import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const cli = fileURLToPath(new URL('./install-hk-openlist.mjs', import.meta.url))
const binary = Buffer.from('synthetic OpenList binary\n')
const digest = createHash('sha256').update(binary).digest('hex')
const name = `openlist-${digest}`

async function directory(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'openlist-install-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

function start(root) {
  const child = spawn(process.execPath, [cli, root, digest])
  let out = ''
  let err = ''
  child.stdout.on('data', (chunk) => { out += chunk })
  child.stderr.on('data', (chunk) => { err += chunk })
  const done = once(child, 'close').then(([code, signal]) => ({ code, signal, out: out.trim(), err }))
  return { child, done }
}

function install(root, data) {
  const { child, done } = start(root)
  child.stdin.end(data)
  return done
}

async function waitForStaging(root) {
  for (let i = 0; i < 100; i++) {
    if ((await readdir(root)).some((entry) => entry.startsWith('.install-'))) return
    await delay(20)
  }
  assert.fail('installer did not create a staging directory')
}

test('publishes the verified binary in executable mode with no temp files', async (t) => {
  const root = await directory(t)
  const result = await install(root, binary)
  assert.equal(result.code, 0, result.err)
  assert.equal(result.out, join(root, name))
  assert.equal((await stat(result.out)).mode & 0o777, 0o500)
  assert.deepEqual(await readFile(result.out), binary)
  assert.deepEqual(await readdir(root), [name])
})

test('truncated input fails verification and never publishes', async (t) => {
  const root = await directory(t)
  const result = await install(root, binary.subarray(0, 3))
  assert.equal(result.code, 1)
  assert.match(result.err, /SHA-256 mismatch/)
  assert.equal(result.out, '')
  assert.deepEqual(await readdir(root), [])
})

test('canceling a stalled upload never removes a parallel successful release', async (t) => {
  const root = await directory(t)
  const slow = start(root)
  t.after(async () => {
    slow.child.kill('SIGTERM')
    await slow.done
  })
  slow.child.stdin.write(binary.subarray(0, 3))
  await waitForStaging(root)
  assert.equal((await install(root, binary)).code, 0)
  slow.child.kill('SIGTERM')
  assert.match((await slow.done).err, /interrupted/)
  assert.deepEqual(await readdir(root), [name])
  assert.deepEqual(await readFile(join(root, name)), binary)
})

test('concurrent matching uploads reuse the same verified release', async (t) => {
  const root = await directory(t)
  const results = await Promise.all([install(root, binary), install(root, binary)])
  assert.deepEqual(results.map((result) => result.code), [0, 0])
  assert.deepEqual(results.map((result) => result.out), [join(root, name), join(root, name)])
  assert.deepEqual(await readdir(root), [name])
})

test('refuses to overwrite a corrupt preexisting release', async (t) => {
  const root = await directory(t)
  await writeFile(join(root, name), 'corrupt', { mode: 0o500 })
  const result = await install(root, binary)
  assert.equal(result.code, 1)
  assert.match(result.err, /SHA-256 mismatch/)
  assert.equal(await readFile(join(root, name), 'utf8'), 'corrupt')
  assert.deepEqual(await readdir(root), [name])
})
