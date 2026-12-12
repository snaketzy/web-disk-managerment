import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import {
  chownSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { account, sample } from './mdo-t9-r2-policy.mjs'

const exec = promisify(execFile)
const linuxRoot = process.platform === 'linux' && process.getuid() === 0
const relativePath = 'series-25/ep-1043.strm'
const targetKey = 'tv-strm-test'
const sourcePath = '/123pan/tv/fixture.mp4'
const receiptPath = new URL('./mdo-t9-r3-receipt.mjs', import.meta.url).pathname

function setup(t) {
  const root = `/var/tmp/wdm-t9-r3-prep.${randomBytes(4).toString('hex')}`
  mkdirSync(root, { mode: 0o700 })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of ['control', 'wdm', 'wdm/state', 'wdm/artifacts', 'mdo-handoff', 'code', 'bin']) {
    mkdirSync(join(root, dir), { mode: 0o700 })
  }
  return root
}

test('live receipt CLI accepts the two private pairs and rejects mismatched or linked evidence', {
  skip: !linuxRoot,
}, async t => {
  const base = setup(t)
  const run = event => exec(process.execPath, ['--disable-warning=ExperimentalWarning', receiptPath, '--live', base, event])
  function pair(dir, suffix, snapshotVersion, path, uid, gid = uid, fileId = '42') {
    const row = { accountKey: account, fileId, path, byteSize: 16384 }
    const digest = createHash('sha256')
      .update(JSON.stringify([snapshotVersion, account, row.fileId, path, row.byteSize])).digest('hex')
    const common = { sample, snapshotVersion, targetKey }
    const snapshot = { ...common, relativePath, digest, records: [row] }
    const approval = { ...common, accountKey: account, fileId: row.fileId,
      expectedDigest: digest, seriesId: 25, episodeId: 1043 }
    for (const [name, record] of Object.entries({ snapshot, approval })) {
      const file = join(base, dir, `${name}${suffix}.json`)
      writeFileSync(file, JSON.stringify(record), { mode: 0o600 })
      chownSync(file, uid, gid)
    }
  }
  pair('wdm', '', '1', sourcePath, 994, 992)
  pair('mdo-handoff', '-v1', '1', sourcePath, 995, 993)
  await assert.rejects(run('preflight'), { code: 1 })
  pair('mdo-handoff', '-v2', '2', sourcePath, 995, 993)
  await assert.rejects(run('preflight'), { code: 1 })
  const movedPath = '/123pan/tv/fixture-r3-moved.mp4'
  pair('mdo-handoff', '-v2', '2', movedPath, 995, 993, '43')
  await assert.rejects(run('preflight'), { code: 1 })
  pair('mdo-handoff', '-v2', '2', movedPath, 995, 993)
  assert.equal((await run('preflight')).stdout.trim(), 'WDM_LIVE_PAIRS_OK')

  const runDir = join(base, 'control/window7')
  mkdirSync(runDir)
  const job = { jobId: '00000000-0000-4000-8000-000000000042', bindingRevision: '1',
    episodeId: '1043', seriesId: 25, accountKey: account, targetKey, relativePath, state: 'linked' }
  const dbPath = join(base, 'wdm/state/jobs.sqlite')
  writeFileSync(dbPath, '', { mode: 0o600 })
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE jobs (jobId, bindingRevision, episodeId, accountKey, fileId, targetKey, relativePath, state, digest)')
  db.prepare('INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    job.jobId, '1', '1043', account, '42', targetKey, relativePath, 'succeeded', '0'.repeat(64))
  db.close()
  const log = join(runDir, 'mdo-resume.log')
  const result = { job, event: 'linked', storage: 'mysql', phase: 'resume', snapshotVersion: '1',
    counts: { bindings: 1, jobs: 1, effectiveLinks: 1 } }
  writeFileSync(log, JSON.stringify(result))
  const linked = (await run('linked')).stdout
  writeFileSync(join(runDir, 'mdo-move.log'), JSON.stringify(
    { ...result, event: 'moved', phase: 'move', snapshotVersion: '2' }))
  assert.equal((await run('moved')).stdout, linked)
  writeFileSync(log, JSON.stringify({ ...result, job: { ...job, fileId: '42' } }))
  await assert.rejects(run('linked'), { code: 1, stderr: 'WDM_LIVE_RECEIPT_REJECTED\n' })

  mkdirSync(join(base, 'wdm/artifacts/series-25'))
  const artifact = join(base, 'wdm/artifacts', relativePath)
  writeFileSync(artifact, 'offline fixture\n', { mode: 0o600 })
  chownSync(artifact, 994, 992)
  const before = (await run('fingerprint')).stdout
  writeFileSync(artifact, 'changed fixture\n')
  assert.notEqual((await run('fingerprint')).stdout, before)
  const approval = join(base, 'mdo-handoff/approval-v2.json')
  rmSync(approval)
  symlinkSync('snapshot-v2.json', approval)
  await assert.rejects(run('preflight'), { code: 1 })
})

for (const mode of ['success', 'bad-receipt', 'changed-artifact']) {
  test(`live supervisor: ${mode} without an upstream or services`, { skip: !linuxRoot }, async t => {
    const base = setup(t)
    const ctl = join(base, 'control')
    const run = join(ctl, 'window7')
    const out = join(ctl, 'handoff')
    const trace = join(base, 'trace')
    const start = Math.floor(Date.now() / 1000)
    const bin = join(base, 'bin')
    const fake = (name, body) => writeFileSync(join(bin, name), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o700 })
    const mark = (dir, name) => writeFileSync(join(dir, name), 'fixture\n')
    const awaitFile = async p => {
      for (let i = 0; i < 100 && !existsSync(p); i++) await delay(50)
      assert.ok(existsSync(p), p)
    }
    fake('systemctl', 'case "$*" in *SubState*) echo running;; *MainPID*) echo 1234;; *) exit 1;; esac')
    fake('journalctl', `echo 'MDO_JOINT_WAITING root=${base} deadline=${start + 120}'`)
    fake('ss', ':')
    fake('ip', `case "$*" in
      *"link show"*) echo '1: lo';;
      *"exec "*"ss -H -ltn"*"43307"*) echo 'LISTEN 0 100 127.0.0.1:43307 0.0.0.0:*';;
      'netns exec '*) shift 3; exec "$@";;
      *) :;;
    esac`)
    fake('setpriv', 'while [[ $1 = --* ]]; do shift; done; exec "$@"')
    fake('python3', `echo verify >> '${trace}'`)
    fake('node', `
      case "$2" in
        */mdo-t9-r3-receipt.mjs)
          case "$5" in
            preflight) echo WDM_LIVE_PAIRS_OK;;
            linked) [[ '${mode}' != bad-receipt ]]; echo same;;
            moved) echo same;;
            fingerprint) if [[ '${mode}' = changed-artifact && -e '${run}/mdo-moved' ]]; then echo changed; else echo original; fi;;
          esac;;
        */mdo-t9-r3-verifier.mjs)
          if [[ $3 = --recheck ]]; then
            echo recheck >> '${trace}'
            echo 'T9_R3_VERIFY phase=recheck result=passed' >> '${run}/verifier.log'
            exit 0
          fi
          echo 'T9_R3_VERIFIER_READY dmit-only=1'
          echo 'T9_R3_VERIFY phase=initial result=passed'
          trap 'exit 0' TERM
          while :; do sleep .1; done;;
        */mdo-t9-r3-wdm.mjs)
          trap 'exit 0' TERM
          trap 'echo cutover >> "${trace}"; echo "T9_R3_CUTOVER version=2 records=1 identity=unchanged"' USR2
          echo "T9_R3_READY role=$3 loopback=1 mode=approved"
          while :; do sleep .1; done;;
        *) exit 1;;
      esac`)
    for (const dir of ['wdm', 'mdo-handoff']) {
      for (const token of ['snapshot.token', 'strm.token']) mark(join(base, dir), token)
    }
    mark(join(base, 'wdm'), 'playback-signing-key')
    mark(join(base, 'code'), 'test-file')
    const sum = createHash('sha256').update('fixture\n').digest('hex')
    writeFileSync(join(base, 'code/SHA256SUMS'), `${sum}  test-file\n`)
    writeFileSync(join(ctl, 'WINDOW7.sha256'), `${sum}  ../code/test-file\n`)
    const script = readFileSync(new URL('./mdo-t9-r3-live-supervisor.sh', import.meta.url), 'utf8')
      .replaceAll(/\/usr\/bin\/(node|setpriv|python3)\b/g, `${bin}/$1`)
    const child = spawn('/bin/bash', ['-c', script, 'test', base, start, start + 600, 'mdo-t9-fixture.service', '1234'],
      { env: { PATH: `${bin}:${process.env.PATH}` }, stdio: 'ignore' })
    const done = once(child, 'exit')
    try {
      await awaitFile(join(run, 'network-ready'))
      assert.equal(existsSync(join(run, 'verifier.log')), false)
      mark(run, 'mdo-sql-ready')
      await awaitFile(join(run, 'ready'))
      mark(run, 'mdo-linked')
      if (mode !== 'bad-receipt') {
        await awaitFile(join(out, 'wdm-cutover-done'))
        mark(run, 'mdo-moved')
      }
      await awaitFile(join(out, mode === 'success' ? 'wdm-recheck-done' : 'wdm-handoff-failed'))
      mark(run, 'mdo-dispatch-stopped')
      assert.equal((await done)[0], mode === 'success' ? 0 : 1)
      assert.equal(existsSync(trace) ? readFileSync(trace, 'utf8') : '', {
        success: 'verify\ncutover\nverify\nrecheck\n',
        'changed-artifact': 'verify\ncutover\nverify\n', 'bad-receipt': '',
      }[mode])
      assert.match(readFileSync(join(run, 'stopped'), 'utf8'), /WDM_R3_WINDOW7_STOPPED rc=[01]/)
      for (const file of ['wdm/snapshot.token', 'wdm/strm.token', 'wdm/playback-signing-key',
        'mdo-handoff/snapshot.token', 'mdo-handoff/strm.token']) assert.equal(existsSync(join(base, file)), false)
    } finally { child.kill('SIGTERM'); await done }
  })
}
