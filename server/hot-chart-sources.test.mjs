import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hotChartSources as sources } from './hot-chart-sources.mjs'

function mockFetch(t, response) {
  return t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.redirect, 'error')
    assert.ok(options.signal instanceof AbortSignal)
    const data = await response(new URL(url), options)
    return data instanceof Response ? data : new Response(typeof data === 'string' ? data : JSON.stringify(data))
  })
}

test('exports exactly the seven async sources', () => {
  assert.deepEqual(Object.keys(sources),
    ['pan168', 'iqiyi', 'tencent', 'youku', 'bilibili', 'maoyan', 'baidu'])
  assert.ok(Object.values(sources).every((source) => source.constructor.name === 'AsyncFunction'))
})

const pan168Names = ['电影榜', '国产剧榜', '港台剧榜', '欧美剧榜', '日韩剧榜']
const pan168Card = (rank, id, title, url = `/media/detail/${id}`) =>
  `<a href="${url}"><!--[--><span>${rank}</span><p>${title}</p></a>`
const pan168Top = (cards) => pan168Names.map((name, i) =>
  `<span>${name} </span><div></div></div><div class="flex flex-col gap-0">${cards(i)}</div>`).join('')
const jsonLd = (value) => `<script type="application/ld+json">${JSON.stringify(value)}</script>`

test('Pan168 adds years only for matching JSON-LD works and preserves original ranks and titles', async (t) => {
  const cards = [
    [1, 'a', 'A &amp; B'], [3, 'b', 'A &amp; B'], [4, 'c', 'C'], [5, 'd', 'D'],
    [6, 'e', 'E'], [7, 'f', 'F'], [8, '0', 'G'], [9, '1', 'H'],
  ].map(([rank, id, title]) => pan168Card(rank, id.repeat(32), title))
  const fetch = mockFetch(t, (url) => {
    if (url.pathname === '/top') return pan168Top((i) => i ? cards[2] : cards.join(''))
    const work = { '@type': 'Movie', name: 'A & B' }
    switch (url.pathname.split('/').at(-1)[0]) {
      case 'a': return '<script type="application/ld+json">{broken</script>' +
        jsonLd({ '@graph': [{ ...work, dateCreated: '2026', datePublished: '2026-07-29' }] })
      case 'b': return jsonLd([{ ...work, name: 'Not the same work', dateCreated: '2025' },
        { ...work, '@type': 'TVSeries', dateCreated: '2024' }])
      case 'c': return jsonLd({ '@type': 'TVSeries', name: 'C', dateCreated: '2023' })
      case 'd': return jsonLd({ ...work, name: 'D', dateCreated: '2020', datePublished: '2021-01-01' })
      case 'e': return jsonLd({ ...work, name: 'E', datePublished: '2024-02-29' })
      case 'f': return new Response(null, { status: 503 })
      case '0': return jsonLd({ ...work, name: 'G', dateCreated: '2101', datePublished: '2023-02-29' })
      case '1': return jsonLd({ '@type': 'CreativeWork', name: 'H', dateCreated: '2025' })
    }
  })
  const charts = await sources.pan168()
  assert.deepEqual(charts.map(({ name }) => name), pan168Names)
  assert.deepEqual(charts[0].entries.map(({ rank, text, year }) => [rank, text, year]), [
    [1, 'A & B', 2026], [3, 'A & B', undefined], [4, 'C', undefined], [5, 'D', undefined],
    [6, 'E', 2024], [7, 'F', undefined], [8, 'G', undefined], [9, 'H', 2025],
  ])
  assert.ok(charts.slice(1).every(({ entries }) => entries[0].year === 2023))
  assert.equal(charts[0].entries[0].sourceItemId, 'a'.repeat(32))
  assert.equal(charts[0].type, 'resource')
  assert.equal(fetch.mock.callCount(), 9)
})

