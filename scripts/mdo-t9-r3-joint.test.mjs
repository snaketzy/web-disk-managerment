import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { networkInterfaces } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createR3Verifier, dmitOnlyCheck } from './mdo-t9-r3-verifier.mjs'
import { validateR3Receipt } from './mdo-t9-r3-receipt.mjs'

const exec = promisify(execFile)
const entry = fileURLToPath(new URL('./mdo-t9-r3-wdm.mjs', import.meta.url))
const env = process.env
const snapshotOrigin = 'http://127.0.0.1:43132'
const strmOrigin = 'http://127.0.0.1:43129'
const fileId = '42'
const accountKey = 'r3-local-fixture'
const relativePath = 'series-25/ep-1043.strm'
const snapshotToken = 'r3-joint-synthetic-snapshot-token'
const strmToken = 'r3-joint-synthetic-strm-token'
const latest = '/api/internal/mdo/pan123-tv/snapshots/latest'
const digest = content => createHash('sha256').update(content).digest('hex')

async function until(read, match) {
  for (let i = 0; i < 120; i++) {
    const value = await read()
    if (match(value)) return value
    await delay(25)
  }
  assert.fail('Timed out waiting for a joint fixture event')
}

test('actual WDM endpoints and MDO MySQL 5.7.44 preserve one STRM through v2',
  { skip: !env.MDO_T9_JOINT_ROOT, timeout: 90000 }, async () => {
    assert.equal(process.platform, 'linux')
    assert.ok(process.getuid() > 0)
    assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
    assert.equal((await readFile('/proc/net/route', 'utf8')).trim().split('\n').length, 1)
    const routes = (await readFile('/proc/net/ipv6_route', 'utf8')).trim().split('\n')
    assert.ok(routes.every(line => {
      const fields = line.trim().split(/\s+/)
      return fields[1] !== '00' || (Number.parseInt(fields[8], 16) & 1) === 0
    }))
    for (const name of ['MDO_T9_JOINT_ROOT', 'MDO_T9_SPLIT_MYSQL_DIR', 'MDO_T9_SPLIT_MYSQL_PASSWORD_FILE',
      'MDO_T9_SPLIT_DATA_DIR']) assert.ok(isAbsolute(env[name]))
    const root = await mkdtemp('/tmp/t9-r3-joint-')
    const children = []
    const servers = []
    const output = new Map()
    async function start(role) {
      const child = spawn(process.execPath, [entry, role, '--smoke-local-verifier', root],
        { env: {}, stdio: ['ignore', 'pipe', 'pipe'] })
      const lifecycle = { child, text: '', exit: new Promise(resolve => {
        child.once('error', () => resolve(-1))
        child.once('close', resolve)
      }) }
      for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { lifecycle.text += chunk })
      children.push(lifecycle)
      await until(() => lifecycle.text, text => text.includes(`T9_R3_READY role=${role} loopback=1 mode=smoke`))
      return child
    }
    function write(name, contents) {
      return writeFile(join(root, name), contents, { mode: 0o600, flag: 'wx' })
    }
    async function pair(version, path, prefix = '') {
      const byteSize = 42
      const row = { accountKey, fileId, path, byteSize }
      const binding = { sample: 'R3-SMOKE', snapshotVersion: version, targetKey: 'tv-strm-test' }
      const expectedDigest = digest(JSON.stringify([version, accountKey, fileId, path, byteSize]))
      await write(`${prefix}snapshot.json`, JSON.stringify({
        ...binding, digest: expectedDigest, relativePath, records: [row],
      }))
      await write(`${prefix}approval.json`, JSON.stringify({
        ...binding, expectedDigest, accountKey, fileId, seriesId: 25, episodeId: 1043,
      }))
    }
    async function launch(phase, extra = []) {
      const { stdout } = await exec(process.execPath, ['--import', 'tsx',
        'apps/api/src/scripts/wdm-tv-strm-fixture-launch.ts',
        '--snapshot-origin', snapshotOrigin, '--strm-origin', strmOrigin,
        '--snapshot-token-file', join(root, 'snapshot.token'), '--strm-token-file', join(root, 'strm.token'),
        '--approved-snapshot-file', join(root, 'snapshot.json'), '--approval-file', join(root, 'approval.json'),
        '--mysql-port', env.MDO_T9_SPLIT_MYSQL_PORT,
        '--mysql-datadir', env.MDO_T9_SPLIT_MYSQL_DIR, '--mysql-uid', env.MDO_T9_SPLIT_MYSQL_UID,
        '--mysql-password-file', env.MDO_T9_SPLIT_MYSQL_PASSWORD_FILE, '--data-dir', env.MDO_T9_SPLIT_DATA_DIR,
        '--timeout-ms', '15000', '--phase', phase, ...extra],
      { cwd: env.MDO_T9_JOINT_ROOT, env: { PATH: '/usr/local/bin:/usr/bin:/bin' }, timeout: 20000 })
      output.set(phase, stdout)
      return stdout.trim().split('\n').map(line => JSON.parse(line))
    }
    function checkReceipt(phase, event, prefix = '') {
      const stdout = output.get(phase)
      const args = { stdout, event, snapshotPath: join(root, `${prefix}snapshot.json`),
        approvalPath: join(root, `${prefix}approval.json`), dbPath: join(root, 'state/jobs.sqlite') }
      assert.doesNotMatch(stdout, /"fileId"\s*:/)
      const identity = validateR3Receipt(args)
      for (const changed of [
        { jobId: 'cccccccc-cccc-cccc-cccc-cccccccccccc' },
        { bindingRevision: 'unrelated-revision' },
      ]) {
        const lines = stdout.trim().split('\n')
        const last = JSON.parse(lines.pop())
        lines.push(JSON.stringify({ ...last, job: { ...last.job, ...changed } }))
        assert.throws(() => validateR3Receipt({ ...args, stdout: lines.join('\n') }), /evidence rejected/)
      }
      return identity
    }
    try {
      await Promise.all([
        pair('1', '/123pan/tv/Synthetic/E13.mkv'),
        pair('2', '/123pan/tv/Synthetic/E13-r3-moved.mkv', 'move-'),
        write('snapshot.token', snapshotToken), write('strm.token', strmToken),
        mkdir(join(root, 'state'), { mode: 0o700 }), mkdir(join(root, 'artifacts'), { mode: 0o700 }),
      ])
      let calls = 0
      const verify = dmitOnlyCheck({
        byteSize: 42, async resolve() { return 'https://fixture.cdn.123clouddisk.com/e13' },
      }, async payload => {
        assert.equal(payload.byteSize, 42)
        calls++
      })
      const { worker, control } = createR3Verifier({ fileId, verify })
      for (const [server, name] of [[worker, 'verify.sock'], [control, 'recheck.sock']]) {
        const path = join(root, name)
        await new Promise((resolve, reject) => {
          server.once('error', reject)
          server.listen(path, resolve)
        })
        servers.push(server)
        await chmod(path, 0o600)
      }
      const snapshot = await start('snapshot')
      await start('strm')
      const [database, baseline, seeded] = await launch('seed')
      assert.match(database.mysqlVersion, /^5\.7\.44(?:-log)?$/)
      assert.deepEqual(baseline.counts, { bindings: 0, jobs: 0, effectiveLinks: 0 })
      assert.deepEqual(seeded.counts, { bindings: 1, jobs: 1, effectiveLinks: 0 })
      const accepted = (await launch('dispatch')).at(-1)
      assert.equal(accepted.event, 'accepted')
      const linked = (await launch('resume')).at(-1)
      assert.equal(linked.event, 'linked')
      assert.deepEqual(linked.counts, { bindings: 1, jobs: 1, effectiveLinks: 1 })
      const linkedIdentity = checkReceipt('resume', 'linked')
      assert.equal((await launch('resume')).at(-1).event, 'already-linked')
      const target = join(root, 'artifacts', relativePath)
      const before = await stat(target, { bigint: true })
      const hash = digest(await readFile(target))
      assert.equal(calls, 1)

      snapshot.kill('SIGUSR2')
      await until(async () => {
        const res = await fetch(snapshotOrigin + latest, { headers: { Authorization: `Bearer ${snapshotToken}` } })
        return (await res.json()).snapshotVersion
      }, version => version === '2')
      const moved = (await launch('move', ['--move-snapshot-file', join(root, 'move-snapshot.json'),
        '--move-approval-file', join(root, 'move-approval.json')])).at(-1)
      assert.equal(moved.event, 'moved')
      assert.equal(moved.snapshotVersion, '2')
      assert.deepEqual(moved.job, linked.job)
      assert.deepEqual(moved.counts, linked.counts)
      assert.deepEqual(checkReceipt('move', 'moved', 'move-'), linkedIdentity)
      const status = await new Promise((resolve, reject) => {
        const req = request({ socketPath: join(root, 'recheck.sock'), path: '/r3/recheck',
          method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': 2 },
          signal: AbortSignal.timeout(3000) }, res => { res.resume(); resolve(res.statusCode) })
        req.on('error', reject)
        req.end('{}')
      })
      assert.equal(status, 204)
      assert.equal(calls, 2)
      const after = await stat(target, { bigint: true })
      assert.equal(after.dev, before.dev)
      assert.equal(after.ino, before.ino)
      assert.equal(digest(await readFile(target)), hash)
      assert.deepEqual(await readdir(join(root, 'artifacts', 'series-25')), ['ep-1043.strm'])
      const db = new DatabaseSync(join(root, 'state', 'jobs.sqlite'), { readOnly: true })
      try {
        assert.equal(db.prepare('SELECT count(*) AS total FROM jobs').get().total, 1)
      } finally { db.close() }
      for (const lifecycle of children.toReversed()) {
        lifecycle.child.kill('SIGTERM')
        assert.equal(await lifecycle.exit, 0)
      }
      console.log('R3_JOINT_PASS mysql=5.7.44 baseline=0/0/0 seed=1/1/0 linked=1/1/1 moved=1/1/1 wdm-jobs=1 strm=1 inode-and-sha256=unchanged fake-verifications=2')
      console.log('R3_REDACTED_RECEIPT_PASS actual=linked,moved rejects=wrong-job,wrong-revision')
    } finally {
      for (const lifecycle of children.toReversed()) {
        if (lifecycle.child.exitCode === null && lifecycle.child.signalCode === null) lifecycle.child.kill('SIGKILL')
        await lifecycle.exit
      }
      for (const server of servers) await new Promise(resolve => server.close(resolve))
      await rm(root, { recursive: true, force: true })
    }
  })
