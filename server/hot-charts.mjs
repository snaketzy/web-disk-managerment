const IQIYI_RANKS = [
  ['电影热播榜', 'https://www.iqiyi.com/ranks1/1/0'],
  ['电视剧热播榜', 'https://www.iqiyi.com/ranks1/2/0'],
]
const TENCENT_RANKS = 'https://pbaccess.video.qq.com/trpc.tencentvideohotlistdata.hotlistdata.DoSearchHotListHttp/getSearchHotListHttp'
const TENCENT_CHANNELS = ['电影', '电视剧', '综艺', '动漫', '纪录片', '少儿']
const HTML_ENTITIES = { amp: '&', quot: '"', apos: "'", '#39': "'", lt: '<', gt: '>', nbsp: ' ' }

function chartTitles(values) {
  return [...new Set(values.filter((value) => typeof value === 'string').map((value) => value.trim()).filter(Boolean))].slice(0, 10)
}

export function parseIqiyiTitles(html) {
  const cards = html.matchAll(/<div\b([^>]*\bclass="[^"]*\brvi__tit1\b[^"]*"[^>]*)>/g)
  return chartTitles([...cards].map(([, attrs]) => attrs.match(/\stitle="([^"]+)"/)?.[1]
    ?.replace(/&(amp|quot|apos|#39|lt|gt|nbsp);/g, (_, key) => HTML_ENTITIES[key])))
}

export function parseTencentCharts(json) {
  const data = json?.data
  if (data?.ErrCode !== 0 || !Array.isArray(data.Results)) throw new Error('腾讯视频返回的榜单格式异常')
  const charts = new Map(data.Results.map((entry) => [
    entry?.ChannelName,
    chartTitles(Array.isArray(entry?.Result?.ListInfo) ? entry.Result.ListInfo.map((item) => item?.Query) : []),
  ]))
  return TENCENT_CHANNELS.filter((name) => charts.get(name)?.length)
    .map((name) => ({ name: `${name}热搜榜`, titles: charts.get(name) }))
}

async function fetchRank(url, source, format) {
  try {
    const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`${source}榜单请求失败（HTTP ${response.status}）`)
    }
    return await response[format]()
  } catch (error) {
    if (error.name === 'TimeoutError') throw new Error(`${source}榜单请求超时（10 秒）`)
    if (error instanceof TypeError) throw new Error(`暂时无法连接${source}榜单`)
    if (error instanceof SyntaxError) throw new Error(`${source}返回的榜单格式异常`)
    throw error
  }
}

function cacheCharts(source, readCharts) {
  let cached
  let pending
  return async () => {
    if (cached?.expiresAt > Date.now()) return cached.data
    pending ??= readCharts().then((charts) => {
      if (!charts.length) throw new Error(`${source}未返回可识别的影视榜单`)
      const data = { source, charts }
      cached = { data, expiresAt: Date.now() + 10 * 60 * 1000 }
      return data
    }).finally(() => { pending = undefined })
    return pending
  }
}

export const getIqiyiHotCharts = cacheCharts('爱奇艺', () => Promise.all(IQIYI_RANKS.map(async ([name, url]) => {
  const titles = parseIqiyiTitles(await fetchRank(url, '爱奇艺', 'text'))
  if (!titles.length) throw new Error(`爱奇艺未返回可识别的${name}`)
  return { name, titles }
})))

export const getTencentHotCharts = cacheCharts('腾讯视频', async () => {
  const url = new URL(TENCENT_RANKS)
  url.search = new URLSearchParams({ ChannelID: '', PageSize: '10', PageNum: '0', SceneID: '2' }).toString()
  return parseTencentCharts(await fetchRank(url, '腾讯视频', 'json'))
})
