import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, posix, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { createFileLocation } from './file-location.mjs'
import { createTvHttpServer } from './mdo-tv-http.mjs'
import { createTvNotifier } from './mdo-tv-notify.mjs'
import { createTvSnapshotStore, initializeTvSnapshotLedger } from './mdo-tv-snapshot.mjs'
import { createTvSource, isTvDirectoryPath, readTvOpenApiPage } from './mdo-tv-source.mjs'

const upstream = 'https://open-api.123pan.com'
const configFields = ['accountKey', 'rootFolderId', 'rootIsTv', 'allowedParents', 'stateDir', 'credentialsFile', 'pullTokenFile', 'port']
const visible = (value) => typeof value === 'string' && /^[\x21-\x7e]+$/.test(value)
const absolute = (value) => typeof value === 'string' && isAbsolute(value) && !value.includes('\0')
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function jsonFile(filename, label) {
  try {
    const value = JSON.parse(readFileSync(filename, 'utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error()
    return value
  } catch {
    throw new Error(`Cannot read W1 ${label} JSON`)
  }
}

function loadConfig(filename) {
  if (!absolute(filename)) throw new Error('W1 requires an absolute --config path')
  const config = jsonFile(filename, 'configuration')
  const { accountKey, rootFolderId: root, rootIsTv = false, allowedParents, stateDir, credentialsFile, pullTokenFile, port } = config
  const rootFolderId = typeof root === 'string' || Number.isSafeInteger(root) ? String(root) : ''
  if (Object.keys(config).some((key) => !configFields.includes(key)) ||
      !visible(accountKey) || !/^(0|[1-9]\d*)$/.test(rootFolderId) || typeof rootIsTv !== 'boolean' ||
      !Array.isArray(allowedParents) || !allowedParents.length || !allowedParents.every(isTvDirectoryPath) ||
      new Set(allowedParents).size !== allowedParents.length ||
      ![stateDir, credentialsFile, pullTokenFile].every(absolute) ||
      !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid W1 configuration')
  const { clientID, clientSecret } = jsonFile(credentialsFile, 'credential')
  if (!visible(clientID) || !visible(clientSecret)) throw new Error('Invalid W1 123 credentials')
  let token
  try { token = readFileSync(pullTokenFile, 'utf8').trim() }
  catch { throw new Error('Cannot read W1 pull token file') }
  if (!visible(token)) throw new Error('Invalid W1 pull token')
  return {
    accountKey, rootFolderId, rootIsTv, allowedParents: [...allowedParents].sort(), stateDir: resolve(stateDir),
    clientID, clientSecret, token, port,
  }
}

// Stop the existing process before starting another one on the same stateDir.
function prepareState(stateDir, accountKey, sourceKey) {
  const filename = join(stateDir, 'w1-locator.sqlite')
  const ledgerFile = join(stateDir, 'w1-ledger.sqlite')
  const marker = join(stateDir, 'w1-scope.sha256')
  const identity = digest([accountKey, sourceKey])
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const directory = lstatSync(stateDir)
  if (!directory.isDirectory() || (directory.mode & 0o077) !== 0) {
    throw new Error('W1 stateDir must be a private dedicated directory')
  }
  if (!readdirSync(stateDir).length) {
    writeFileSync(marker, `${identity}\n`, { flag: 'wx', mode: 0o600 })
    initializeTvSnapshotLedger({ ledgerFile, accountKey, sourceKey })
    writeFileSync(filename, '', { flag: 'wx', mode: 0o600 })
  }
  const standalone = (path) => {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    return stat?.isFile() && stat.nlink === 1 && (stat.mode & 0o077) === 0
  }
  const sidecars = [filename, ledgerFile].flatMap((path) => ['-journal', '-wal', '-shm'].map((s) => path + s))
  if (![marker, filename, ledgerFile].every(standalone) || readFileSync(marker, 'utf8') !== `${identity}\n` ||
      sidecars.some((path) => lstatSync(path, { throwIfNoEntry: false }) && !standalone(path))) {
    throw new Error('W1 state is incomplete, unsafe, or belongs to a different scope')
  }
  return { filename, ledgerFile }
}

export async function startRestrictedTv(configFile, { fetchImpl = fetch, notifyEnv = {}, requestIntervalMs = 450 } = {}) {
  const config = loadConfig(configFile)
  const { accountKey, rootFolderId, rootIsTv, allowedParents, stateDir, clientID, clientSecret, token, port } = config
  const sourceKey = digest(rootIsTv ? [clientID, rootFolderId, allowedParents, true] : [clientID, rootFolderId, allowedParents])
  const { filename, ledgerFile } = prepareState(stateDir, accountKey, sourceKey)
  const store = createTvSnapshotStore({ ledgerFile, accountKey, sourceKey })
  const notifier = createTvNotifier({ env: notifyEnv, pullToken: token })

  let gate = Promise.resolve()
  let nextRead = 0
  async function read(path, init) {
    const turn = gate.then(async () => {
      const wait = nextRead - performance.now()
      if (wait > 0) await delay(Math.ceil(wait))
      nextRead = performance.now() + requestIntervalMs
    })
    gate = turn
    await turn
    const response = await fetchImpl(`${upstream}${path}`, {
      ...init, redirect: 'error', signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new Error('W1 123 OpenAPI request failed')
    const body = await response.json()
    if (body?.code !== 0) throw new Error('W1 123 OpenAPI request failed')
    return body.data
  }

  function createReader() {
    let tokenRequest
    async function accessToken() {
      const data = await read('/api/v1/access_token', {
        method: 'POST',
        headers: { Platform: 'open_platform', 'Content-Type': 'application/json' },
        body: JSON.stringify({ clientID, clientSecret }),
      })
      if (!visible(data?.accessToken)) throw new Error('Invalid W1 123 access token')
      return data.accessToken
    }
    return createTvSource({
      rootFolderId, rootIsTv, allowedParents,
      async readPage(args) {
        tokenRequest ??= accessToken()
        return readTvOpenApiPage({ read, token: await tokenRequest, ...args })
      },
    }).listDirectory
  }

  const scope = { id: sourceKey, mount: '/123pan', boundaries: [], tvSync: true }
  let scanReader
  const locator = createFileLocation({
    filename, tvSnapshots: store, fixedTvParents: allowedParents, onTvSnapshot: notifier?.notify,
    async listDir(dir) {
      return (await scanReader(dir)).map((entry) => ({
        name: posix.basename(entry.path), is_dir: entry.isDirectory, tvFileId: entry.fileId,
        tvByteSize: entry.byteSize, modified: entry.modifiedAt, md5: entry.md5,
      }))
    },
  })
  const server = createTvHttpServer({ token, store, accountKey, createReader })
  try {
    server.listen(port)
    await once(server, 'listening')
  } catch (error) {
    locator.close()
    throw error
  }

  let scanning
  let pending = false
  let closing
  function refresh() {
    if (closing) return closing
    pending = true
    scanning ??= (async () => {
      do {
        pending = false
        scanReader = createReader()
        locator.enqueue(scope)
        await locator.idle()
      } while (pending)
      return locator.status(scope.id)
    })().finally(() => { scanning = null; scanReader = null })
    return scanning
  }
  function close() {
    pending = false
    closing ??= (async () => {
      await new Promise((done) => server.close(done))
      try { await scanning; await notifier?.idle() } finally { locator.close() }
    })()
    return closing
  }
  return { server, ready: refresh(), refresh, close }
}

async function main(args) {
  if (args.length !== 2 || args[0] !== '--config') throw new Error('Usage: node server/mdo-tv-restricted.mjs --config /abs/w1.json')
  const instance = await startRestrictedTv(args[1], { notifyEnv: process.env })
  const report = ({ error }) => {
    if (error) console.error('[w1] scan failed; no new snapshot published')
  }
  const reload = () => { void instance.refresh().then(report) }
  const stop = () => {
    process.off('SIGHUP', reload)
    void instance.close()
  }
  process.on('SIGHUP', reload)
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  console.log(`[w1] listening on 127.0.0.1:${instance.server.address().port}`)
  await instance.ready.then(report)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[w1] ${error.message}`)
    process.exitCode = 1
  })
}
