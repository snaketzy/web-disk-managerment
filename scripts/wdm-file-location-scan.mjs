import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { parseEnv } from 'node:util'

const origin = 'http://127.0.0.1:3001/api/file-location'
const mount = '/123pan'
const statusPath = `?${new URLSearchParams({ mount, q: '__wdm_scheduled_index_status__' })}`
const checkOnly = process.argv.includes('--check')
let cookie

async function request(path, body) {
  return fetch(`${origin}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  })
}

async function status() {
  const response = await request(statusPath)
  if (!response.ok) throw new Error(`Index status failed: HTTP ${response.status}`)
  const result = await response.json()
  if (result.code !== 200 || typeof result.data?.busy !== 'boolean') {
    throw new Error('Invalid index status response')
  }
  return result.data
}

async function run() {
  const name = parseEnv(readFileSync('.env', 'utf8')).FILE_LOCATION_ACCESS_NAME
  if (!name?.trim()) throw new Error('Index authentication is not configured')
  const unlock = await request('/unlock', { name })
  cookie = unlock.headers.get('set-cookie')?.split(';', 1)[0]
  if (!unlock.ok || !cookie) throw new Error(`Index authentication failed: HTTP ${unlock.status}`)
  const before = await status()
  if (!Number.isFinite(Date.parse(before.updatedAt))) throw new Error('Index is not initialized')
  if (checkOnly) return console.log(`Index preflight OK; busy=${before.busy}`)
  if (before.busy) return console.log('Skipped: index is busy')

  const response = await request('', { mount, action: 'update' })
  if (response.status === 409 && (await status()).busy) return console.log('Skipped: index is busy')
  if (response.status !== 202) throw new Error(`Index update not confirmed: HTTP ${response.status}`)
  console.log('Full index update accepted')
  const deadline = Date.now() + 60 * 60 * 1000
  while (Date.now() < deadline) {
    await delay(30_000)
    const current = await status()
    if (current.busy) continue
    if (current.error || !(Date.parse(current.updatedAt) > Date.parse(before.updatedAt))) {
      throw new Error('Index update failed or did not publish a newer snapshot; check WDM index status')
    }
    return console.log(`Full index update completed: ${current.updatedAt}`)
  }
  throw new Error('Index update was accepted but completion was not confirmed within 60 minutes')
}

run().catch((error) => {
  console.error(`WDM file index: ${error.message}`)
  process.exitCode = 1
})
