import dns from 'node:dns'
import dgram from 'node:dgram'
import { syncBuiltinESMExports } from 'node:module'
import { Socket } from 'node:net'

export const tuple = Object.freeze({
  accountKey: 'fixture', fileId: '42', seriesId: '24', episodeId: '1042',
  targetKey: 'fixture', relativePath: 'series-24/ep-1042.strm',
  scope: '/123pan/tv/', path: '/123pan/tv/T9 Synthetic/T9.S01E01.mkv',
  byteSize: '42', snapshotVersion: '9007199254740993',
})

export const openList = 'http://openlist.fixture.invalid'
export const openListToken = 'fixture-openlist-token'
export const ClientID = 'fixture-client'
const ClientSecret = 'fixture-client-secret'
const accessToken = 'fixture-upstream-token'
const api = 'https://open-api.123pan.com/api/v1'
const cdn = 'https://fixture.cdn.123clouddisk.com/video.mp4'
export const playbackOrigin = 'https://playback.fixture.invalid'

function deny() {
  throw Object.assign(new Error('Synthetic fixture blocked undeclared egress'), { code: 'FIXTURE_EGRESS_DENIED' })
}

export async function syntheticFetch(input, init) {
  const req = new Request(input, init)
  req.signal.throwIfAborted()
  const header = name => req.headers.get(name)
  const json = data => Response.json({ code: 0, data })
  if (req.url === `${openList}/api/admin/storage/list` && req.method === 'GET' &&
      header('Authorization') === openListToken) {
    return json({ content: [{
      driver: '123 Open', mount_path: '/123pan', addition: JSON.stringify({ ClientID, ClientSecret }),
    }] })
  }
  if (req.redirect === 'manual' && header('Platform') === 'open_platform' &&
      header('Content-Type') === 'application/json') {
    if (req.method === 'POST' && req.url === `${api}/access_token`) {
      const body = await req.json().catch(() => null)
      if (body && Object.keys(body).length === 2 &&
          body.clientID === ClientID && body.clientSecret === ClientSecret) return json({ accessToken })
    }
    if (req.method === 'GET' && req.url === `${api}/direct-link/url?fileID=${tuple.fileId}` &&
        header('Authorization') === `Bearer ${accessToken}`) return json({ url: cdn })
  }
  if (req.method === 'GET' && req.redirect === 'manual' && req.url === cdn &&
      header('Range') === 'bytes=0-0') {
    return new Response(Uint8Array.of(1), {
      status: 206, headers: { 'Content-Range': `bytes 0-0/${tuple.byteSize}` },
    })
  }
  return deny()
}

// Install before loading the service. Incoming HTTP sockets do not call connect.
// This guards the fixture's JS transports; it is not an OS sandbox.
export function installEgressGuard(fetchImpl = async () => deny()) {
  globalThis.fetch = fetchImpl
  Socket.prototype.connect = deny
  for (const method of ['bind', 'connect', 'send']) dgram.Socket.prototype[method] = deny
  const lookup = dns.lookup
  for (const resolver of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    for (const method of ['lookup', 'lookupService', 'reverse', ...Object.keys(dns).filter(k => k.startsWith('resolve'))]) {
      if (typeof resolver[method] === 'function') resolver[method] = deny
    }
  }
  // net.Server calls lookup for its bind host. Node handles this IP without a DNS request.
  dns.lookup = (host, ...args) => host === '127.0.0.1' ? lookup(host, ...args) : deny()
  syncBuiltinESMExports()
}
