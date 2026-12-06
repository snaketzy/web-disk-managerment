const PAN168 = 'https://kuakeziyuanba.com'
const IQIYI = 'https://www.iqiyi.com'
const TENCENT = 'https://pbaccess.video.qq.com/trpc.tencentvideohotlistdata.hotlistdata.DoSearchHotListHttp/getSearchHotListHttp'
const YOUKU = 'https://www.youku.com/ku/webtv'
const BILIBILI = 'https://api.bilibili.com/pgc/web/rank/list?day=3&season_type=1'
const MAOYAN = 'https://piaofang.maoyan.com/web-heat'
const BAIDU = 'https://top.baidu.com/board?tab=teleplay'
const MAX_BODY = 4 * 1024 * 1024
const entities = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' }

async function read(url, json = false, signal = AbortSignal.timeout(12000)) {
  const response = await fetch(url, {
    redirect: 'error',
    signal,
    headers: { Accept: json ? 'application/json' : 'text/html' },
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`HTTP ${response.status}`)
  }
  if (!response.body) throw new Error('响应体为空')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_BODY) {
        await reader.cancel()
        throw new Error('响应体超过 4 MiB')
      }
      text += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
  text += decoder.decode()
  return json ? JSON.parse(text) : text
}

function htmlText(value = '') {
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, name) => {
    if (!name.startsWith('#')) return Object.hasOwn(entities, name) ? entities[name] : entity
    const hex = name[1].toLowerCase() === 'x'
    const code = Number.parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
      ? String.fromCodePoint(code) : entity
  }).trim()
}

function rankNumber(value) {
  const rank = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value
  return Number.isSafeInteger(rank) && rank > 0 ? rank : undefined
}

function idString(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value)
  if (typeof value === 'string' && /^[a-z\d_-]{1,100}$/i.test(value)) return value
}

function yearNumber(value) {
  const year = rankNumber(value)
  return year >= 1888 && year <= 2100 ? year : undefined
}

function link(value, base, hosts) {
  if (typeof value !== 'string' || !value.trim()) return
  try {
    const url = new URL(value, base)
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        hosts.includes(url.hostname)) return url.href
  } catch {
    // Invalid upstream links are optional.
  }
}

function metric(metricKind, value, raw = value) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return {}
  const metricRaw = String(raw).trim()
  if (!metricRaw) return {}
  const metricValue = typeof value === 'number' || (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim()))
    ? Number(value) : NaN
  return { metricKind, metricRaw, ...(Number.isFinite(metricValue) && metricValue >= 0 ? { metricValue } : {}) }
}

function entry(text, rank, fields = {}) {
  if (typeof text !== 'string' || !text.trim() || !rank) return null
  return { rank, text: text.trim(), ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) }
}

function chart(key, name, type, category, rows, sourceDate) {
  const entries = rows.filter(Boolean)
  if (!entries.length) throw new Error(`${name}没有可识别的榜单条目`)
  if (new Set(entries.map(({ rank }) => rank)).size !== entries.length) throw new Error(`${name}存在重复名次`)
  return { key, name, type, category, ...(sourceDate ? { sourceDate } : {}), entries: entries.sort((a, b) => a.rank - b.rank) }
}

function list(value, name) {
  if (!Array.isArray(value) || !value.length) throw new Error(`${name}缺少榜单列表`)
  return value
}

const pan168Charts = [
  ['movie', '电影榜', 'movie'], ['domestic-tv', '国产剧榜', 'tv'], ['hk-tw-tv', '港台剧榜', 'tv'],
  ['western-tv', '欧美剧榜', 'tv'], ['jp-kr-tv', '日韩剧榜', 'tv'],
]
const pan168DetailLimit = 50
const pan168DetailConcurrency = 5
const pan168DetailTimeout = 3000
const pan168EnrichmentTimeout = 10000

