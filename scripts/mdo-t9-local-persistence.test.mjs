import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink,
  unlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { playbackOrigin, tuple } from './mdo-t9-synthetic-upstream.mjs'

const script = fileURLToPath(new URL('./mdo-t9-strm-local.mjs', import.meta.url))
const id = '550e8400-e29b-41d4-a716-446655440000'
const { accountKey, fileId, episodeId, targetKey, relativePath } = tuple
const body = { accountKey, fileId, episodeId, targetKey, relativePath, bindingRevision: 'local-revision' }

async function fixture(t) {
  const parent = await mkdtemp(join(await realpath(tmpdir()), 'wdm-t9-persistence-test-'))
  const root = join(parent, 'fixture')
  const reservation = createServer()
  reservation.listen(0, '127.0.0.1')
  await once(reservation, 'listening')
  const { port } = reservation.address()
  await new Promise(resolve => reservation.close(resolve))
  const children = []
  t.after(async () => {
    for (const { proc, exited } of children) {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
      await exited
    }
    await rm(parent, { recursive: true, force: true })
  })
  return {
    parent,
    root,
    start(...args) {
      const proc = spawn(process.execPath, [script, '--port', String(port), ...args], {
        env: {}, stdio: ['ignore', 'pipe', 'pipe'],
      })
      const exited = once(proc, 'close')
      let output = ''
      for (const stream of [proc.stdout, proc.stderr]) {
        stream.setEncoding('utf8').on('data', text => { output += text })
      }
      const instance = {
        proc, exited, output: () => output,
        async ready() {
          await until(() => {
            if (proc.exitCode !== null || proc.signalCode !== null) assert.fail(output)
            return output.includes(`[mdo-strm] listening on http://127.0.0.1:${port}`)
          })
        },
        async stop() {
          proc.kill('SIGTERM')
          assert.deepEqual(await exited, [0, null], output)
        },
      }
      children.push(instance)
      return instance
    },
    async request(token, method = 'GET') {
      const res = await fetch(`http://127.0.0.1:${port}/api/internal/mdo/strm/v1/jobs/${id}`, {
        method, headers: { Authorization: `Bearer ${token.trim()}` },
        body: method === 'PUT' ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(1500),
      })
      return [res.status, await res.json()]
    },
  }
}

async function until(fn) {
  for (let i = 0; i < 150; i++) {
    const value = await fn()
    if (value) return value
    await delay(20)
  }
  assert.fail('Fixture did not reach expected state')
}

function ledger(root) {
  const db = new DatabaseSync(join(root, 'state', 'jobs.sqlite'), { readOnly: true })
  try {
    return db.prepare('SELECT jobId, state, disposition, digest FROM jobs').all().map(row => ({ ...row }))
  } finally {
    db.close()
  }
}

