import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createPlaybackCache, probeVideoDurationOnEmby } from './pan123-playback-cache.mjs'

test('remote ffprobe sends only validated HTTPS CDN URLs via stdin', async () => {
  const url = 'https://test.cdn.123clouddisk.com/123/movie.mkv?auth_key=test'
  assert.equal(await probeVideoDurationOnEmby(url, async (command, options) => {
    assert.match(command, /^docker exec -i ai-emby /)
    assert.match(command, /"\$url"/)
    assert.ok(!command.includes(url))
    assert.equal(options.input, `${url}\n`)
    options.onStdout('3022.')
    options.onStdout('293\n')
    return 0
  }), 3022.293)
  for (const invalid of [url.replace('https:', 'http:'), `${url}\nfoo`, 'https://example.com/video', null]) {
    assert.equal(await probeVideoDurationOnEmby(invalid, assert.fail), null)
  }
  assert.equal(await probeVideoDurationOnEmby(url, async () => 124), null)
  assert.equal(await probeVideoDurationOnEmby(url, async (_command, { onStdout }) => {
    onStdout('N/A')
    return 0
  }), null)
})

async function fixture(t, probe = async () => 2700) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pan123-cache-'))
  let now = 1_000_000
  const filename = path.join(directory, 'cache.sqlite')
  const options = { filename, namespace: 'test', probe, now: () => now }
  const cache = createPlaybackCache(options)
  t.after(async () => {
    cache.close()
    await fs.rm(directory, { recursive: true, force: true })
  })
  return { cache, filename, options, advance: (ms) => { now += ms }, now: options.now }
}

test('uses actual expiration and refreshes once for concurrent users just below threshold', async (t) => {
  const { cache, advance, now } = await fixture(t)
  const id = '39887046'
  let calls = 0
  const refresh = async (requiredSec) => {
    assert.equal(requiredSec, 4500)
    return { signedUrl: `url-${++calls}`, signedAt: now(), signatureExpiresAt: now() + 4600_000 }
  }
  assert.equal(await cache.ensureDuration(id, async () => 'probe-url'), 2700)
  assert.equal(await cache.get(id, refresh), 'url-1')
  advance(100_000)
  assert.equal(await cache.get(id, refresh), 'url-1')
  advance(1)
  assert.deepEqual(await Promise.all([cache.get(id, refresh), cache.get(id, refresh)]), ['url-2', 'url-2'])
  assert.equal(calls, 2)
})

test('persists private state; restart reuses a valid URL and namespace change does not', async (t) => {
  const { cache, options, filename, now } = await fixture(t)
  const id = '39887046'
  const refresh = async () => ({ signedUrl: 'signed', signedAt: now(), signatureExpiresAt: now() + 20_000_000 })
  await cache.ensureDuration(id, async () => 'probe-url')
  await cache.get(id, refresh)
  assert.equal((await fs.stat(filename)).mode & 0o777, 0o600)
  const reopened = createPlaybackCache(options)
  t.after(() => reopened.close())
  assert.equal(await reopened.get(id, assert.fail), 'signed')
  assert.equal(await reopened.ensureDuration(id, assert.fail), 2700)
  const reset = createPlaybackCache({ ...options, namespace: 'rotated' })
  t.after(() => reset.close())
  assert.equal(await reset.get(id, async () => ({ signedUrl: 'rotated' })), 'rotated')
  const db = new DatabaseSync(filename, { readOnly: true })
  t.after(() => db.close())
  assert.equal(db.prepare('SELECT count(*) AS n FROM durations').get().n, 0)
})

test('backs off failed probes and discards a refresh invalidated during a move', async (t) => {
  let probes = 0
  const { cache, now } = await fixture(t, async () => { probes += 1; return null })
  const id = '39887046'
  assert.equal(await cache.ensureDuration(id, async () => 'probe-url'), null)
  assert.equal(await cache.ensureDuration(id, async () => 'probe-url'), null)
  assert.equal(probes, 1)
  let finish
  let calls = 0
  const refresh = (requiredSec) => {
    assert.equal(requiredSec, 12600)
    calls += 1
    return calls === 1 ? new Promise((resolve) => { finish = resolve }) :
      { signedUrl: 'new', signedAt: now(), signatureExpiresAt: now() + 20_000_000 }
  }
  const pending = cache.get(id, refresh)
  await Promise.resolve()
  cache.invalidateLinks()
  finish({ signedUrl: 'old', signedAt: now(), signatureExpiresAt: now() + 20_000_000 })
  assert.equal(await pending, 'new')
  assert.equal(calls, 2)
})

test('migrates JSON once, keeps the source and discards only expired links', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pan123-migration-'))
  const filename = path.join(directory, 'cache.sqlite')
  const legacyFilename = path.join(directory, 'cache.json')
  const now = () => 1_000_000
  const options = { filename, legacyFilename, namespace: 'test', now, maxEntries: 1 }
  const legacy = JSON.stringify({ namespace: 'test', entries: {
    39887046: { durationSec: 3022.293, signedUrl: 'valid', signatureExpiresAt: now() + 6000_000 },
    39887044: { durationSec: 2928.021, signedUrl: 'expired', signatureExpiresAt: now() - 1 },
  } })
  await fs.writeFile(legacyFilename, legacy)
  let cache = createPlaybackCache(options)
  t.after(async () => {
    cache.close()
    await fs.rm(directory, { recursive: true, force: true })
  })
  assert.equal(await cache.get('39887046', assert.fail), 'valid')
  assert.equal(await cache.ensureDuration('39887044', assert.fail), 2928.021)
  assert.equal(await cache.ensureDuration('39887046', assert.fail), 3022.293)
  const db = new DatabaseSync(filename, { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM signed_links').get().n, 1)
  } finally {
    db.close()
  }
  cache.invalidateLinks()
  assert.equal(await fs.readFile(legacyFilename, 'utf8'), legacy)
  cache.close()
  cache = createPlaybackCache(options)
  assert.equal(await cache.get('39887046', async (seconds) => {
    assert.equal(seconds, 4823)
    return { signedUrl: 'refreshed' }
  }), 'refreshed')
})
