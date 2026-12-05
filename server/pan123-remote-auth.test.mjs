import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { createRemoteAuthServer } from './pan123-remote-auth.mjs'

test('remote auth observes only authenticated GET callbacks and redacts original request details', async t => {
  const key = 'a'.repeat(64)
  const events = []
  const server = createRemoteAuthServer({ key, report: event => events.push(event) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  const headers = { 'X-Pan123-Callback-Key': key }

  assert.equal((await fetch(`${origin}/`)).status, 404)
  assert.equal((await fetch(`${origin}/pan123/auth`)).status, 403)
  assert.equal((await fetch(`${origin}/pan123/auth`, { headers: { 'X-Pan123-Callback-Key': 'b'.repeat(64) } })).status, 403)
  assert.equal((await fetch(`${origin}/pan123/auth`, { headers, method: 'POST' })).status, 403)
  assert.deepEqual(events.map(({ status, keyPresent, authenticated }) => [status, keyPresent, authenticated]), [
    [404, false, false], [403, false, false], [403, true, false], [403, true, true],
  ])

  const success = await fetch(`${origin}/pan123/auth?auth_key=private-signature`, {
    headers: { ...headers, Range: 'bytes=0-4095', Authorization: 'private-token' },
  })
  assert.equal(success.status, 200)
  assert.equal(success.headers.get('cache-control'), 'no-store')
  assert.equal(await success.text(), '')
  assert.equal((await fetch(`${origin}/media/private-name?auth_key=private-signature`, {
    headers: { ...headers, Range: 'private-malformed-range' },
  })).status, 200)
  assert.equal((await fetch(`${origin}/pan123/auth`, { headers })).status, 200)

  assert.deepEqual(events.slice(4).map(({ ts, ...event }) => event), [
    { event: 'pan123-remote-auth-observe', method: 'GET', route: 'callback', range: 'bytes=0-4095', status: 200, keyPresent: true, authenticated: true },
    { event: 'pan123-remote-auth-observe', method: 'GET', route: 'forwarded-path', range: 'invalid', status: 200, keyPresent: true, authenticated: true },
    { event: 'pan123-remote-auth-observe', method: 'GET', route: 'callback', range: null, status: 200, keyPresent: true, authenticated: true },
  ])
  assert.doesNotMatch(JSON.stringify(events), /private|aaaa/)
})

test('remote auth will not start without a valid separate callback key', () => {
  assert.throws(() => createRemoteAuthServer({ key: 'short' }), /PAN123_CALLBACK_KEY/)
})
