import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { createHotChartStore, HOT_DAY_MS } from './hot-chart-store.mjs'
import { hotChartHandler, startHotChartScheduler } from './hot-chart-service.mjs'

const slot = Date.parse('2026-12-05T20:00:00Z')
const chart = (entries = [{ text: 'Example', rank: 1 }], extra = {}) => ({
  key: 'movies', name: 'Movie chart', category: 'movie', type: 'playback', entries, ...extra,
})
const work = (text, extra = {}) => ({ text, rank: 1, ...extra })

test('SQLite persists source success and failure separately, catches up once per slot and keeps good data', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wdm-hot-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const filename = join(dir, 'nested', 'test.sqlite')
  let time = slot - 1
  const open = () => createHotChartStore({ filename, now: () => time })
  let store = open()
  t.after(() => store.close())
  let panCalls = 0
  const sources = {
    pan168: async () => (++panCalls === 1 ? [chart()] : [chart([])]),
    iqiyi: async () => [chart([work('Other', { metricValue: 2, rankInferred: true })])],
    baidu: async () => { throw new Error('https://example.test/?token=private') },
  }
  assert.match(store.get('pan168').message, /尚未成功采集/)
  await store.collectDue(sources)
  store.close()
  store = open()
  await store.collectDue(sources)
  assert.equal(panCalls, 1)
  assert.equal(store.get('pan168').data.stale, false)
  assert.match(store.get('baidu').message, /最近采集失败于 2026-12-05T19:59:59.999Z（来源请求失败）/)
  assert.doesNotMatch(store.get('baidu').message, /example\.test|private/)
  assert.equal(store.get('baidu').code, 503)
  time = slot + 3 * HOT_DAY_MS
  assert.equal(store.get('pan168').data.stale, true)
  assert.equal(panCalls, 1)
  await store.collectDue(sources)
  await store.collectDue(sources)
  assert.equal(panCalls, 2)
  const { data } = store.get('pan168')
  assert.equal(data.source, '绿洲9号（Pan168）')
  assert.equal(data.collectedAt, '2026-12-05T19:59:59.999Z')
  assert.equal(data.stale, true)
  assert.deepEqual(data.charts[0].titles, ['Example'])
  assert.equal(store.get('all').data.stale, true)
  assert.equal(store.get('all').data.charts[0].entries
    .find(({ text }) => text === 'Example').memberships[0].stale, true)
  assert.deepEqual(store.get('iqiyi').data.charts[0].entries[0], {
    text: 'Other', rank: 1, metricValue: 2, rankInferred: true,
  })
  const readOnly = new DatabaseSync(filename, { readOnly: true })
  try {
    const row = readOnly.prepare('SELECT * FROM hot_chart_sources WHERE source = ?').get('pan168')
    assert.equal(row.succeeded_at, slot - 1)
    assert.equal(row.failed_at, time)
    assert.equal(row.attempt_slot, time)
  } finally {
    readOnly.close()
  }
})

test('keeps more than 30 snapshots and reports observed chart days without filling gaps', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wdm-hot-history-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const filename = join(dir, 'test.sqlite')
  let day = 0
  const store = createHotChartStore({ filename, now: () => slot + day * HOT_DAY_MS })
  try {
    for (day = 0; day < 35; day++) {
      await store.collectDue({
        iqiyi: async () => {
          if (day === 2) throw new Error('upstream timeout')
          if (day === 4) return [chart([work('Example', { year: 2020 })])]
          if (day === 6) return [chart([work('Example')], { key: 'other' })]
          return [chart([work('Example', { year: 2026, rank: day === 0 ? 2 : 5 })])]
        },
      })
    }
  } finally {
    store.close()
  }
  const script = fileURLToPath(new URL('../scripts/hot-chart-history.mjs', import.meta.url))
  const result = JSON.parse(execFileSync(process.execPath, [
    script, filename, 'iqiyi', 'movies', '2026-12-06', '2027-01-09', 'Example', '2026',
  ], { encoding: 'utf8' }))
  assert.deepEqual(result, {
    source: 'iqiyi', chartKey: 'movies', title: 'Example', year: '2026', from: '2026-12-06', to: '2027-01-09',
    onChartDays: 32, observedOffChartDays: 1, unknownDays: 2,
    longestObservedStreak: 28, firstSeen: '2026-12-06', lastSeen: '2027-01-09', bestRank: 2,
  })
})