test('Pan168 limits detail requests to 50 same-origin work URLs with at most five in flight', async (t) => {
  const ids = Array.from({ length: 55 }, (_, i) => i.toString(16).padStart(32, '0'))
  const cards = ids.map((id, i) => pan168Card(i + 1, id, 'A'))
  cards.push(pan168Card(56, ids[0], 'External', `https://example.com/media/detail/${ids[0]}`),
    pan168Card(57, ids[0], 'Query', `/media/detail/${ids[0]}?url=other`))
  const urls = []
  let active = 0
  let peak = 0
  mockFetch(t, async (url) => {
    if (url.pathname === '/top') return pan168Top((i) => i ? cards[0] : cards.join(''))
    urls.push(url.href)
    peak = Math.max(peak, ++active)
    await new Promise((resolve) => setImmediate(resolve))
    active--
    return jsonLd({ '@type': 'Movie', name: 'A', dateCreated: '2020' })
  })
  const [movies] = await sources.pan168()
  assert.deepEqual(urls, ids.slice(0, 50).map((id) => `https://kuakeziyuanba.com/media/detail/${id}`))
  assert.equal(peak, 5)
  assert.equal(movies.entries.length, 55)
  assert.equal(movies.entries.filter(({ year }) => year === 2020).length, 50)
})

test('Pan168 stops starting details when the enrichment budget expires and keeps all entries', async (t) => {
  const budget = new AbortController()
  const timeout = AbortSignal.timeout
  t.mock.method(AbortSignal, 'timeout', (ms) => ms === 10000 ? budget.signal : timeout(ms))
  const cards = Array.from({ length: 8 }, (_, i) => pan168Card(i + 1, String(i).repeat(32), 'A'))
  const requested = []
  mockFetch(t, (url, { signal }) => {
    if (url.pathname === '/top') return pan168Top((i) => i ? pan168Card(1, (i + 7).toString(16).repeat(32), 'A') : cards.join(''))
    requested.push(url.pathname.split('/').at(-1)[0])
    if (requested.length === 5) queueMicrotask(() => budget.abort())
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  })
  const [movies] = await sources.pan168()
  assert.deepEqual(requested, ['0', '8', '9', 'a', 'b'])
  assert.equal(movies.entries.length, 8)
  assert.ok(movies.entries.every((row) => !('year' in row)))
})

test('Iqiyi extracts displayed rank, album ID, release year and playback heat', async (t) => {
  mockFetch(t, (url) => {
    assert.match(url.pathname, /^\/ranks1\/[12]\/0$/)
    return `<a href="//www.iqiyi.com/v_work.html" data-pb-v2="aid=3190714930072901" class="rvi__box">
      <div title="A &#x26; B" class="rvi__tit1"><span class="rvi__num No7">7</span>A</div>
      <div class="rvi__type1">2026 / Genre</div><span class="rvi__index__num">8477</span>
      </a><div title="Recommendation" class="rvi__tit1">Recommendation</div>`
  })
  const [movie, tv] = await sources.iqiyi()
  assert.equal(tv.category, 'tv')
  assert.deepEqual(movie.entries, [{
    rank: 7, text: 'A & B', kind: 'work', year: 2026, url: 'https://www.iqiyi.com/v_work.html',
    sourceItemId: '3190714930072901', metricKind: 'playback_heat', metricRaw: '8477', metricValue: 8477,
  }])
})

test('Tencent infers rank from the original array and rejects explicitly truncated channels', async (t) => {
  const channels = ['电影', '电视剧', '综艺', '动漫', '纪录片', '少儿']
  const items = [
    { Query: 'A', HotLevel: 10, ID: 'mzc00200iivbt9k', SourceType: 0 },
    { Query: '' }, { Query: 'B', HotLevel: 4 },
  ]
  let total = items.length
  mockFetch(t, (url) => {
    assert.equal(url.searchParams.get('PageNum'), '0')
    assert.equal(url.searchParams.get('PageSize'), '150')
    return { ret: 0, data: { ErrCode: 0, Results: channels.map((name) => ({
      ChannelName: name, Result: { TotalNum: total, ListInfo: items },
    })) } }
  })
  const charts = await sources.tencent()
  assert.equal(charts.length, 6)
  assert.deepEqual(charts[0].entries.map(({ rank, rankInferred, kind }) => [rank, rankInferred, kind]),
    [[1, true, 'work'], [3, true, 'keyword']])
  assert.equal(charts[0].entries[0].metricKind, 'search_heat')
  total++
  await assert.rejects(sources.tencent(), /不完整/)
})

