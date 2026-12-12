import { spawn } from 'node:child_process'
import { Resolver } from 'node:dns/promises'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { chmod, chown, lstat, open, readlink, realpath, unlink } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { pathToFileURL } from 'node:url'
import { parseEnv } from 'node:util'
import { approvedRecord, cdnUrl, exactBody, mountCredentials, officialOrigin,
  publicIPv4 } from './mdo-t9-r2-policy.mjs'

const existing = '/var/tmp/mdo-t9-runtime.ntR9Fo'
const runtime = '/run/wdm-t9-r2'
const socket = `${runtime}/range.sock`
const envFile = '/opt/web-disk-manager/.env'
const uid = 994
const gid = 992
const insist = condition => { if (!condition) throw new Error('T9_R2_REJECTED') }

async function privateFile(path, owner, group, max = 65536) {
  insist(await realpath(path) === path)
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = await fd.stat()
    insist(s.isFile() && s.uid === owner && (group === undefined || s.gid === group) &&
      s.nlink === 1 && (s.mode & 0o7777) === 0o600 && s.size > 0 && s.size <= max)
    const buf = Buffer.alloc(s.size + 1)
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0)
    insist(bytesRead === s.size)
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, bytesRead)),
      inode: `${s.dev}:${s.ino}` }
  } finally {
    await fd.close()
  }
}

function send(request, url, options, report) {
  return new Promise((resolve, reject) => {
    const req = request(url, { ...options, agent: false, signal: AbortSignal.timeout(8000) }, resolve)
    let tcpConnected = false
    let tlsVerified = false
    req.once('socket', stream => {
      stream.once('connect', () => {
        tcpConnected = true
        report?.('tcp', 'result=connected')
      })
      stream.once('secureConnect', () => {
        tlsVerified = stream.authorized
        report?.('tls', tlsVerified ? 'result=verified' : 'result=unauthorized')
      })
    })
    req.on('error', error => {
      const code = /^[A-Z0-9_]{1,45}$/.test(error.code ?? '') ? error.code : 'UNKNOWN'
      report?.(tlsVerified ? 'http' : tcpConnected ? 'tls' : 'tcp', `result=error code=${code}`)
      reject(error)
    })
    req.end(options.body)
  })
}

async function pinnedHttps(url, options = {}, report) {
  const resolver = new Resolver({ timeout: 2500, tries: 1 })
  let addresses
  try {
    addresses = await resolver.resolve4(url.hostname)
    insist(addresses.length > 0 && addresses.every(publicIPv4))
  } catch (error) {
    const code = /^[A-Z0-9_]{1,45}$/.test(error.code ?? '') ? error.code : 'ADDRESS_REJECTED'
    report?.('dns', `result=error code=${code}`)
    throw error
  }
  report?.('dns', 'result=resolved public-ipv4=1')
  return send(httpsRequest, url, { ...options, rejectUnauthorized: true, servername: url.hostname,
    family: 4, autoSelectFamily: false, lookup(host, opts, done) {
      if (host !== url.hostname || opts.all) return done(new Error('T9_R2_DNS_MISMATCH'))
      done(null, addresses[0], 4)
    } }, report)
}

async function json(response, max) {
  if (response.statusCode !== 200 || response.headers['content-encoding']) {
    response.destroy()
    insist(false)
  }
  return JSON.parse((await exactBody(response, max)).toString('utf8'))
}

