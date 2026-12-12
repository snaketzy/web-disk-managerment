import { constants, createWriteStream } from 'node:fs'
import { chmod, lstat, mkdtemp, open, realpath, rm, link } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'

const [directory, digest, ...extra] = process.argv.slice(2)
const abort = new AbortController()
const timer = setTimeout(() => abort.abort(new Error('Binary transfer timed out')), 5 * 60 * 1000)
const stop = () => abort.abort(new Error('Binary installation interrupted'))
process.once('SIGTERM', stop)
process.once('SIGINT', stop)

async function verify(path, expectedMode) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.uid !== process.getuid() ||
        (expectedMode != null && (stat.mode & 0o7777) !== expectedMode)) {
      throw new Error('Unexpected binary type, owner or permissions')
    }
    const hash = createHash('sha256')
    for await (const chunk of file.createReadStream({ autoClose: false, signal: abort.signal })) hash.update(chunk)
    if (hash.digest('hex') !== digest) throw new Error('OpenList SHA-256 mismatch')
  } finally {
    await file.close()
  }
}

async function install() {
  if (!directory || !isAbsolute(directory) || !/^[a-f0-9]{64}$/.test(digest ?? '') || extra.length) {
    throw new Error('Usage: node install-hk-openlist.mjs ABSOLUTE_RELEASE_DIR LOWERCASE_SHA256 < OPENLIST_BINARY')
  }
  const root = await realpath(directory)
  const attr = await lstat(root)
  if (root !== resolve(directory) || root === '/run' || root.startsWith('/run/') ||
      !attr.isDirectory() || attr.uid !== process.getuid() || (attr.mode & 0o7777) !== 0o700) {
    throw new Error('Release directory must be a real, private (0700) disk directory owned by the installer, outside /run')
  }

  const work = await mkdtemp(join(root, '.install-'))
  const staging = join(work, 'openlist')
  const release = join(root, `openlist-${digest}`)
  try {
    await pipeline(process.stdin, createWriteStream(staging, { flags: 'wx', mode: 0o600 }), { signal: abort.signal })
    await verify(staging)
    abort.signal.throwIfAborted()
    await chmod(staging, 0o500)
    abort.signal.throwIfAborted()
    try {
      // Both paths are on the same filesystem; link publishes without replacing another release.
      await link(staging, release)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      await verify(release, 0o500)
    }
  } finally {
    await rm(work, { recursive: true, force: true })
  }
  return release
}

try {
  console.log(await install())
} catch (error) {
  console.error(`OpenList install failed: ${(abort.signal.reason ?? error).message}`)
  process.exitCode = 1
} finally {
  clearTimeout(timer)
  process.removeListener('SIGTERM', stop)
  process.removeListener('SIGINT', stop)
}
