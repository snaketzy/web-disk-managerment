import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

const callbackPath = '/pan123/auth'
const keyHeader = 'x-pan123-callback-key'
const keyPattern = /^[a-f0-9]{64}$/

export function createRemoteAuthServer({ key, report }) {
  if (typeof key !== 'string' || !keyPattern.test(key)) {
    throw new Error('PAN123_CALLBACK_KEY must be 64 lowercase hex characters')
  }
  const expected = Buffer.from(key, 'hex')

  return createServer({ requestTimeout: 3000, headersTimeout: 2000 }, (request, response) => {
    const path = request.url?.split('?', 1)[0]
    const supplied = request.headers[keyHeader]
    const authenticated = typeof supplied === 'string' && keyPattern.test(supplied)
      && timingSafeEqual(Buffer.from(supplied, 'hex'), expected)
    response.setHeader('Cache-Control', 'no-store')

    // #region debug-point A:callback-ingress
    const status = !authenticated ? (path === callbackPath ? 403 : 404) : request.method === 'GET' ? 200 : 403
    // A callback may preserve the original media path. Never log that path or its query.
    const rawRange = request.headers.range
    const range = typeof rawRange === 'string' && rawRange.length <= 128
      && /^bytes=(?:[0-9]{1,20}-[0-9]{0,20}|-[0-9]{1,20})(?:, ?(?:[0-9]{1,20}-[0-9]{0,20}|-[0-9]{1,20}))*$/.test(rawRange)
      ? rawRange
      : rawRange == null ? null : 'invalid'
    report({
      ts: new Date().toISOString(),
      event: 'pan123-remote-auth-observe',
      method: request.method === 'GET' ? 'GET' : request.method === 'POST' ? 'POST' : 'other',
      route: path === callbackPath ? 'callback' : 'forwarded-path',
      range,
      status,
      keyPresent: supplied != null,
      authenticated,
    })
    // #endregion
    if (authenticated && request.method !== 'GET') response.setHeader('Allow', 'GET')
    response.writeHead(status).end()
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PAN123_CALLBACK_PORT || 36304)
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid callback port')
  const server = createRemoteAuthServer({
    key: process.env.PAN123_CALLBACK_KEY,
    report: event => process.stdout.write(`${JSON.stringify(event)}\n`),
  })
  server.listen(port, '127.0.0.1')
}
