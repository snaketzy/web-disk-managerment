import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { account, approvedRecord, cdnUrl, mountCredentials, publicIPv4, sample, sha256,
  singleRange } from './mdo-t9-r2-policy.mjs'

function fixture() {
  const path = '/123pan/tv/\u7e41\u82b1.Blossoms.2023.S01.2160p.WEB-DL.H265.AAC-PTerWEB/' +
    'Blossoms.2023.S01E13.2160p.WEB-DL.H265.AAC-PTerWEB.mp4'
  const record = { sample, source: '123-openapi-v2-list', accountMount: '/123pan',
    sourceKey: sha256(JSON.stringify(['synthetic', '0'])), fileId: '11000001', path, byteSize: 42 }
  const { fileId, byteSize } = record
  const digest = sha256(JSON.stringify(['1', account, fileId, path, byteSize]))
  const snapshot = { sample, snapshotVersion: '1', targetKey: 'tv-strm-test',
    relativePath: 'series-25/ep-1043.strm', digest, records: [{ accountKey: account, fileId, path, byteSize }] }
  const approval = { sample, snapshotVersion: '1', targetKey: 'tv-strm-test', seriesId: 25,
    episodeId: 1043, accountKey: account, fileId, expectedDigest: digest }
  return { record, snapshot, approval }
}

test('requires the official record, fixed snapshot and independent approval to agree', () => {
  const { record, snapshot, approval } = fixture()
  assert.deepEqual(approvedRecord(record, snapshot, approval), record)
  assert.throws(() => approvedRecord(record, snapshot, { ...approval, fileId: '11000002' }))
  assert.throws(() => approvedRecord(record, snapshot, { ...approval, seriesId: '25' }))
  assert.throws(() => approvedRecord(record, { ...snapshot, records: [...snapshot.records, ...snapshot.records] }, approval))
  snapshot.records[0].byteSize++
  assert.throws(() => approvedRecord(record, snapshot, approval))
})

test('rejects a drifted credential source, an overlapping mount, and a disabled mount', () => {
  const { record } = fixture()
  const item = { mount_path: '/123pan', driver: '123 Open', disabled: false,
    addition: JSON.stringify({ ClientID: 'synthetic', ClientSecret: 'fake', root_folder_id: 0 }) }
  const mounts = content => ({ code: 200, data: { content } })
  assert.deepEqual(mountCredentials(mounts([item]), record), { clientId: 'synthetic', clientSecret: 'fake' })
  assert.throws(() => mountCredentials(mounts([item]), { ...record, sourceKey: '0'.repeat(64) }))
  assert.throws(() => mountCredentials(mounts([item, { mount_path: '/123pan/tv' }]), record))
  assert.throws(() => mountCredentials(mounts([{ ...item, disabled: true }]), record))
})

const raw = 'https://unit.cdn.123clouddisk.com/123/movie.mkv?auth_key=old'
test('restricts CDN URL shape and replaces, not appends, the signature', () => {
  assert.match(cdnUrl(raw, 'fake').searchParams.get('auth_key'), /^\d+-\d+-123-[a-f0-9]{32}$/)
  assert.equal(cdnUrl(raw, 'fake').searchParams.getAll('auth_key').length, 1)
  for (const value of ['http://unit.cdn.123clouddisk.com/a', 'https://cdn.123clouddisk.com/a',
    'https://unit.cdn.123clouddisk.com.evil.example/a', `${raw}#x`,
    'https://u@unit.cdn.123clouddisk.com/a', 'https://unit.cdn.123clouddisk.com:8443/a']) {
    assert.throws(() => cdnUrl(value))
  }
})

test('rejects loopback, private, service and non-IPv4 addresses', () => {
  assert.equal(publicIPv4('1.1.1.1'), true)
  for (const ip of ['127.0.0.1', '10.1.2.3', '100.64.1.2', '169.254.169.254',
    '172.31.1.2', '192.168.0.1', '198.19.1.2', '224.1.2.3', '255.255.255.255', '::ffff:8.8.8.8']) {
    assert.equal(publicIPv4(ip), false, ip)
  }
})

const response = (statusCode = 206, range = 'bytes 0-0/42', body = 'a', encoding) =>
  Object.assign(Readable.from([Buffer.from(body)]), {
    statusCode, headers: { 'content-range': range, 'content-encoding': encoding },
  })

test('does not make a request before approval or after wrong-host approval or revocation', async () => {
  let calls = 0
  const url = cdnUrl(raw)
  const request = () => { calls++; return response() }
  const gate = singleRange(url, 42, request)
  await assert.rejects(gate.read())
  assert.throws(() => gate.approve('cdn.123clouddisk.com'))
  assert.throws(() => gate.approve(url.hostname))
  await assert.rejects(gate.read())
  const revoked = singleRange(url, 42, request)
  revoked.approve(url.hostname)
  revoked.revoke()
  await assert.rejects(revoked.read())
  assert.equal(calls, 0)
})

test('allows one concurrent request and forwards only the exact Range headers', async () => {
  let calls = 0
  const url = cdnUrl(raw)
  const gate = singleRange(url, 42, async (target, options) => {
    calls++
    assert.equal(target.href, url.href)
    assert.deepEqual(options, { headers: { Range: 'bytes=0-0', 'Accept-Encoding': 'identity' } })
    return response()
  })
  gate.approve(url.hostname)
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => gate.read()))
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1)
  assert.equal(calls, 1)
})

for (const [name, make] of [
  ['redirect', () => response(302)],
  ['status', () => response(200)],
  ['offset', () => response(206, 'bytes 1-1/42')],
  ['total', () => response(206, 'bytes 0-0/43')],
  ['empty', () => response(206, 'bytes 0-0/42', '')],
  ['oversize', () => response(206, 'bytes 0-0/42', 'ab')],
  ['encoding', () => response(206, 'bytes 0-0/42', 'a', 'gzip')],
]) {
  test(`rejects ${name} without following or allowing a retry`, async () => {
    let calls = 0
    const url = cdnUrl(raw)
    const gate = singleRange(url, 42, () => { calls++; return make() })
    gate.approve(url.hostname)
    await assert.rejects(gate.read())
    await assert.rejects(gate.read())
    assert.equal(calls, 1)
  })
}

test('1 MiB mode checks the exact range, caps the body and cannot retry', async () => {
  const url = cdnUrl(raw)
  const length = 1048576
  const total = 3000000
  for (const [size, success] of [[length, true], [length + 1, false], [length - 1, false]]) {
    let calls = 0
    const evidence = []
    const gate = singleRange(url, total, (_target, { headers }) => {
      calls++
      assert.equal(headers.Range, 'bytes=0-1048575')
      return response(206, `bytes 0-1048575/${total}`, Buffer.alloc(size))
    }, { length, report: (...entry) => evidence.push(entry) })
    gate.approve(url.hostname)
    if (success) {
      await gate.read()
      assert.deepEqual(evidence.at(-1), ['body', 'bytes=1048576'])
    } else {
      await assert.rejects(gate.read())
    }
    await assert.rejects(gate.read())
    assert.equal(calls, 1)
  }
})
