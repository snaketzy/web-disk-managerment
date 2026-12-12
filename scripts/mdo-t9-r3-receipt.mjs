import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { extname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { jobIdPattern } from '../server/mdo-strm-artifact.mjs'
import { account as liveAccount, sample as liveSample } from './mdo-t9-r2-policy.mjs'

const targetKey = 'tv-strm-test'
const relativePath = 'series-25/ep-1043.strm'
const identityFields = ['jobId', 'bindingRevision', 'episodeId', 'accountKey', 'targetKey', 'relativePath']

function requireReceipt(condition) {
  if (!condition) throw new Error('R3 receipt or private evidence rejected')
}

function readText(path, { privateFile = false, uid } = {}) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    requireReceipt(s.isFile() && s.nlink === 1 && s.size > 0 && s.size <= 65536 &&
      (!privateFile || (s.mode & 0o7777) === 0o600) && (uid === undefined || uid === s.uid))
    const bytes = readFileSync(fd)
    requireReceipt(bytes.length === s.size)
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } finally { closeSync(fd) }
}

function approvedIdentity(snapshotPath, approvalPath, version, live = false, uid) {
  const fixed = lstatSync(snapshotPath)
  const independent = lstatSync(approvalPath)
  requireReceipt(fixed.dev !== independent.dev || fixed.ino !== independent.ino)
  const snapshot = JSON.parse(readText(snapshotPath, { privateFile: true, uid }))
  const approval = JSON.parse(readText(approvalPath, { privateFile: true, uid }))
  const row = snapshot.records?.[0]
  requireReceipt(snapshot.sample === (live ? liveSample : 'R3-SMOKE') && approval.sample === snapshot.sample &&
    snapshot.snapshotVersion === version && approval.snapshotVersion === version &&
    snapshot.targetKey === targetKey && approval.targetKey === targetKey &&
    snapshot.relativePath === relativePath && approval.seriesId === 25 && approval.episodeId === 1043 &&
    Array.isArray(snapshot.records) && snapshot.records.length === 1 &&
    row?.accountKey === (live ? liveAccount : 'r3-local-fixture') && row.accountKey === approval.accountKey &&
    typeof row.fileId === 'string' && /^[1-9]\d{0,18}$/.test(row.fileId) && row.fileId === approval.fileId &&
    typeof row.path === 'string' && row.path.startsWith(live ? '/123pan/tv/' : '/123pan/tv/Synthetic/') &&
    Number.isSafeInteger(row.byteSize) && row.byteSize > 1)
  const digest = createHash('sha256')
    .update(JSON.stringify([version, row.accountKey, row.fileId, row.path, row.byteSize])).digest('hex')
  requireReceipt(snapshot.digest === digest && approval.expectedDigest === digest)
  return row
}

export function validateLivePairs(base, { workerUid = 994, handoffUid = 995 } = {}) {
  const worker = join(base, 'wdm')
  const handoff = join(base, 'mdo-handoff')
  const original = approvedIdentity(join(worker, 'snapshot.json'), join(worker, 'approval.json'),
    '1', true, workerUid)
  const first = approvedIdentity(join(handoff, 'snapshot-v1.json'), join(handoff, 'approval-v1.json'),
    '1', true, handoffUid)
  const next = approvedIdentity(join(handoff, 'snapshot-v2.json'), join(handoff, 'approval-v2.json'),
    '2', true, handoffUid)
  for (const key of ['accountKey', 'fileId', 'byteSize']) {
    requireReceipt(first[key] === original[key] && next[key] === original[key])
  }
  const ext = extname(original.path)
  requireReceipt(ext === '.mp4' && first.path === original.path &&
    next.path === `${original.path.slice(0, -ext.length)}-r3-moved${ext}`)
  return { first, next }
}

