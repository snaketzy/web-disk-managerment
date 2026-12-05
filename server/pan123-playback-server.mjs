import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { createPlaybackCache } from './pan123-playback-cache.mjs'

const API = 'https://open-api.123pan.com'
const FILE_ID = /^[1-9][0-9]{0,18}$/

function cdnTarget(value) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.cdn.123clouddisk.com') ||
      url.username || url.password || url.port) throw new Error('INVALID_CDN')
  return url
}

export function createPlaybackServer({
  cache, secret, authKey, clientId, clientSecret, allowedId, ttlSeconds = 21600,
  fetchImpl = fetch, now = Date.now,
}) {
  if (!secret || secret === 'wdm-strm' || !authKey || !clientId || !clientSecret ||
      (allowedId && !FILE_ID.test(allowedId))) throw new Error('INVALID_PLAYBACK_CONFIG')

  let token
  let tokenUntil = 0
  let tokenRequest

  async function read(endpoint, options) {
    const response = await fetchImpl(API + endpoint, {
      ...options, redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Platform: 'open_platform', 'Content-Type': 'application/json', ...options.headers },
    })
    if (!response.ok) throw new Error(`PAN123_HTTP_${response.status}`)
    const json = await response.json()
    if (json.code !== 0) throw new Error('PAN123_REQUEST_FAILED')
    return json.data
  }

  function getToken() {
    if (token && tokenUntil > now()) return token
    tokenRequest ??= read('/api/v1/access_token', {
      method: 'POST', body: JSON.stringify({ clientID: clientId, clientSecret }),
    }).then((data) => {
      if (!data?.accessToken) throw new Error('PAN123_TOKEN_MISSING')
      token = data.accessToken
      const expiry = Number(data.expiredAt) * 1000
      tokenUntil = Number.isFinite(expiry) && expiry > now() ? expiry - 600000 : now() + 60000
      return token
    }).finally(() => { tokenRequest = undefined })
    return tokenRequest
  }

  async function refresh(fileId, requiredSeconds) {
    const auth = await getToken()
    const data = await read(`/api/v1/direct-link/url?fileID=${fileId}`, {
      headers: { Authorization: `Bearer ${auth}` },
    })
    const url = cdnTarget(data?.url)
    const uid = url.pathname.split('/').filter(Boolean)[0]
    if (!uid) throw new Error('PAN123_UID_MISSING')
    const pathname = decodeURIComponent(url.pathname)
    const issued = Math.floor(now() / 1000)
    const expires = issued + Math.max(ttlSeconds, requiredSeconds + 1)
    const rand = randomInt(1000000)
    const hash = createHash('md5').update(`${pathname}-${expires}-${rand}-${uid}-${authKey}`).digest('hex')
    url.searchParams.set('auth_key', `${expires}-${rand}-${uid}-${hash}`)
    return { signedUrl: url.href, signedAt: issued * 1000, signatureExpiresAt: expires * 1000 }
  }

  return createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'private, no-store')
    try {
      const url = new URL(request.url, 'http://localhost')
      const id = /^\/api\/stream\/pan123\/([1-9][0-9]{0,18})$/.exec(url.pathname)?.[1]
      if (!id || (allowedId && allowedId !== id) || !['GET', 'HEAD'].includes(request.method)) {
        response.writeHead(404).end()
        return
      }
      const [sign, duplicate] = url.searchParams.getAll('sign')
      const expected = createHmac('sha256', secret).update(`pan123:file:${id}`).digest()
      if (duplicate !== undefined || !/^[a-f0-9]{64}$/.test(sign || '') ||
          !timingSafeEqual(Buffer.from(sign, 'hex'), expected)) {
        response.writeHead(403).end()
        return
      }
      const target = cdnTarget(await cache.get(id, (seconds) => refresh(id, seconds)))
      response.writeHead(302, { Location: target.href }).end()
      void cache.ensureDuration(id, () => target.href)
    } catch (error) {
      console.warn('[pan123-playback]', /^[A-Z0-9_]+$/.test(error.message) ? error.message : error.name)
      response.writeHead(502).end()
    }
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  const ttl = Number(env.PAN123_AUTH_TTL || 21600)
  if (!env.PAN123_PLAYBACK_DB_FILE || !env.PAN123_PLAYBACK_NAMESPACE ||
      !Number.isSafeInteger(ttl) || ttl <= 0) throw new Error('INVALID_PLAYBACK_CONFIG')
  const cache = createPlaybackCache({
    filename: env.PAN123_PLAYBACK_DB_FILE,
    namespace: env.PAN123_PLAYBACK_NAMESPACE,
    onError: (error) => console.warn('[pan123-sqlite]', error.code || error.name),
  })
  const server = createPlaybackServer({
    cache, secret: env.STRM_SIGN_SECRET, authKey: env.PAN123_AUTH_KEY, clientId: env.PAN123_CLIENT_ID,
    clientSecret: env.PAN123_CLIENT_SECRET, allowedId: env.PAN123_PLAYBACK_ALLOWED_ID, ttlSeconds: ttl,
  })
  server.listen(Number(env.PORT || 36301), '127.0.0.1')
}