test('total retains six categories and memberships without rank or false identity merges', async (t) => {
  const store = createHotChartStore({ filename: ':memory:', now: () => slot })
  t.after(() => store.close())
  await store.collectDue({
    pan168: async () => [
      chart([
        work('Same', { year: 2024, workId: 'imdb:tt123', sourceItemId: 'shared' }),
        work('Same', { year: 2024, workId: 'imdb:tt789', sourceItemId: 'shared' }),
        work('Undated'), work('Norm Title', { year: '2023', sourceItemId: 'pan-norm' }),
        work('Remake', { year: 2022, sourceItemId: 'version-1' }),
        work('Remake', { year: 2022, sourceItemId: 'version-2' }),
        work('Local only', { sourceItemId: 'local' }),
        work('Linked', { workId: 'native', sourceItemId: 'linked' }),
        work('Hot keyword', { kind: 'keyword' }), work('Unknown', { category: null }),
      ]),
      chart([work('Local only', { sourceItemId: 'local' }), work('Linked', { sourceItemId: 'linked' })],
        { key: 'search', name: 'Another chart', type: 'search' }),
    ],
    iqiyi: async () => [chart([
      work('Same retitled', { workId: 'imdb:tt123' }),
      work('Same', { year: 2024, workId: 'imdb:tt456', sourceItemId: 'shared' }),
      work('Same', { year: 2024 }), work('Undated'),
      work('Norm  Title', { year: 2023, sourceItemId: 'iqiyi-norm' }),
      work('Remake', { year: 2022, sourceItemId: 'iqiyi-version' }),
      work('Local only', { sourceItemId: 'local' }),
      work('TV work', { category: 'tv', kind: 'work' }),
    ].map((entry) => ({ category: 'movie', ...entry })), { category: null })],
  })
  const { charts, stale, unavailableSources } = store.get('all').data
  assert.equal(stale, false)
  assert.deepEqual(unavailableSources, ['tencent', 'youku', 'bilibili', 'maoyan', 'baidu'])
  assert.deepEqual(charts.map(({ category }) => category), ['movie', 'tv', 'variety', 'anime', 'documentary', 'children'])
  const movie = charts[0]
  assert.equal(movie.entries.filter(({ text }) => text === 'Same').length, 4)
  assert.equal(movie.entries.filter(({ text }) => text === 'Undated').length, 2)
  assert.equal(movie.entries.filter(({ text }) => text === 'Remake').length, 3)
  assert.deepEqual(movie.entries.filter(({ text }) => text === 'Local only')
    .map(({ memberships }) => memberships.length), [2, 1])
  const memberships = (title) => movie.entries.find(({ text }) => text === title).memberships
  assert.deepEqual(memberships('Linked'), [
    { source: 'pan168', chartKey: 'movies', chartName: 'Movie chart', stale: false },
    { source: 'pan168', chartKey: 'search', chartName: 'Another chart', stale: false },
  ])
  assert.equal(memberships('Norm Title').length, 2)
  assert.equal(movie.entries.filter(({ text, memberships }) => text === 'Same' && memberships.length === 2).length, 1)
  assert.deepEqual(charts[1].titles, ['TV work'])
  assert.deepEqual(charts[2].titles, [])
  assert.ok(!movie.titles.includes('Hot keyword') && !movie.titles.includes('Unknown'))
  assert.ok(charts.every(({ entries }) => entries.every((entry) => !Object.hasOwn(entry, 'rank'))))
})

test('scheduler runs immediately, targets Beijing 04:00 and skips overlapping collection', async (t) => {
  let time = slot - 60_000
  let calls = 0
  let timer
  let release
  const wait = new Promise((resolve) => { release = resolve })
  const store = createHotChartStore({ filename: ':memory:', now: () => time })
  t.after(() => store.close())
  const sources = { pan168: async () => { calls++; await wait; return [chart()] } }
  const opts = {
    collect: () => store.collectDue(sources), now: () => time,
    schedule: (fn, delay) => (timer = { fn, delay }),
    cancel: (handle) => { assert.equal(handle, timer) },
  }
  startHotChartScheduler({ ...opts, enabled: false })()
  assert.equal(calls, 0)
  const stop = startHotChartScheduler(opts)
  await Promise.resolve()
  const overlapping = store.collectDue(sources)
  assert.equal(calls, 1)
  release()
  await overlapping
  await new Promise(setImmediate)
  assert.equal(timer.delay, 60_000)
  time = slot
  await timer.fn()
  assert.equal(calls, 2)
  assert.equal(timer.delay, HOT_DAY_MS)
  stop()
})