test('Youku only accepts first-party explicit TV rank badges, without filling missing ranks', async (t) => {
  let badge = '电视剧热度榜·TOP4'
  mockFetch(t, () => `<script>window.__INITIAL_DATA__={"pageMap":{"nodeKey":"WEBTV","optional":undefined},
    "moduleList":[{"typeName":"KU_FLIX_LUNBO_V2","components":[{"typeName":"KU_FLIX_LUNBO_V2","itemList":[
      {"action_type":"JUMP_TO_SHOW","action_value":"show_id","title":"undefined is a title","reason":{"iconType":"rank","text":{"title":"${badge}"}}},
      {"action_type":"JUMP_TO_SHOW","action_value":"ad_id","title":"Recommendation","reason":{"text":{"title":"电视剧热度榜·TOP1"}}}
    ]}]}]};</script>`)
  const [chart] = await sources.youku()
  assert.match(chart.name, /部分/)
  assert.deepEqual(chart.entries, [{ rank: 4, text: 'undefined is a title', kind: 'work', sourceItemId: 'show_id' }])
  badge = '热播推荐'
  await assert.rejects(sources.youku(), /没有可识别/)
})

test('Bilibili requests Bangumi only and keeps explicit season rank and viewing metric', async (t) => {
  mockFetch(t, (url) => {
    assert.equal(url.searchParams.get('season_type'), '1')
    assert.equal(url.searchParams.get('day'), '3')
    return { code: 0, result: { list: [{
      rank: 9, season_id: 42, title: 'A', url: 'https://www.bilibili.com/bangumi/play/ss42',
      icon_font: { name: 'playdata-square-line@500', text: '2万' }, stat: { view: 20000 },
    }] } }
  })
  const [chart] = await sources.bilibili()
  assert.equal(chart.category, 'anime')
  assert.equal(chart.entries[0].rank, 9)
  assert.equal(chart.entries[0].sourceItemId, '42')
  assert.equal(chart.entries[0].metricValue, 20000)
  assert.equal(chart.entries[0].metricRaw, '2万')
})

test('Maoyan preserves explicit podium and row ranks without guessing categories or work IDs', async (t) => {
  const row = (position) => `<tr class="body-row ">${position}<p class="video-name">A</p><div class="heat-num">2769.32</div></tr>`
  mockFetch(t, () => '<h1 class="text">猫眼全网热度榜</h1><tbody class="table-body">' +
    row('<div class="index-2 col-index"></div>') + row('<div class=" col-index">9</div>') + '</tbody>')
  const [chart] = await sources.maoyan()
  assert.equal(chart.category, null)
  assert.deepEqual(chart.entries.map(({ rank }) => rank), [2, 9])
  assert.ok(chart.entries.every((entry) => !('category' in entry) && !('sourceItemId' in entry)))
  assert.equal(chart.entries[0].metricKind, 'cross_platform_web_heat')
})

test('Baidu accepts only the TV board and maps its zero-based original index', async (t) => {
  let curBoardName = '电视剧榜'
  mockFetch(t, () => `<!--s-data:${JSON.stringify({ data: { curBoardName, cards: [{
    component: 'categoryRank', typeName: 'teleplay', text: '电视剧榜',
    content: [{ word: 'A', index: 7, hotScore: '23', url: 'javascript:alert(1)' }],
  }] } })}-->`)
  const [chart] = await sources.baidu()
  assert.deepEqual(chart.entries[0], {
    rank: 8, text: 'A', kind: 'work', metricKind: 'baidu_search_heat', metricRaw: '23', metricValue: 23,
  })
  curBoardName = '综合榜'
  await assert.rejects(sources.baidu(), /未取得百度电视剧榜/)
})

test('HTTP failure and oversized content are not snapshots', async (t) => {
  let response = new Response('blocked', { status: 403 })
  mockFetch(t, () => response)
  await assert.rejects(sources.maoyan(), /HTTP 403/)
  response = new Response(' '.repeat(4 * 1024 * 1024 + 1))
  await assert.rejects(sources.maoyan(), /超.*4 MiB/)
})