async function resolveOfficial(record, config) {
  insist(new URL(config.OPENLIST_ORIGIN || config.OPENLIST_URL).href === 'http://127.0.0.1:5244/' &&
    config.OPENLIST_TOKEN && !config.PAN123_CLIENT_ID && !config.PAN123_CLIENT_SECRET)
  const mounts = await json(await send(httpRequest, new URL('http://127.0.0.1:5244/api/admin/storage/list'),
    { headers: { Authorization: config.OPENLIST_TOKEN,
      ...(config.OPENLIST_HOST ? { Host: config.OPENLIST_HOST } : {}) } }), 1024 * 1024)
  const { clientId, clientSecret } = mountCredentials(mounts, record)
  const read = async (path, options = {}) => {
    const response = await json(await pinnedHttps(new URL(path, officialOrigin), { ...options,
      headers: { Platform: 'open_platform', 'Content-Type': 'application/json', ...options.headers } }), 65536)
    insist(response.code === 0)
    return response.data
  }
  const { accessToken } = await read('/api/v1/access_token', {
    method: 'POST', body: JSON.stringify({ clientID: clientId, clientSecret }),
  })
  insist(typeof accessToken === 'string' && accessToken.length > 0)
  const { url } = await read(`/api/v1/direct-link/url?fileID=${record.fileId}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  return url
}

async function approvedInputs() {
  const [raw, fixed, approved, env] = await Promise.all([
    privateFile(`${existing}/evidence/T9-R2-01-official.json`, 0, 0),
    privateFile(`${existing}/mdo/T9-R2-01-snapshot.json`, 995, 993),
    privateFile(`${existing}/mdo/T9-R2-01-approval.json`, 995, 993),
    privateFile(envFile, 0),
  ])
  insist(new Set([raw.inode, fixed.inode, approved.inode]).size === 3)
  return { record: approvedRecord(JSON.parse(raw.text), JSON.parse(fixed.text), JSON.parse(approved.text)),
    config: parseEnv(env.text) }
}

export async function prepareR3OfficialSource() {
  insist(process.platform === 'linux' && process.getuid() === 0)
  const { record, config } = await approvedInputs()
  const { fileId, byteSize } = record
  return Object.freeze({ fileId, byteSize, async resolve() {
    return cdnUrl(await resolveOfficial(record, config), config.PAN123_AUTH_KEY?.trim()).href
  } })
}

// The isolated child gets only a fixed socket request, never the URL, ID or credentials.
const probe = `
import { execFileSync } from 'node:child_process'
import { readlinkSync } from 'node:fs'
import { request } from 'node:http'
const ip = (...args) => JSON.parse(execFileSync('ip', ['-j', ...args], { encoding: 'utf8' }))
const links = ip('link', 'show').map(link => link.ifname)
const namespace = readlinkSync('/proc/self/ns/net')
if (process.getuid() !== 994 || process.getgid() !== 992 ||
    namespace === process.argv[2] || !/^net:\\[\\d+\\]$/.test(namespace) ||
    links.length !== 1 || links[0] !== 'lo' ||
    ['-4', '-6'].some(family => ip(family, 'route', 'show', 'table', 'all')
      .some(route => route.dst === 'default'))) process.exit(1)
console.log('T9_R2_PROBE isolated=1 ' + namespace)
const req = request({ socketPath: process.argv[1], method: 'GET', path: '/range',
  signal: AbortSignal.timeout(15000) }, res => {
  res.resume()
  res.on('end', () => { process.exitCode = res.statusCode === 204 ? 0 : 1 })
  res.on('error', () => { process.exitCode = 1 })
})
req.on('error', () => { process.exitCode = 1 })
req.end()
`

async function serveRange(gate) {
  const server = createServer({ requestTimeout: 15000, headersTimeout: 4000 }, async (req, res) => {
    if (req.method !== 'GET' || req.url !== '/range' || req.headers['content-length'] !== undefined ||
        req.headers['transfer-encoding'] !== undefined) return res.writeHead(403).end()
    try {
      await gate.read()
      res.writeHead(204).end()
    } catch {
      res.writeHead(502).end()
    }
  })
  server.on('connect', (_req, client) => client.destroy())
  server.on('upgrade', (_req, client) => client.destroy())
  try {
    server.listen(socket)
    await once(server, 'listening')
    await chmod(socket, 0o600)
    await chown(socket, uid, gid)
    const child = spawn('unshare', ['--net', '--pid', '--fork', '--kill-child=SIGKILL',
      'setpriv', `--reuid=${uid}`, `--regid=${gid}`, '--clear-groups', '--no-new-privs',
      '--bounding-set=-all', '--inh-caps=-all', '--ambient-caps=-all',
      process.execPath, '--input-type=module', '-e', probe, socket, await readlink('/proc/self/ns/net')],
    { cwd: '/', stdio: ['ignore', 'inherit', 'ignore'] })
    const [code] = await once(child, 'close')
    insist(code === 0)
  } finally {
    gate.revoke()
    if (server.listening) {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
    }
    await unlink(socket).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}

async function main(updatePhase) {
  insist(process.argv.length === 3 && process.argv[2] === '--smoke-no-upstream' &&
    process.platform === 'linux' && process.getuid() === 0 &&
    process.stdin.isTTY && process.stdout.isTTY && process.env.RUNTIME_DIRECTORY === runtime)
  const dir = await lstat(runtime)
  insist(dir.isDirectory() && dir.uid === 0 && dir.gid === 0 && (dir.mode & 0o7777) === 0o711 &&
    await realpath(runtime) === runtime)
  updatePhase('socket-smoke')
  let calls = 0
  await serveRange({ async read() { insist(++calls === 1) }, revoke() {} })
  insist(calls === 1)
  console.log('T9_R2_SMOKE_PASS no-upstream=1 socket=removed')
}

let phase = 'local-preflight'
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main(value => { phase = value })
  } catch {
    console.error(`T9_R2_STOP phase=${phase}`)
    process.exitCode = 1
  }
}
