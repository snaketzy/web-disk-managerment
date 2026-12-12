import { createHash, createHmac } from 'node:crypto'
import { once } from 'node:events'
import { constants, fstatSync, closeSync, lstatSync, openSync, readFileSync,
  realpathSync, readdirSync } from 'node:fs'
import { request } from 'node:http'
import { isIP } from 'node:net'
import { extname, isAbsolute, join } from 'node:path'
import { createMock, SCOPE } from './mdo-pan123-tv-mock.mjs'
import { parseStrmPath, StrmError } from '../server/mdo-strm-artifact.mjs'
import { readStrmConfig, startStrmService } from '../server/mdo-strm-http.mjs'

const fail = () => { throw new Error('R3 configuration rejected') }
function check(condition) { if (!condition) fail() }
const uid = process.getuid()
const gid = process.getgid()
const sha256 = value => createHash('sha256').update(value).digest('hex')
const tokenPattern = /^[A-Za-z0-9._~+/-]{16,1024}={0,2}$/

function privateDir(path) {
  const s = lstatSync(path)
  check(isAbsolute(path) && realpathSync(path) === path && s.isDirectory() &&
    s.uid === uid && s.gid === gid && (s.mode & 0o7777) === 0o700)
  return s
}

function readPrivate(path, max = 65536) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    check(s.isFile() && s.nlink === 1 && s.uid === uid && s.gid === gid &&
      (s.mode & 0o7777) === 0o600 && s.size > 0 && s.size <= max)
    const data = readFileSync(fd)
    check(data.length === s.size)
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(data), inode: `${s.dev}:${s.ino}` }
  } finally { closeSync(fd) }
}

function readInputs(root, smoke) {
  const load = name => readPrivate(join(root, name))
  const fixed = load('snapshot.json')
  const manifest = load('approval.json')
  const packet = JSON.parse(fixed.text)
  const approval = JSON.parse(manifest.text)
  const row = packet?.records?.[0]
  const target = parseStrmPath(packet?.relativePath)
  const accountKey = smoke ? 'r3-local-fixture' : 't9-r2-default-123pan'
  check(fixed.inode !== manifest.inode && packet?.sample === (smoke ? 'R3-SMOKE' : 'T9-R2-01') &&
    approval?.sample === packet.sample && packet.snapshotVersion === '1' && approval.snapshotVersion === '1' &&
    Array.isArray(packet.records) && packet.records.length === 1 && row?.accountKey === accountKey &&
    approval.accountKey === accountKey && typeof row.fileId === 'string' && /^[1-9][0-9]{0,18}$/.test(row.fileId) &&
    (smoke || /^[1-9][0-9]{7}$/.test(row.fileId)) && row.fileId === approval.fileId &&
    typeof row.path === 'string' && row.path.startsWith(SCOPE) &&
    row.path.slice(SCOPE.length).split('/').every(part => part && part !== '.' && part !== '..') &&
    !/[\x00-\x1f\\]/.test(row.path) && Number.isSafeInteger(row.byteSize) && row.byteSize > 1 &&
    packet.targetKey === 'tv-strm-test' && approval.targetKey === packet.targetKey &&
    target?.episodeId === '1043' && target.series === 'series-25' &&
    approval.seriesId === 25 && approval.episodeId === 1043)
  const digest = sha256(JSON.stringify(['1', accountKey, row.fileId, row.path, row.byteSize]))
  check(packet.digest === digest && approval.expectedDigest === digest)
  const tokens = ['snapshot.token', 'strm.token'].map(load)
  const [snapshotToken, strmToken] = tokens.map(file => file.text.replace(/\r?\n$/, ''))
  check(tokenPattern.test(snapshotToken) && tokenPattern.test(strmToken) &&
    tokens[0].inode !== tokens[1].inode && snapshotToken !== strmToken)
  return { packet, row, snapshotToken, strmToken }
}

function checkVerifier(path) {
  const s = lstatSync(path)
  check(s.isSocket() && s.uid === uid && s.gid === gid && (s.mode & 0o7777) === 0o600)
}

function verifySource(socketPath, fileId) {
  checkVerifier(socketPath)
  return new Promise((resolve, reject) => {
    const body = JSON.stringify({ fileId })
    const req = request({ socketPath, path: '/r3/verify', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      signal: AbortSignal.timeout(65000) }, res => {
      if (res.statusCode !== 204) {
        res.destroy()
        reject(new StrmError('SOURCE_UNAVAILABLE'))
      } else {
        res.resume()
        resolve()
      }
    })
    req.on('error', () => reject(new StrmError('SOURCE_UNAVAILABLE')))
    req.end(body)
  })
}