function parsePan168(html) {
  const heads = [...html.matchAll(/<span\b[^>]*>\s*([^<>]{1,20}榜)\s*<\/span>\s*<div\b[^>]*><\/div>\s*<\/div>\s*<div class="flex flex-col gap-0">/g)]
  const sections = new Map(heads.map((head, i) => [head[1].trim(), html.slice(head.index + head[0].length, heads[i + 1]?.index)]))
  return pan168Charts.map(([key, name, category]) => {
    const cards = (sections.get(name) ?? '').matchAll(/<a\b[^>]*\shref="(\/media\/detail\/([a-f0-9]{32}))"[^>]*>([\s\S]*?)<\/a>/gi)
    const rows = [...cards].map(([, path, sourceItemId, card]) =>
      entry(htmlText(card.match(/<p\b[^>]*>([^<]*)<\/p>/i)?.[1]),
        rankNumber(card.match(/^\s*(?:<!--[^>]*-->\s*)*<span\b[^>]*>\s*(\d+)\s*<\/span>/i)?.[1]),
        { kind: 'work', sourceItemId, url: PAN168 + path }))
    return chart(`pan168-${key}`, name, 'resource', category, rows)
  })
}

function pan168DateYear(value) {
  if (typeof value !== 'string') return
  if (/^\d{4}$/.test(value)) return yearNumber(value)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return
  const time = Date.parse(value)
  if (Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value) {
    return yearNumber(value.slice(0, 4))
  }
}

function pan168DetailWorks(html) {
  const works = []
  for (const [, attrs, script] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (!/\stype\s*=\s*(?:"application\/ld\+json"|'application\/ld\+json'|application\/ld\+json)(?=\s|$)/i.test(attrs)) continue
    let data
    try {
      data = JSON.parse(script)
    } catch {
      continue
    }
    for (const node of Array.isArray(data) ? data : [data]) {
      works.push(node)
      if (Array.isArray(node?.['@graph'])) {
        for (const item of node['@graph']) works.push(item)
      }
    }
  }
  return works
}

const pan168Title = (text) => text.normalize('NFC').trim().replace(/\s+/gu, ' ')

async function enrichPan168(charts) {
  const details = new Map()
  // Spend the shared budget on the highest ranks across all charts first.
  const ranked = charts.flatMap(({ category, entries }) => entries.map((row) => ({ category, row })))
    .sort((a, b) => a.row.rank - b.row.rank)
  for (const { category, row } of ranked) {
    if (!/^[a-f0-9]{32}$/i.test(row.sourceItemId) || row.year !== undefined) continue
    const url = `${PAN168}/media/detail/${row.sourceItemId}`
    if (row.url !== url) continue
    if (!details.has(url)) {
      if (details.size >= pan168DetailLimit) continue
      details.set(url, [])
    }
    details.get(url).push({ row, type: category === 'movie' ? 'Movie' : 'TVSeries' })
  }
  if (!details.size) return charts

  const pending = details.entries()
  const budget = AbortSignal.timeout(pan168EnrichmentTimeout)
  await Promise.all(Array.from({ length: Math.min(pan168DetailConcurrency, details.size) }, async () => {
    while (!budget.aborted) {
      const next = pending.next()
      if (next.done) return
      const [url, rows] = next.value
      try {
        const signal = AbortSignal.any([budget, AbortSignal.timeout(pan168DetailTimeout)])
        const works = pan168DetailWorks(await read(url, false, signal))
        signal.throwIfAborted()
        for (const { row, type } of rows) {
          const title = pan168Title(row.text)
          const years = new Set()
          for (const work of works) {
            const detailType = work?.['@type']
            if (detailType !== type && detailType !== 'CreativeWork') continue
            if (typeof work.name !== 'string' || pan168Title(work.name) !== title) continue
            for (const date of [work.dateCreated, work.datePublished]) {
              const year = pan168DateYear(date)
              if (year !== undefined) years.add(year)
            }
          }
          if (years.size === 1) [row.year] = years
        }
      } catch {
        // Detail metadata is optional; the ranked entry remains usable.
      }
    }
  }))
  return charts
}

