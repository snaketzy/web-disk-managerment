import { randomBytes } from 'node:crypto'
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync,
  readSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, normalize, sep } from 'node:path'
import { tuple } from './mdo-t9-synthetic-upstream.mjs'

const signingPrefix = 'wdm-t9-synthetic-v1:'
const jobId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const [series, episode] = tuple.relativePath.split('/')

function invalidState() {
  throw new Error('Expected a private WDM T-9 synthetic state directory')
}

function privateEntry(path, directory, dev) {
  const stat = lstatSync(path)
  if (!(directory ? stat.isDirectory() : stat.isFile()) || stat.uid !== process.getuid() ||
      (stat.mode & 0o7777) !== (directory ? 0o700 : 0o600) ||
      (dev !== undefined && stat.dev !== dev)) invalidState()
  return stat
}

function privateFile(path, dev) {
  const stat = privateEntry(path, false, dev)
  if (stat.nlink !== 1) invalidState()
  return stat
}

function entries(dir, required, optional = []) {
  const names = readdirSync(dir)
  if (required.some(name => !names.includes(name)) ||
      names.some(name => !required.includes(name) && !optional.includes(name))) invalidState()
  return names
}

function privateHex(path, dev, prefix = '') {
  if (privateFile(path, dev).size !== prefix.length + 65) invalidState()
  const text = readFileSync(path, 'utf8')
  if (!text.startsWith(prefix) || !/^[a-f0-9]{64}\n$/.test(text.slice(prefix.length))) invalidState()
  return text.slice(prefix.length, -1)
}

function validateLedger(path, dev) {
  privateFile(path, dev)
  const fd = openSync(path, 'r')
  try {
    const header = Buffer.alloc(16)
    if (readSync(fd, header, 0, header.length, 0) !== header.length ||
        header.toString('latin1') !== 'SQLite format 3\0') invalidState()
  } finally {
    closeSync(fd)
  }
}

function validateArtifacts(root, dev) {
  privateEntry(root, true, dev)
  const stage = join(root, '.t9-stage')
  const names = entries(root, ['.t9-stage'], [series])
  privateEntry(stage, true, dev)
  const staged = readdirSync(stage)
  if (staged.length > 1 || staged.some(name => !jobId.test(name))) invalidState()
  const stageStat = staged.length ? privateEntry(join(stage, staged[0]), false, dev) : undefined
  let targetStat
  if (names.includes(series)) {
    const dir = join(root, series)
    privateEntry(dir, true, dev)
    if (entries(dir, [], [episode]).includes(episode)) {
      targetStat = privateEntry(join(dir, episode), false, dev)
    }
  }
  const links = stageStat && targetStat && stageStat.ino === targetStat.ino ? 2 : 1
  if ([stageStat, targetStat].some(stat => stat && stat.nlink !== links)) invalidState()
}

export function openLocalState(stateDir, resume) {
  if (stateDir !== undefined && (!isAbsolute(stateDir) || stateDir === sep ||
      stateDir.endsWith(sep) || normalize(stateDir) !== stateDir ||
      realpathSync(dirname(stateDir)) !== dirname(stateDir))) invalidState()
  if (resume && !stateDir) invalidState()
  const root = stateDir ?? mkdtempSync(join(realpathSync(tmpdir()), 'wdm-t9-local-'))
  const state = join(root, 'state')
  const artifacts = join(root, 'artifacts')
  const tokenFile = join(root, 'strm.token')
  const signingFile = join(root, 'fixture-signing-key')
  const db = join(state, 'jobs.sqlite')
  const lock = `${db}.worker-lock`

  if (!resume) {
    if (stateDir) mkdirSync(root, { mode: 0o700 })
    mkdirSync(state, { mode: 0o700 })
    mkdirSync(artifacts, { mode: 0o700 })
    writeFileSync(tokenFile, `${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' })
    writeFileSync(signingFile, `${signingPrefix}${randomBytes(32).toString('hex')}\n`, { mode: 0o600, flag: 'wx' })
  }
  const { dev } = privateEntry(root, true)
  entries(root, ['state', 'artifacts', 'strm.token', 'fixture-signing-key'])
  privateHex(tokenFile, dev)
  const signingSecret = privateHex(signingFile, dev, signingPrefix)
  if (resume) {
    privateEntry(state, true, dev)
    const journals = ['jobs.sqlite-journal', 'jobs.sqlite.worker-lock-journal']
    const names = entries(state, ['jobs.sqlite', 'jobs.sqlite.worker-lock'], journals)
    for (const name of journals) {
      if (names.includes(name)) privateFile(join(state, name), dev)
    }
    validateLedger(db, dev)
    // The SQLite lock is deliberately an empty file unless its implementation changes.
    privateFile(lock, dev)
    validateArtifacts(artifacts, dev)
  }
  return { root, artifacts, tokenFile, signingSecret, db }
}