async function main() {
  const [role, mode, root] = process.argv.slice(2)
  const localVerifier = mode === '--smoke-local-verifier'
  const smoke = mode === '--smoke-no-upstream' || localVerifier
  check(process.argv.length === 5 && ['snapshot', 'strm'].includes(role) &&
    (smoke || (mode === '--approved-r3' && process.platform === 'linux' && uid === 994 && gid === 992)))
  process.umask(0o077)
  const rootStat = privateDir(root)
  const { packet, row, snapshotToken, strmToken } = readInputs(root, smoke)
  let close
  if (role === 'snapshot') {
    const service = createMock({ token: snapshotToken, accountKey: row.accountKey,
      ledger: { confirmed: true, highWater: 0n, issued: new Set() } })
    const items = [{ path: row.path, fileId: row.fileId, byteSize: String(row.byteSize),
      isDirectory: false, modifiedAt: null, md5: null }]
    check(service.publish({ items, coverage: { kind: 'full' } }) === '1')
    service.setCurrent(items)
    let cutover = false
    process.on('SIGUSR2', () => {
      if (cutover) return
      try {
        const artifact = join(root, 'artifacts', packet.relativePath)
        const stat = lstatSync(artifact)
        check(realpathSync(artifact) === artifact && stat.isFile() && stat.uid === uid &&
          stat.nlink === 1 && (stat.mode & 0o7777) === 0o600 && stat.size > 0)
        const ext = extname(row.path)
        const stem = ext ? row.path.slice(0, -ext.length) : row.path
        const moved = [{ ...items[0], path: `${stem}-r3-moved${ext}` }]
        check(service.publish({ items: moved, coverage: { kind: 'full' } }) === '2')
        service.setCurrent(moved)
        cutover = true
        console.log('T9_R3_CUTOVER version=2 records=1 identity=unchanged')
      } catch {
        console.error('T9_R3_CUTOVER_REJECTED')
      }
    })
    service.server.listen(43132, '127.0.0.1')
    await once(service.server, 'listening')
    close = () => new Promise((resolve, reject) =>
      service.server.close(error => error ? reject(error) : resolve()))
  } else {
    const state = join(root, 'state')
    const artifacts = join(root, 'artifacts')
    for (const path of [state, artifacts]) {
      check(privateDir(path).dev === rootStat.dev && readdirSync(path).length === 0)
    }
    const config = readStrmConfig({ WDM_MDO_STRM_ENABLED: '1', WDM_MDO_STRM_PORT: '43129',
      WDM_MDO_STRM_TOKEN_FILE: join(root, 'strm.token'), WDM_MDO_STRM_DB_FILE: join(state, 'jobs.sqlite'),
      WDM_MDO_STRM_TARGET_ROOT: artifacts, WDM_MDO_STRM_ACCOUNT_KEY: row.accountKey,
      WDM_MDO_STRM_TARGET_KEY: packet.targetKey, WDM_MDO_STRM_APPROVED_SAMPLES:
        JSON.stringify([{ fileId: row.fileId, relativePath: packet.relativePath }]) })
    const socketPath = join(root, 'verify.sock')
    let playback
    let signingKey
    if (!smoke) {
      checkVerifier(socketPath)
      playback = new URL(readPrivate(join(root, 'playback-origin'), 256).text.trim())
      signingKey = readPrivate(join(root, 'playback-signing-key'), 1026).text.replace(/\r?\n$/, '')
      check(playback.protocol === 'https:' && playback.href === `${playback.origin}/` &&
        playback.hostname.includes('.') && !isIP(playback.hostname) && !playback.hostname.startsWith('[') &&
        signingKey.length >= 16 && signingKey !== snapshotToken && signingKey !== strmToken)
    } else if (localVerifier) {
      checkVerifier(socketPath)
      playback = new URL('https://playback.fixture.invalid')
      signingKey = 'r3-synthetic-signing-key'
    }
    const service = await startStrmService(config, async fileId => {
      if ((smoke && !localVerifier) || fileId !== row.fileId) throw new StrmError('SOURCE_UNAVAILABLE')
      await verifySource(socketPath, fileId)
      const sign = createHmac('sha256', signingKey).update(`pan123:file:${fileId}`).digest('hex')
      return `${playback.origin}/api/stream/pan123/${fileId}?sign=${sign}\n`
    }, () => console.error('T9_R3_WORKER_FAULT'))
    close = () => service.close()
  }
  let closing = false
  const stop = () => {
    if (closing) return
    closing = true
    void close().then(() => process.exit(0), () => process.exit(1))
  }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  console.log(`T9_R3_READY role=${role} loopback=1 mode=${smoke ? 'smoke' : 'approved'}`)
}

try { await main() } catch {
  console.error('T9_R3_START_REJECTED')
  process.exitCode = 1
}