function parseIqiyi(html, category, name) {
  const cards = html.matchAll(/<a\b([^>]*\bclass="[^"]*\brvi__box\b[^"]*"[^>]*)>([\s\S]*?)<\/a>/g)
  const rows = [...cards].map(([, attrs, card]) => {
    const titleAttrs = card.match(/<div\b([^>]*\bclass="[^"]*\brvi__tit1\b[^"]*"[^>]*)>/)?.[1]
    const rank = rankNumber(card.match(/<span\b[^>]*\bclass="[^"]*\brvi__num\b[^"]*"[^>]*>\s*(\d+)\s*<\/span>/)?.[1])
    const year = yearNumber(card.match(/<div\b[^>]*\bclass="rvi__type1"[^>]*>\s*(\d{4})\s*\//)?.[1])
    const url = link(attrs.match(/\shref="([^"]+)"/)?.[1], IQIYI, ['www.iqiyi.com'])
    const sourceItemId = attrs.match(/\bdata-pb-v2="aid=(\d+)"/)?.[1]
    const heat = card.match(/<span\b[^>]*\bclass="rvi__index__num"[^>]*>([^<]*)<\/span>/)?.[1]
    return entry(htmlText(titleAttrs?.match(/\stitle="([^"]*)"/)?.[1]), rank,
      { kind: 'work', sourceItemId, year, url, ...metric('playback_heat', heat) })
  })
  return chart(`iqiyi-${category}`, name, 'playback', category, rows)
}

const tencentChannels = [
  ['电影', 'movie'], ['电视剧', 'tv'], ['综艺', 'variety'],
  ['动漫', 'anime'], ['纪录片', 'documentary'], ['少儿', 'children'],
]
const tencentPageSize = 150

function parseTencent(json) {
  if (json?.ret !== 0 || json?.data?.ErrCode !== 0) throw new Error('腾讯热搜返回错误')
  const channels = list(json.data.Results, '腾讯热搜')
  return tencentChannels.map(([name, category]) => {
    const data = channels.find((item) => item?.ChannelName === name)?.Result
    const items = list(data?.ListInfo, name)
    if (items.length !== data.TotalNum) throw new Error(`${name}热搜榜不完整（${items.length}/${data.TotalNum}）`)
    const rows = items.map((item, i) => {
      const sourceItemId = idString(item?.ID)
      const cover = /^[a-z\d]{15}$/i.test(sourceItemId ?? '') && item?.SourceType === 0
      return entry(item?.Query, i + 1, {
        kind: cover ? 'work' : 'keyword', rankInferred: true, sourceItemId,
        url: link(item?.URL, 'https://v.qq.com', ['v.qq.com']) ??
          (cover ? `https://v.qq.com/x/cover/${sourceItemId}.html` : undefined),
        ...metric('search_heat', item?.HotLevel),
      })
    })
    return chart(`tencent-${category}`, `${name}热搜榜`, 'search', category, rows)
  })
}

function parseYouku(html) {
  const script = html.match(/<script\b[^>]*>\s*window\.__INITIAL_DATA__\s*=\s*([\s\S]*?)<\/script>/)?.[1]
  if (!script) throw new Error('未取得优酷官方电视剧频道榜单标识')
  // The inline object uses bare undefined for optional fields. Never execute it.
  const json = JSON.parse(script.trim().replace(/;$/, '').replace(/"(?:\\.|[^"\\])*"|\bundefined\b/g,
    (token) => token === 'undefined' ? 'null' : token))
  if (json?.pageMap?.nodeKey !== 'WEBTV') throw new Error('未取得优酷官方电视剧频道')
  const rows = []
  for (const module of list(json.moduleList, '优酷电视剧频道')) {
    if (module?.typeName !== 'KU_FLIX_LUNBO_V2') continue
    for (const component of module.components ?? []) {
      if (component?.typeName !== 'KU_FLIX_LUNBO_V2') continue
      for (const item of component.itemList ?? []) {
        if (item?.reason?.iconType !== 'rank' || item.action_type !== 'JUMP_TO_SHOW') continue
        const rank = rankNumber(item.reason.text?.title?.match(/^电视剧热度榜·TOP(\d+)$/)?.[1])
        rows.push(entry(item.title, rank, { kind: 'work', sourceItemId: idString(item.action_value) }))
      }
    }
  }
  return [chart('youku-tv-visible', '电视剧热度榜（频道可见部分）', 'overall_heat', 'tv', rows)]
}

function parseBilibili(json) {
  if (json?.code !== 0) throw new Error('B站番剧排行返回错误')
  const rows = list(json?.result?.list, 'B站番剧排行').map((item) => entry(item?.title, rankNumber(item?.rank), {
    kind: 'work', sourceItemId: idString(item?.season_id),
    url: link(item?.url, 'https://www.bilibili.com', ['www.bilibili.com']),
    ...metric('view_count', item?.stat?.view, item?.icon_font?.name === 'playdata-square-line@500'
      ? item.icon_font.text ?? item?.stat?.view : item?.stat?.view),
  }))
  return [chart('bilibili-bangumi', '番剧排行（三日）', 'playback', 'anime', rows)]
}

