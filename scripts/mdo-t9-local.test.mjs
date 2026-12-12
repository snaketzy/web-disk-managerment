import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile, rm, stat } from 'node:fs/promises'
import { connect, createServer } from 'node:net'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const base = '/api/internal/mdo/pan123-tv'
const jobPath = '/api/internal/mdo/strm/v1/jobs/550e8400-e29b-41d4-a716-446655440000'
const version = '9007199254740993'
const item = {
  path: '/123pan/tv/T9 Synthetic/T9.S01E01.mkv', fileId: '42', byteSize: '42',
  isDirectory: false, modifiedAt: null, md5: null,
}
const job = {
  accountKey: 'fixture', fileId: '42', episodeId: '1042', targetKey: 'fixture',
  relativePath: 'series-24/ep-1042.strm', bindingRevision: 'revision-from-test-caller',
}

function launch(t, args, env = {}) {
  const proc = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let output = ''
  for (const stream of [proc.stdout, proc.stderr]) stream.setEncoding('utf8').on('data', text => { output += text })
  const closed = once(proc, 'close')
  const root = () => /^\[wdm-t9-(?:snapshot|local)\] private state: (.+)$/m.exec(output)?.[1]
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
    await closed
    if (root()) await rm(root(), { recursive: true, force: true })
  })
  return { proc, closed, output: () => output, root }
}

async function ready(fixture, pattern) {
  for (let i = 0; i < 150 && fixture.proc.exitCode === null; i++) {
    const match = pattern.exec(fixture.output())
    if (match) return `http://127.0.0.1:${match[1]}`
    await delay(20)
  }
  assert.fail(fixture.output() || 'fixture did not start')
}

const script = name => fileURLToPath(new URL(name, import.meta.url))
const listen = async server => {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server.address().port
}
const close = server => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
const mode = async path => (await stat(path)).mode & 0o777
const request = (origin, path, token, options) => fetch(origin + path, {
  ...options, headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1500),
})
async function refused(origin) {
  const socket = connect(Number(new URL(origin).port), '127.0.0.1')
  try { await assert.rejects(once(socket, 'connect'), { code: 'ECONNREFUSED' }) }
  finally { socket.destroy() }
}

