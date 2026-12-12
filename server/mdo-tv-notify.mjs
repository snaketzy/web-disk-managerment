import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'

const scope = '/123pan/tv/'
const timeoutMs = 2000
const retryDelaysMs = [250, 1000]
const temporaryErrors = new Set(['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'EAGAIN', 'ENOBUFS'])
const warnDefault = (message) => console.warn('[mdo-tv-notify]', message)

function attempt({ port, path, token }, body) {
  return new Promise((resolve) => {
    let timer
    const finish = (result) => {
      clearTimeout(timer)
      resolve(result)
    }
    // A direct, one-shot socket: no proxy, DNS lookup, redirects, or response buffering.
    const req = request({
      hostname: '127.0.0.1', port, path, method: 'POST', agent: false,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      const status = res.statusCode
      finish({
        ok: status >= 200 && status < 300,
        retry: status === 429 || (status >= 500 && status < 600),
        reason: `HTTP ${status}`,
      })
      res.destroy()
    })
    req.on('error', (error) => finish({ retry: temporaryErrors.has(error.code), reason: 'network error' }))
    timer = setTimeout(() => {
      finish({ retry: true, reason: 'timeout' })
      req.destroy()
    }, timeoutMs)
    req.end(body)
  })
}

export function createTvNotifier({ env = process.env, pullToken, warn = warnDefault } = {}) {
  const address = env.WDM_MDO_TV_NOTIFY_URL?.trim()
  const tokenFile = env.WDM_MDO_TV_NOTIFY_TOKEN_FILE?.trim()
  if (!address && !tokenFile) return null
  const disabled = (reason) => {
    warn(`disabled: ${reason}`)
    return null
  }
  if (!address || !tokenFile || !pullToken) return disabled('incomplete configuration or TV sync not enabled')
  if (!/^http:\/\/127\.0\.0\.1(?::[0-9]{1,5})?(?:\/[^?#\s\\]*)?$/.test(address)) {
    return disabled('invalid loopback endpoint')
  }
  let endpoint
  try { endpoint = new URL(address) } catch { return disabled('invalid loopback endpoint') }
  if (endpoint.port === '0') return disabled('invalid loopback endpoint')
  let token
  try { token = readFileSync(tokenFile, 'utf8').trim() } catch { return disabled('cannot read notification token file') }
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token)) return disabled('invalid notification token')
  if (token === pullToken) return disabled('notification token must differ from pull token')

  const target = { port: endpoint.port || 80, path: endpoint.pathname, token }
  let active
  let pending
  let highest = 0n

  async function send(body) {
    for (let i = 0; ; i++) {
      const result = await attempt(target, body)
      if (result.ok) return
      if (!result.retry || i === retryDelaysMs.length) {
        warn(`delivery failed: ${result.reason}`)
        return
      }
      await delay(retryDelaysMs[i])
    }
  }

  async function drain() {
    while (pending) {
      const body = pending
      pending = null
      try { await send(body) } catch { warn('delivery failed: unexpected sender error') }
    }
    active = null
  }

  return {
    notify({ snapshotVersion, updatedAt }) {
      if (typeof snapshotVersion !== 'string' || !/^[1-9][0-9]*$/.test(snapshotVersion) ||
          typeof updatedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(updatedAt)) return
      const version = BigInt(snapshotVersion)
      if (version <= highest) return
      highest = version
      // Notifications are hints: polling recovers any versions skipped here or lost on restart.
      pending = JSON.stringify({ scope, snapshotVersion, updatedAt })
      active ??= drain()
    },
    idle: () => active ?? Promise.resolve(),
  }
}
