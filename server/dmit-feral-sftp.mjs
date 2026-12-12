import { spawn } from 'node:child_process'
import { isAbsolute, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const MOUNT = '/feral'
const READER = fileURLToPath(new URL('./wdm-dmit-feral-parallel.py', import.meta.url))
export const isFeralPath = path => path === MOUNT || path.startsWith(`${MOUNT}/`)
export class FeralSftpError extends Error {}

function parts(path) {
  const segments = path.slice(1).split('/')
  if (!path.startsWith('/') || segments.some(s => !s || s === '.' || s === '..' || /[\\%\u0000-\u001f\u007f]/u.test(s))) {
    throw new Error('Invalid Feral source path')
  }
  return segments
}

export function createFeralSftpReader({ root, credentialsDirectory, knownHostsHome, run = spawn }) {
  if (![root, credentialsDirectory, knownHostsHome].every(p => p && isAbsolute(p) && resolve(p) === p)) {
    throw new Error('Invalid Feral SFTP configuration')
  }
  const rootParts = parts(root)
  return function open(path, { signal, entry }) {
    const relative = parts(path)
    if (relative.shift() !== 'feral' || !relative.length) throw new Error('Invalid Feral source path')
    if (!Number.isSafeInteger(entry?.size) || entry.size < 0) throw new Error('Invalid Feral source size')
    signal?.throwIfAborted()
    const remote = `/${[...rootParts, ...relative].join('/')}`
    return Readable.from((async function* () {
      const proc = run('/usr/bin/python3', [
        READER, `${knownHostsHome}/.ssh/known_hosts`, `${credentialsDirectory}/feral-curl`, remote, String(entry.size),
      ], { env: { PATH: '/usr/bin:/bin' }, signal, stdio: ['ignore', 'pipe', 'ignore'] })
      let spawnFailed = false
      proc.on('error', () => { spawnFailed = true })
      const closed = new Promise(resolve => proc.once('close', resolve))
      let succeeded = false
      try {
        for await (const chunk of proc.stdout) yield chunk
        const code = await closed
        if (spawnFailed || code !== 0) throw new FeralSftpError('Native Feral SFTP read failed')
        succeeded = true
      } finally {
        if (!succeeded && proc.exitCode === null && proc.signalCode === null) proc.kill()
        await closed
      }
    })(), { objectMode: false })
  }
}