test('independent loopback snapshot and STRM launcher agree on one tuple and write only private state', { timeout: 12000 }, async t => {
  const snapshot = launch(t, [script('./mdo-pan123-tv-mock.mjs'), '--scenario', 't9-single', '--port', '0'], {
    WDM_MDO_TV_SYNC_TOKEN_FILE: '/fixture-must-not-read-an-inherited-file',
  })
  const snapshotUrl = await ready(snapshot, /http:\/\/127\.0\.0\.1:(\d+)\/api\/internal\/mdo\/pan123-tv \(t9-single\)/)
  const reservation = createServer()
  const port = await listen(reservation)
  await close(reservation)
  const strm = launch(t, [script('./mdo-t9-strm-local.mjs'), '--port', String(port)], {
    OPENLIST_ORIGIN: 'http://127.0.0.1:1', PAN123_CLIENT_ID: 'inherited', PAN123_CLIENT_SECRET: 'inherited',
    WDM_MDO_TV_SYNC_PORT: '43128', WDM_MDO_STRM_TARGET_ROOT: '/fixture-must-not-write-here',
    DOTENV_CONFIG_PATH: '/fixture-must-not-read-dotenv',
  })
  const strmUrl = await ready(strm, /\[mdo-strm\] listening on http:\/\/127\.0\.0\.1:(\d+)/)
  assert.notEqual(strmUrl, snapshotUrl)
  const snapshotFile = join(snapshot.root(), 'snapshot.token')
  const strmFile = join(strm.root(), 'strm.token')
  const [snapshotToken, strmToken] = await Promise.all([snapshotFile, strmFile].map(async p => (await readFile(p, 'utf8')).trim()))
  assert.notEqual(snapshotToken, strmToken)
  assert.deepEqual(await Promise.all([snapshotFile, strmFile].map(mode)), [0o600, 0o600])
  assert.deepEqual(await Promise.all([snapshot.root(), strm.root(), join(strm.root(), 'state'),
    join(strm.root(), 'artifacts')].map(mode)), Array(4).fill(0o700))

  assert.equal((await request(snapshotUrl, `${base}/snapshots/latest`, strmToken)).status, 401)
  const latest = await (await request(snapshotUrl, `${base}/snapshots/latest`, snapshotToken)).json()
  assert.deepEqual(latest, { accountKey: 'fixture', scope: '/123pan/tv/', snapshotVersion: version,
    updatedAt: '2026-01-01T00:00:00.000Z', coverage: { kind: 'full' } })
  const page = await request(snapshotUrl, `${base}/snapshots/${version}/items?limit=1`, snapshotToken)
  assert.deepEqual(await page.json(), { snapshotVersion: version, items: [item], nextCursor: null })
  const resolved = await request(snapshotUrl, `${base}/resolve`, snapshotToken, {
    method: 'POST', body: JSON.stringify({ snapshotVersion: version, paths: [item.path] }),
  })
  assert.deepEqual(await resolved.json(), { snapshotVersion: version, results: [{
    path: item.path, status: 'resolved', accountKey: 'fixture', fileId: '42', byteSize: '42', md5: null,
  }] })
  assert.equal((await request(snapshotUrl, jobPath, snapshotToken)).status, 404)
  assert.equal((await request(strmUrl, `${base}/snapshots/latest`, strmToken)).status, 404)
  assert.equal((await request(strmUrl, '/api/config', strmToken)).status, 404)
  assert.equal((await request(strmUrl, jobPath, snapshotToken)).status, 401)

  const submit = body => request(strmUrl, jobPath, strmToken, { method: 'PUT', body: JSON.stringify(body) })
  const denied = await submit({ ...job, fileId: '43' })
  assert.equal(denied.status, 400)
  assert.deepEqual(await denied.json(), { errorCode: 'SAMPLE_UNAPPROVED' })
  assert.equal((await submit(job)).status, 202)
  let receipt
  for (let i = 0; i < 100; i++) {
    receipt = await (await request(strmUrl, jobPath, strmToken)).json()
    if (['failed', 'succeeded'].includes(receipt.state)) break
    await delay(20)
  }
  assert.equal(receipt.state, 'succeeded', JSON.stringify(receipt))
  assert.match(await readFile(join(strm.root(), 'artifacts', job.relativePath), 'utf8'),
    /^https:\/\/playback\.fixture\.invalid\/api\/stream\/pan123\/42\?sign=[a-f0-9]{64}\n$/)
  assert.ok((await stat(join(strm.root(), 'state', 'jobs.sqlite'))).isFile())
  strm.proc.kill('SIGTERM')
  assert.deepEqual(await strm.closed, [0, null])
  await refused(strmUrl)
  assert.equal((await request(snapshotUrl, `${base}/snapshots/latest`, snapshotToken)).status, 200)
  snapshot.proc.kill('SIGTERM')
  assert.deepEqual(await snapshot.closed, [null, 'SIGTERM'])
  await refused(snapshotUrl)
})

test('the runtime egress guard rejects unmatched requests without contacting a real local canary', { timeout: 8000 }, async t => {
  let connections = 0
  const canary = createServer(socket => { connections++; socket.destroy() })
  const port = await listen(canary)
  t.after(() => close(canary))
  const origin = `http://127.0.0.1:${port}`
  const probe = launch(t, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { get } from 'node:http'
    import { connect } from 'node:net'
    import { lookup } from 'node:dns/promises'
    import { createSocket } from 'node:dgram'
    import { installEgressGuard, syntheticFetch } from ${JSON.stringify(new URL('./mdo-t9-synthetic-upstream.mjs', import.meta.url).href)}
    installEgressGuard(syntheticFetch)
    const denied = { code: 'FIXTURE_EGRESS_DENIED' }
    await assert.rejects(fetch(${JSON.stringify(origin)}), denied)
    await assert.rejects(fetch('https://open-api.123pan.com/api/v1/direct-link/url?fileID=43', {
      redirect: 'manual', headers: {
        Platform: 'open_platform', 'Content-Type': 'application/json',
        Authorization: 'Bearer fixture-upstream-token',
      },
    }), denied)
    assert.throws(() => get(${JSON.stringify(origin)}), denied)
    assert.throws(() => connect(${port}, '127.0.0.1'), denied)
    assert.throws(() => lookup('localhost'), denied)
    assert.throws(() => createSocket('udp4').send(Buffer.from('fixture'), ${port}, '127.0.0.1'), denied)
  `])
  assert.deepEqual(await probe.closed, [0, null], probe.output())
  assert.equal(connections, 0)
})
