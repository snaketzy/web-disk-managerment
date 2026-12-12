import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import { openLocalState } from './mdo-t9-strm-local-state.mjs'
import {
  ClientID, installEgressGuard, openList, openListToken, playbackOrigin, syntheticFetch, tuple,
} from './mdo-t9-synthetic-upstream.mjs'

const { values: { port, 'state-dir': stateDir, resume, 'crash-after-link': crashAfterLink } } = parseArgs({
  options: {
    port: { type: 'string', default: '43129' },
    'state-dir': { type: 'string' },
    resume: { type: 'boolean' },
    'crash-after-link': { type: 'boolean' },
  },
})
if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) throw new Error('Use --port 1..65535')
if (resume && !stateDir) throw new Error('--resume requires --state-dir')
if (crashAfterLink && (!stateDir || resume)) {
  throw new Error('--crash-after-link requires a new --state-dir without --resume')
}

// The normal entry keeps its dotenv behavior. This launcher never loads the real module.
const noDotenv = 'data:text/javascript,export default {config: () => ({parsed: {}})}'
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'dotenv') return { url: noDotenv, shortCircuit: true }
    if (specifier.startsWith('dotenv/')) throw new Error('Synthetic fixture forbids dotenv')
    return next(specifier, context)
  },
})
installEgressGuard((input, init) => {
  if (input !== `${openList}/api/admin/storage/list`) {
    console.log('[wdm-t9-local] synthetic playback request')
  }
  return syntheticFetch(input, init)
})

// Never let inherited service variables select credentials, endpoints, state, or other listeners.
for (const name of Object.keys(process.env)) delete process.env[name]
process.umask(0o077)
const { root, artifacts, tokenFile, signingSecret, db } = openLocalState(stateDir, resume)
if (crashAfterLink) {
  const link = fs.linkSync
  const stage = join(artifacts, '.t9-stage')
  const target = join(artifacts, tuple.relativePath)
  fs.linkSync = (from, to) => {
    link(from, to)
    if (to === target && dirname(from) === stage) {
      try {
        fs.writeSync(2, '[wdm-t9-local] post-link crash\n')
      } finally {
        process.kill(process.pid, 'SIGKILL')
      }
    }
  }
  syncBuiltinESMExports()
}
Object.assign(process.env, {
  NODE_ENV: 'production',
  OPENLIST_URL: openList, OPENLIST_TOKEN: openListToken,
  STRM_SIGN_SECRET: signingSecret, STRM_FILE_ID_ORIGIN: playbackOrigin,
  WDM_MDO_STRM_ONLY: '1', WDM_MDO_STRM_ENABLED: '1', WDM_MDO_STRM_PORT: port,
  WDM_MDO_STRM_TOKEN_FILE: tokenFile, WDM_MDO_STRM_DB_FILE: db,
  WDM_MDO_STRM_TARGET_ROOT: artifacts, WDM_MDO_STRM_TARGET_KEY: tuple.targetKey,
  WDM_MDO_STRM_ACCOUNT_KEY: tuple.accountKey,
  WDM_MDO_STRM_PLAYBACK_CLIENT_ID_SHA256: createHash('sha256').update(ClientID).digest('hex'),
  WDM_MDO_STRM_APPROVED_SAMPLES: JSON.stringify([{ fileId: tuple.fileId, relativePath: tuple.relativePath }]),
})

console.log(`[wdm-t9-local] private state: ${root}`)
await import('../server/index.mjs')