export function validateR3Receipt({ stdout, event, snapshotPath, approvalPath, dbPath, liveIdentity }) {
  requireReceipt(event === 'linked' || event === 'moved')
  const version = event === 'linked' ? '1' : '2'
  requireReceipt(typeof stdout === 'string' && Buffer.byteLength(stdout) <= 65536)
  const response = stdout.trim().split('\n').map(line => JSON.parse(line)).at(-1)
  const j = response?.job
  requireReceipt(response?.event === event && response.storage === 'mysql' &&
    response.phase === (event === 'linked' ? 'resume' : 'move') && response.snapshotVersion === version &&
    response.counts?.bindings === 1 && response.counts?.jobs === 1 && response.counts?.effectiveLinks === 1 &&
    typeof j?.jobId === 'string' && jobIdPattern.test(j.jobId) &&
    typeof j.bindingRevision === 'string' && j.bindingRevision.length > 0 &&
    j.state === 'linked' && j.episodeId === '1043' && j.seriesId === 25 &&
    j.targetKey === targetKey && j.relativePath === relativePath && !Object.hasOwn(j, 'fileId'))

  const expected = liveIdentity ?? approvedIdentity(snapshotPath, approvalPath, version)
  requireReceipt(j.accountKey === expected.accountKey)
  const s = lstatSync(dbPath)
  requireReceipt(isAbsolute(dbPath) && realpathSync(dbPath) === dbPath && s.isFile() &&
    s.nlink === 1 && (s.mode & 0o7777) === 0o600)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    // The isolated WDM ledger, not the redacted MDO log, proves the source file identity.
    const rows = db.prepare(`SELECT jobId, bindingRevision, episodeId, accountKey, fileId,
      targetKey, relativePath, state, digest FROM jobs LIMIT 2`).all()
    const row = rows[0]
    requireReceipt(rows.length === 1 && row.state === 'succeeded' && /^[0-9a-f]{64}$/.test(row.digest) &&
      row.fileId === expected.fileId && identityFields.every(field => row[field] === j[field]))
    return identityFields.map(field => j[field])
  } finally { db.close() }
}

function fingerprint(base) {
  const path = join(base, 'wdm/artifacts', relativePath)
  requireReceipt(realpathSync(path) === path)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd, { bigint: true })
    requireReceipt(s.isFile() && s.uid === 994n && s.gid === 992n && s.nlink === 1n &&
      (s.mode & 0o7777n) === 0o600n && s.size > 0n && s.size <= 1024n)
    const bytes = readFileSync(fd)
    const end = fstatSync(fd, { bigint: true })
    requireReceipt(BigInt(bytes.length) === s.size && s.mtimeNs === end.mtimeNs && s.ctimeNs === end.ctimeNs)
    return [s.dev, s.ino, s.mtimeNs].map(String).concat(createHash('sha256').update(bytes).digest('hex'))
  } finally { closeSync(fd) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const live = process.argv[2] === '--live'
  try {
    const args = process.argv.slice(live ? 3 : 2)
    const [base, event] = args
    const name = live ? /^\/var\/tmp\/wdm-t9-r3-prep\.[A-Za-z0-9]{8}$/ :
      /^\/var\/tmp\/wdm-t9-r3-syn\.[A-Za-z0-9]{8}$/
    requireReceipt(args.length === 2 && name.test(base) && realpathSync(base) === base && process.getuid() === 0)
    if (live && event === 'preflight') {
      validateLivePairs(base)
      console.log('WDM_LIVE_PAIRS_OK')
    } else if (live && event === 'fingerprint') {
      console.log(JSON.stringify(fingerprint(base)))
    } else {
    requireReceipt(event === 'linked' || event === 'moved')
    const phase = event === 'linked' ? 'resume' : 'move'
    const version = event === 'linked' ? '1' : '2'
    const handoff = join(base, 'mdo-handoff')
    const stdout = readText(join(base, live ? 'control/window7' : 'control/window6', `mdo-${phase}.log`), { uid: 0 })
    const pairs = live ? validateLivePairs(base) : undefined
    const identity = validateR3Receipt({ stdout, event,
      snapshotPath: join(handoff, `snapshot-v${version}.json`),
      approvalPath: join(handoff, `approval-v${version}.json`),
      dbPath: join(base, 'wdm/state/jobs.sqlite'),
      liveIdentity: event === 'linked' ? pairs?.first : pairs?.next })
    console.log(JSON.stringify(identity))
    }
  } catch {
    console.error(live ? 'WDM_LIVE_RECEIPT_REJECTED' : 'WDM_SYN_RECEIPT_REJECTED')
    process.exitCode = 1
  }
}
