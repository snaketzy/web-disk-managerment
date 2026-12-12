import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { chmod, chown, lstat, readFile, realpath, unlink } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { cdnUrl } from './mdo-t9-r2-policy.mjs'
import { prepareR3OfficialSource } from './mdo-t9-r2-run.mjs'

const check = condition => { if (!condition) throw new Error('T9_R3_VERIFIER_REJECTED') }
const pass = 'T9_R3_DMIT_OK tls=verified status=206 bytes=1\n'
const workerUid = 994
const workerGid = 992

export function dmitOnlyCheck(source, relay) {
  return async () => {
    const url = cdnUrl(await source.resolve()).href
    await relay({ url, byteSize: source.byteSize })
  }
}

async function readObject(req) {
  const length = req.headers['content-length']
  if (req.headers['content-type'] !== 'application/json' || !/^[1-9][0-9]{0,2}$/.test(length ?? '') ||
      Number(length) > 128 || req.headers['transfer-encoding'] !== undefined) return null
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > Number(length)) return null
    chunks.push(chunk)
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
}

export function createR3Verifier({ fileId, verify, report = () => {} }) {
  let initial = 'ready'
  let recheckUsed = false
  function handler(control) {
    return async (req, res) => {
      const end = status => res.writeHead(status, { 'Cache-Control': 'no-store' }).end()
      if (req.method !== 'POST' || req.url !== (control ? '/r3/recheck' : '/r3/verify')) {
        req.resume()
        return end(403)
      }
      let body
      try { body = await readObject(req) } catch { return end(400) }
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          Object.keys(body).length !== (control ? 0 : 1) ||
          (!control && body.fileId !== fileId)) return end(403)
      if (control ? initial !== 'passed' || recheckUsed : initial !== 'ready') return end(409)
      if (control) recheckUsed = true
      else initial = 'running'
      const phase = control ? 'recheck' : 'initial'
      try {
        await verify()
        if (!control) initial = 'passed'
        report(phase, 'passed')
        end(204)
      } catch {
        if (!control) initial = 'failed'
        report(phase, 'failed')
        end(502)
      }
    }
  }
  function server(control) {
    const result = createServer({ requestTimeout: 5000, headersTimeout: 4000 }, handler(control))
    result.on('connect', (_req, socket) => socket.destroy())
    result.on('upgrade', (_req, socket) => socket.destroy())
    return result
  }
  return { worker: server(false), control: server(true) }
}

function relayToDmit(knownHosts, probe) {
  const command = `exec /usr/bin/timeout 25s /usr/bin/python3 -I -c "import base64; exec(base64.b64decode('${probe}'))"`
  return async payload => new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/ssh', [
      '-T', '-F', '/dev/null', '-i', '/root/.ssh/id_ed25519_dmit',
      '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', `UserKnownHostsFile=${knownHosts}`, '-o', 'GlobalKnownHostsFile=/dev/null',
      '-o', 'HostKeyAlgorithms=ssh-ed25519', '-o', 'IdentitiesOnly=yes',
      '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=8',
      'root@191.222.217.24', command,
    ], { env: { PATH: '/usr/bin:/bin' }, stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 33000, killSignal: 'SIGKILL' })
    let stdout = ''
    child.stdout.on('data', data => {
      stdout += data
      if (stdout.length > 256) child.kill('SIGKILL')
    })
    child.on('error', reject)
    child.stdin.on('error', reject)
    child.on('close', code => {
      if (code === 0 && stdout === pass) resolve()
      else reject(new Error('T9_R3_DMIT_PROBE_FAILED'))
    })
    child.stdin.end(JSON.stringify(payload))
  })
}

async function directory(path, uid, gid) {
  check(isAbsolute(path) && await realpath(path) === path)
  const s = await lstat(path)
  check(s.isDirectory() && (s.mode & 0o7777) === 0o700 && s.uid === uid && s.gid === gid)
}

async function rootFile(path) {
  check(isAbsolute(path) && await realpath(path) === path && !/[\s\x00-\x1f]/.test(path))
  const s = await lstat(path)
  check(s.isFile() && s.nlink === 1 && s.uid === 0 && (s.mode & 0o7777) === 0o600 &&
    s.size > 0 && s.size <= 65536)
}

async function serve(workerRoot, controlRoot, knownHosts) {
  await directory(workerRoot, workerUid, workerGid)
  await directory(controlRoot, 0, 0)
  await rootFile(knownHosts)
  await rootFile('/root/.ssh/id_ed25519_dmit')
  const probe = await readFile(new URL('./mdo-t9-r3-dmit-probe.py', import.meta.url), 'base64')
  const source = await prepareR3OfficialSource()
  const relay = relayToDmit(knownHosts, probe)
  const { worker, control } = createR3Verifier({ fileId: source.fileId, verify: dmitOnlyCheck(source, relay),
    report: (phase, result) => console.log(`T9_R3_VERIFY phase=${phase} result=${result}`) })
  const entries = [[worker, join(workerRoot, 'verify.sock')], [control, join(controlRoot, 'recheck.sock')]]
  const started = []
  let stopping = false
  const close = async () => {
    if (stopping) return
    stopping = true
    for (const [server, path] of started.reverse()) {
      await new Promise(resolve => server.close(resolve))
      await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error })
    }
  }
  try {
    for (const [server, path] of entries) {
      server.listen(path)
      await once(server, 'listening')
      started.push([server, path])
      await chmod(path, 0o600)
      if (server === worker) await chown(path, workerUid, workerGid)
    }
  } catch (error) {
    await close()
    throw error
  }
  const stop = () => { void close().catch(() => { process.exitCode = 1 }) }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
  console.log('T9_R3_VERIFIER_READY dmit-only=1')
}

async function triggerRecheck(controlRoot) {
  await directory(controlRoot, 0, 0)
  await new Promise((resolve, reject) => {
    const req = request({ socketPath: join(controlRoot, 'recheck.sock'), path: '/r3/recheck',
      method: 'POST', signal: AbortSignal.timeout(65000),
      headers: { 'Content-Type': 'application/json', 'Content-Length': 2 } }, res => {
      res.resume()
      if (res.statusCode === 204) resolve()
      else reject(new Error('T9_R3_RECHECK_FAILED'))
    })
    req.on('error', reject)
    req.end('{}')
  })
  console.log('T9_R3_RECHECK_OK')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    check(process.platform === 'linux' && process.getuid() === 0 && process.getgid() === 0)
    process.umask(0o077)
    if (process.argv.length === 6 && process.argv[2] === '--approved-r3') await serve(...process.argv.slice(3))
    else if (process.argv.length === 4 && process.argv[2] === '--recheck') await triggerRecheck(process.argv[3])
    else check(false)
  } catch {
    console.error('T9_R3_VERIFIER_STOP')
    process.exitCode = 1
  }
}