function parseMaoyan(html) {
  const table = html.match(/<h1\b[^>]*>\s*猫眼全网热度榜\s*<\/h1>[\s\S]*?<tbody class="table-body">([\s\S]*?)<\/tbody>/)?.[1]
  if (!table) throw new Error('未取得猫眼全网热度榜')
  const rows = [...table.matchAll(/<tr class="body-row[^"]*"[^>]*>([\s\S]*?)<\/tr>/g)].map(([, row]) => {
    const position = row.match(/<div class="([^"]*\bcol-index\b[^"]*)"[^>]*>\s*(\d*)\s*<\/div>/)
    const rank = rankNumber(position?.[2] || position?.[1].match(/(?:^|\s)index-([123])(?:\s|$)/)?.[1])
    const heat = htmlText(row.match(/<div class="heat-num"[^>]*>([^<]*)<\/div>/)?.[1])
    // The all-platform page exposes no reliable genre, release year or work ID per row.
    return entry(htmlText(row.match(/<p class="video-name"[^>]*>([^<]*)<\/p>/)?.[1]), rank,
      { kind: 'work', ...metric('cross_platform_web_heat', heat) })
  })
  return [chart('maoyan-web-heat', '猫眼全网热度榜', 'overall_heat', null, rows)]
}

function parseBaidu(html) {
  const dataString = html.match(/<!--s-data:([\s\S]*?)-->/)?.[1]
  if (!dataString) throw new Error('未取得百度热搜榜数据')
  const data = JSON.parse(dataString)?.data
  const series = data?.curBoardName === '电视剧榜' && data.cards?.find((card) =>
    card?.component === 'categoryRank' && card.typeName === 'teleplay' && card.text === '电视剧榜')
  if (!series) throw new Error('未取得百度电视剧榜')
  const rows = list(series.content, '百度电视剧榜').map((item) => {
    // Baidu publishes a zero-based index even when individual rows are omitted.
    const rank = Number.isSafeInteger(item?.index) && item.index >= 0 ? rankNumber(item.index + 1) : undefined
    return entry(item?.word, rank, {
      kind: 'work',
      url: link(item?.rawUrl ?? item?.url, 'https://top.baidu.com', ['baike.baidu.com', 'www.baidu.com', 'top.baidu.com']),
      ...metric('baidu_search_heat', item?.hotScore),
    })
  })
  return [chart('baidu-teleplay', '电视剧榜', 'search', 'tv', rows)]
}

function source(name, collect) {
  return async () => {
    try {
      return await collect()
    } catch (error) {
      const reason = error.name === 'TimeoutError' ? '请求超时（12 秒）'
        : error instanceof SyntaxError ? '榜单 JSON 格式异常'
          : error instanceof TypeError ? '请求或榜单结构异常'
            : error.message
      throw new Error(`${name}：${reason}`, { cause: error })
    }
  }
}

export const hotChartSources = Object.freeze({
  pan168: source('绿洲9号（Pan168）', async () => enrichPan168(parsePan168(await read(`${PAN168}/top`)))),
  iqiyi: source('爱奇艺', () => Promise.all([
    [1, 'movie', '电影热播榜'], [2, 'tv', '电视剧热播榜'],
  ].map(async ([id, category, name]) => parseIqiyi(await read(`${IQIYI}/ranks1/${id}/0`), category, name)))),
  tencent: source('腾讯视频', async () => {
    const url = new URL(TENCENT)
    url.search = new URLSearchParams({ ChannelID: '', PageSize: String(tencentPageSize), PageNum: '0', SceneID: '2' })
    return parseTencent(await read(url, true))
  }),
  youku: source('优酷', async () => parseYouku(await read(YOUKU))),
  bilibili: source('B站', async () => parseBilibili(await read(BILIBILI, true))),
  maoyan: source('猫眼', async () => parseMaoyan(await read(MAOYAN))),
  baidu: source('百度热搜', async () => parseBaidu(await read(BAIDU))),
})
