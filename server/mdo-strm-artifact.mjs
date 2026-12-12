import { createHash } from 'node:crypto'
import { constants, closeSync, fsyncSync, fstatSync, linkSync, lstatSync, mkdirSync,
  openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize } from 'node:path'

export const sha256 = content => createHash('sha256').update(content).digest('hex')
export const jobIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
export const isEntityId = value => typeof value === 'string' &&
  /^[1-9][0-9]{0,9}$/.test(value) && Number(value) <= 4294967295
export const isFileId = value => typeof value === 'string' && /^[1-9][0-9]{0,31}$/.test(value)

export function parseStrmPath(path) {
  const match = typeof path === 'string' && /^series-([0-9]+)\/ep-([0-9]+)\.strm$/.exec(path)
  return match && isEntityId(match[1]) && isEntityId(match[2])
    ? { series: `series-${match[1]}`, name: `ep-${match[2]}.strm`, episodeId: match[2] }
    : null
}

export class StrmError extends Error {
  constructor(code, transient = false) {
    super(code)
    this.code = code
    this.transient = transient
  }
}

function statIfExists(path) {
  try {
    return lstatSync(path, { bigint: true })
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

const isPrivate = stat => stat.uid === BigInt(process.getuid()) && !(stat.mode & 0o077n)
const sameInode = (a, b) => a.dev === b.dev && a.ino === b.ino
const conflict = () => new StrmError('TARGET_CONFLICT')
const unavailable = () => new StrmError('STORAGE_UNAVAILABLE')

function withFile(path, flags, fn) {
  const fd = openSync(path, flags | constants.O_NOFOLLOW, 0o600)
  try {
    return fn(fd)
  } finally {
    closeSync(fd)
  }
}

function syncDir(path) {
  withFile(path, constants.O_RDONLY | constants.O_DIRECTORY, fsyncSync)
}

export function assertPrivateRoot(root) {
  if (typeof root !== 'string' || !isAbsolute(root) || root === '/' ||
      normalize(root) !== root || realpathSync(root) !== root) throw unavailable()
  const stat = statIfExists(root)
  if (!stat?.isDirectory() || !isPrivate(stat)) throw unavailable()
  return stat
}

function privateDir(path, device, occupied) {
  try {
    mkdirSync(path, { mode: 0o700 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
  const stat = statIfExists(path)
  if (!stat?.isDirectory() || !isPrivate(stat)) throw occupied()
  if (stat.dev !== device) throw unavailable()
  return stat
}

function matches(path, stat, digest) {
  if (!stat?.isFile() || !isPrivate(stat) || stat.size > 8192n) return false
  return withFile(path, constants.O_RDONLY | constants.O_NONBLOCK, fd =>
    sameInode(stat, fstatSync(fd, { bigint: true })) && sha256(readFileSync(fd)) === digest)
}

export function createStrmArtifact(root, { afterLink } = {}) {
  const rootStat = assertPrivateRoot(root)
  const stageDir = join(root, '.t9-stage')
  const stageStat = privateDir(stageDir, rootStat.dev, unavailable)
  syncDir(root)

  function validateRoot() {
    const currentStage = statIfExists(stageDir)
    if (!sameInode(assertPrivateRoot(root), rootStat) || !currentStage?.isDirectory() ||
        !isPrivate(currentStage) || !sameInode(currentStage, stageStat)) throw unavailable()
  }

  function paths(job) {
    const path = parseStrmPath(job.relativePath)
    if (!path || !jobIdPattern.test(job.jobId)) throw unavailable()
    const dir = join(root, path.series)
    return { dir, target: join(dir, path.name), stage: join(stageDir, job.jobId) }
  }

  function recover({ dir, target, stage }, digest) {
    const destStat = statIfExists(target)
    if (!destStat) return false
    const tempStat = statIfExists(stage)
    if (!tempStat?.isFile() || !sameInode(tempStat, destStat) ||
        !matches(target, destStat, digest)) throw conflict()
    syncDir(dir)
    syncDir(stageDir)
    return true
  }

  return {
    recover(job, digest) {
      validateRoot()
      const p = paths(job)
      const dir = statIfExists(p.dir)
      if (!dir) return false
      if (!dir.isDirectory() || !isPrivate(dir)) throw conflict()
      if (dir.dev !== rootStat.dev) throw unavailable()
      return recover(p, digest)
    },
    write(job, content, digest) {
      validateRoot()
      if (typeof content !== 'string' || !content.length ||
          Buffer.byteLength(content) > 8192 || sha256(content) !== digest) throw unavailable()
      const p = paths(job)
      privateDir(p.dir, rootStat.dev, conflict)
      syncDir(dirname(p.dir))
      if (recover(p, digest)) return 'recovered'
      const temp = statIfExists(p.stage)
      if (temp && !matches(p.stage, temp, digest)) {
        // A killed process can leave a partial stage, but never rewrite a linked inode.
        if (!temp.isFile() || !isPrivate(temp) || temp.nlink !== 1n) throw unavailable()
        unlinkSync(p.stage)
      }
      if (!statIfExists(p.stage)) {
        withFile(p.stage, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, fd => {
          writeFileSync(fd, content)
          fsyncSync(fd)
        })
      } else {
        withFile(p.stage, constants.O_RDONLY, fsyncSync)
      }
      syncDir(stageDir)
      try {
        linkSync(p.stage, p.target)
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
        if (recover(p, digest)) return 'recovered'
        throw conflict()
      }
      afterLink?.()
      if (!recover(p, digest)) throw unavailable()
      return 'created'
    },
    cleanup(job, digest) {
      validateRoot()
      const p = paths(job)
      if (!this.recover(job, digest)) return
      unlinkSync(p.stage)
      syncDir(stageDir)
    },
  }
}