test('read-only HTTP contracts use separate defaults and require a dedicated external token', async (t) => {
  const store = createHotChartStore({ filename: ':memory:', now: () => slot })
  t.after(() => store.close())
  let calls = 0
  await store.collectDue({ pan168: async () => { calls++; return [chart()] } })
  const app = express()
  app.get('/api/pansou/hot', hotChartHandler({ get: store.get, defaultSource: 'pan168' }))
  app.get('/api/v1/hot-charts', hotChartHandler({ get: store.get, defaultSource: 'all', token: 'dedicated-test' }))
  app.get('/disabled', hotChartHandler({
    get: () => assert.fail('disabled endpoint must not read data'), defaultSource: 'all', token: '',
  }))
  const server = app.listen(0, '127.0.0.1')
  t.after(() => new Promise((resolve) => server.close(resolve)))
  await once(server, 'listening')
  const fetchAt = (path, token) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
  const old = await fetchAt('/api/pansou/hot')
  const oldBody = await old.json()
  assert.equal(old.status, 200)
  assert.equal(oldBody.data.sourceKey, 'pan168')
  assert.deepEqual(oldBody.data.charts[0].titles, ['Example'])
  const responses = await Promise.all([
    fetchAt('/api/v1/hot-charts', 'dedicated-test'), fetchAt('/api/v1/hot-charts'),
    fetchAt('/api/v1/hot-charts', 'wrong'), fetchAt('/disabled', 'dedicated-test'),
    fetchAt('/api/pansou/hot?source=constructor'),
    fetchAt('/api/pansou/hot?source=all&source=pan168'), fetchAt('/api/pansou/hot?source=youku'),
    fetchAt('/api/pansou/hot?source=mgtv'), fetchAt('/api/v1/hot-charts?source=panhub', 'dedicated-test'),
  ])
  assert.deepEqual(responses.map(({ status }) => status), [200, 401, 401, 503, 400, 400, 503, 400, 400])
  const bodies = await Promise.all(responses.map((response) => response.json()))
  assert.equal(bodies[0].data.sourceKey, 'all')
  assert.equal(responses[0].headers.get('cache-control'), 'no-store')
  assert.equal(responses[1].headers.get('www-authenticate'), 'Bearer')
  assert.match(bodies[3].message, /WDM_HOT_API_TOKEN/)
  assert.match(bodies[6].message, /优酷暂无有效榜单快照/)
  assert.equal(calls, 1)
})

test('retains successful snapshots and their entries after a failed collection', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wdm-hot-history-'))
  const filename = join(dir, 'test.sqlite')
  let time = slot
  const store = createHotChartStore({ filename, now: () => time })
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const sources = {
    pan168: async () => [
      chart([work(`Snapshot ${time}`)], { sourceDate: 'source date' }),
      chart([], { key: 'empty' }),
    ],
  }
  for (let i = 0; i < 32; i++, time += HOT_DAY_MS) await store.collectDue(sources)
  await store.collectDue({ pan168: async () => [] })
  const { data } = store.get('pan168')
  assert.equal(data.stale, true)
  assert.equal(data.charts[0].sourceDate, 'source date')
  assert.deepEqual(data.charts[0].titles, [`Snapshot ${time - HOT_DAY_MS}`])
  assert.deepEqual(data.charts[1].entries, [])
  const db = new DatabaseSync(filename, { readOnly: true })
  try {
    const snapshot = db.prepare('SELECT count(*) AS n, min(collected_at) AS oldest FROM hot_chart_snapshots').get()
    assert.equal(snapshot.n, 32)
    assert.equal(snapshot.oldest, slot)
    assert.equal(db.prepare('SELECT count(*) AS n FROM hot_chart_entries').get().n, 32)
    assert.equal(db.prepare('SELECT failure_reason FROM hot_chart_sources').get().failure_reason, 'empty')
  } finally {
    db.close()
  }
})

test('migrates a pre-existing latest-only seed without collecting', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wdm-hot-legacy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const filename = join(dir, 'legacy.sqlite')
  const legacy = new DatabaseSync(filename)
  try {
    legacy.exec(`
      CREATE TABLE hot_chart_sources (
        source TEXT PRIMARY KEY, attempt_slot INTEGER NOT NULL, succeeded_at INTEGER,
        failed_at INTEGER, charts_json TEXT
      );
    `)
    legacy.prepare('INSERT INTO hot_chart_sources VALUES (?, ?, ?, ?, ?)')
      .run('pan168', slot, slot, null, JSON.stringify([chart()]))
  } finally {
    legacy.close()
  }
  for (let i = 0; i < 2; i++) {
    const store = createHotChartStore({ filename, now: () => slot })
    try {
      const { data } = store.get('pan168')
      assert.equal(data.collectedAt, new Date(slot).toISOString())
      assert.deepEqual(data.charts[0].titles, ['Example'])
    } finally {
      store.close()
    }
  }
})