test('resumes the same private ledger after the exact post-link crash and replays without source calls',
  { timeout: 12000 }, async t => {
    const f = await fixture(t)
    const first = f.start('--state-dir', f.root, '--crash-after-link')
    await first.ready()
    const tokenPath = join(f.root, 'strm.token')
    const signingPath = join(f.root, 'fixture-signing-key')
    const token = await readFile(tokenPath, 'utf8')
    const signing = await readFile(signingPath, 'utf8')
    const dbPath = join(f.root, 'state', 'jobs.sqlite')
    const dbInode = (await stat(dbPath)).ino
    const [status, accepted] = await f.request(token, 'PUT')
    assert.equal(status, 202)
    assert.equal(accepted.jobId, id)
    assert.deepEqual(await first.exited, [null, 'SIGKILL'], first.output())
    assert.match(first.output(), /synthetic playback request[\s\S]*post-link crash/)

    const stage = join(f.root, 'artifacts', '.t9-stage', id)
    const artifact = join(f.root, 'artifacts', relativePath)
    const original = await stat(artifact)
    assert.deepEqual([(await stat(stage)).ino, original.nlink], [original.ino, 2])
    const [crashed] = ledger(f.root)
    assert.deepEqual([crashed.jobId, crashed.state, crashed.disposition], [id, 'running', null])
    assert.match(crashed.digest, /^[a-f0-9]{64}$/)
    const signature = createHmac('sha256', signing.trim().split(':')[1]).update(`pan123:file:${fileId}`).digest('hex')
    const content = `${playbackOrigin}/api/stream/pan123/${fileId}?sign=${signature}\n`
    assert.equal(await readFile(artifact, 'utf8'), content)

    const resumed = f.start('--state-dir', f.root, '--resume')
    await resumed.ready()
    const recovered = await until(async () => {
      const [http, receipt] = await f.request(token)
      assert.equal(http, 200)
      return !['queued', 'running'].includes(receipt.state) && receipt
    })
    assert.deepEqual(recovered, {
      jobId: id, state: 'succeeded', accountKey, fileId, episodeId, bindingRevision: body.bindingRevision,
      artifact: { targetKey, relativePath, disposition: 'recovered' },
    })
    assert.deepEqual(await f.request(token, 'PUT'), [200, recovered])
    assert.deepEqual(await f.request(token), [200, recovered])
    await resumed.stop()
    assert.doesNotMatch(resumed.output(), /synthetic playback request|post-link crash/)
    assert.deepEqual(ledger(f.root), [{ ...crashed, state: 'succeeded', disposition: 'recovered' }])
    assert.equal((await stat(dbPath)).ino, dbInode)
    assert.equal(await readFile(tokenPath, 'utf8'), token)
    assert.equal(await readFile(signingPath, 'utf8'), signing)
    assert.equal(await readFile(artifact, 'utf8'), content)
    assert.deepEqual([(await stat(artifact)).ino, (await stat(artifact)).nlink], [original.ino, 1])
    assert.deepEqual(await readdir(join(f.root, 'artifacts', '.t9-stage')), [])
    assert.deepEqual(await readdir(join(f.root, 'artifacts', 'series-24')), ['ep-1042.strm'])
  })

test('rejects existing initialization and non-private, aliased or incomplete resume state',
  { timeout: 12000 }, async t => {
    const f = await fixture(t)
    const start = (...args) => f.start('--state-dir', f.root, ...args)
    const rejected = async (child, message) => {
      assert.deepEqual(await child.exited, [1, null], child.output())
      assert.match(child.output(), message)
      assert.doesNotMatch(child.output(), /\[mdo-strm\] listening/)
    }
    const invalid = /Expected a private WDM T-9 synthetic state directory/
    await rejected(f.start('--resume'), /--resume requires --state-dir/)
    await rejected(f.start('--crash-after-link'), /requires a new --state-dir/)
    await mkdir(f.root, { mode: 0o700 })
    await rejected(start(), /EEXIST/)
    await rejected(start('--resume'), invalid)
    await rm(f.root, { recursive: true })
    const first = start()
    await first.ready()
    await first.stop()
    const token = join(f.root, 'strm.token')
    const copy = join(f.parent, 'token')
    const db = join(f.root, 'state', 'jobs.sqlite')
    const savedDb = join(f.parent, 'jobs.sqlite')
    await rejected(start('--resume', '--crash-after-link'), /without --resume/)
    await chmod(f.root, 0o755)
    await rejected(start('--resume'), invalid)
    await chmod(f.root, 0o700)
    await chmod(token, 0o644)
    await rejected(start('--resume'), invalid)
    await chmod(token, 0o600)
    await link(token, copy)
    await rejected(start('--resume'), invalid)
    await unlink(copy)
    await rename(token, copy)
    await symlink(copy, token)
    await rejected(start('--resume'), invalid)
    await unlink(token)
    await rename(copy, token)
    await rename(db, savedDb)
    await writeFile(db, '', { mode: 0o600, flag: 'wx' })
    await rejected(start('--resume'), invalid)
    await unlink(db)
    await rename(savedDb, db)
    const alias = join(f.parent, 'alias')
    await symlink(f.root, alias)
    await rejected(f.start('--state-dir', alias, '--resume'), invalid)
    const restored = start('--resume')
    await restored.ready()
    await restored.stop()
  })
