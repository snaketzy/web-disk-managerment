import assert from 'node:assert/strict'
import test from 'node:test'
import { parseDmitTransferStatus } from './dmit-transfer-status.mjs'

const now = 1_800_000_000_000
const total = 14_972_033_306
const parse = (sample) => parseDmitTransferStatus(JSON.stringify({
  state: 'running', processedBytes: 20_000_000, sampledAt: now - 2_000, ...sample,
}), now)

test('fresh progress exposes measured bytes and retrying state but no extra fields', () => {
  assert.deepEqual(parse({ retrying: true, path: '/private' }), {
    id: 'dmit-115-bad-day', source: 'dmit', name: 'Bad Day',
    state: 'running', processedBytes: 20_000_000, totalBytes: total, sampledAt: now - 2_000,
    retrying: true, statusUnavailable: false, message: '',
  })
})

test('stale progress is unavailable and a full active file is not completion', () => {
  assert.equal(parse({ sampledAt: now - 10_001 }).statusUnavailable, true)
  const verifying = parse({ processedBytes: total, retrying: true })
  assert.equal(verifying.state, 'running')
  assert.equal(verifying.retrying, false)
})

test('only complete and unexpired terminal snapshots report success', () => {
  assert.equal(parse({ state: 'done' }), null)
  assert.equal(parse({ state: 'done', processedBytes: total, sampledAt: now - 12_000 }).statusUnavailable, false)
  assert.equal(parse({ state: 'done', processedBytes: total, sampledAt: now - 86_400_000 }), null)
  assert.equal(parse({ processedBytes: total + 1 }), null)
  assert.equal(parse({ sampledAt: now + 1 }), null)
  assert.equal(parseDmitTransferStatus('{invalid}', now), null)
})

test('Proxies is a separate resume task with a fixed identity and total', () => {
  const sample = (changes = {}) => JSON.stringify({
    state: 'running', sampledAt: now, processedBytes: 8_888_671_790, resuming: false,
    id: 'spoofed', name: 'spoofed', totalBytes: 1, ...changes,
  })
  const row = parseDmitTransferStatus(sample(), now, 'proxies')
  assert.equal(row.id, 'dmit-115-proxies-resume')
  assert.equal(row.name, 'Proxies')
  assert.equal(row.resuming, true)
  assert.equal(row.totalBytes, 19_311_607_254)
  assert.equal(parseDmitTransferStatus(sample({ state: 'done' }), now, 'proxies'), null)
  assert.equal(parseDmitTransferStatus(sample({ state: 'done', processedBytes: row.totalBytes }), now, 'proxies').message,
    'SHA-1 校验通过')
  assert.equal(parseDmitTransferStatus(sample(), now, '__proto__'), null)
})
