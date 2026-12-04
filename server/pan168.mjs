// pan168.cn 当前将公开搜索页面重定向到这个站点。
const ORIGIN = 'https://kuakeziyuanba.com'
const SOURCES = [
  { type: 'media', label: '影视' },
  { type: 'resource', label: '资源' },
]

function decodeTitle(html) {
  const named = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' }
  return html.replace(/<[^>]+>/g, '').replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, value) => {
    if (!value.startsWith('#')) {
      const key = value.toLowerCase()
      return Object.hasOwn(named, key) ? named[key] : entity
    }
    const hex = value[1].toLowerCase() === 'x'
    const code = Number.parseInt(value.slice(hex ? 2 : 1), hex ? 16 : 10)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
  }).trim()
}

export function parsePan168Results(html, type) {
  const items = new Map()
  // 仅提取公开搜索结果卡片，不调用需要站点认证的取链接口。
  const cards = /<a\b[^>]*\shref="(\/(media|movie_collection|resource)\/detail\/[a-f0-9]{32})"[^>]*>([\s\S]*?)<\/a>/gi
  for (const [, path, section, card] of html.matchAll(cards)) {
    if ((section === 'resource') !== (type === 'resource')) continue
    const heading = card.match(/<h2\b[^>]*>([\s\S]*?)<\/h2>/i)
    const title = heading && decodeTitle(heading[1])
    if (title && !items.has(path)) items.set(path, { title, url: `${ORIGIN}${path}` })
  }
  if (!items.size && !html.includes('抱歉，无搜索结果')) {
    throw new Error('Pan168 未返回可识别的搜索结果，请打开原站确认')
  }
  return [...items.values()]
}

export async function searchPan168(keyword, fetchPage = fetch) {
  return Promise.all(SOURCES.map(async ({ type, label }) => {
    const url = new URL(`/search/${type}`, ORIGIN)
    url.search = new URLSearchParams({ keyword, tab: 'all' }).toString()
    const searchUrl = url.toString()
    try {
      const response = await fetchPage(url, {
        redirect: 'error',
        signal: AbortSignal.timeout(12000),
        headers: { Accept: 'text/html' },
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`Pan168 请求失败（HTTP ${response.status}）`)
      }
      const items = parsePan168Results(await response.text(), type)
      return { type, label, searchUrl, items }
    } catch (error) {
      const message = error.name === 'TimeoutError' ? 'Pan168 请求超时（12 秒）'
        : error instanceof TypeError ? '无法访问 Pan168，请打开原站确认'
          : error.message
      return { type, label, searchUrl, items: [], error: message }
    }
  }))
}

const HOT_CHARTS = ['电影榜', '国产剧榜', '港台剧榜', '欧美剧榜', '日韩剧榜']
const HOT_CACHE_MS = 10 * 60 * 1000
let hotCache
let hotRequest

export function parsePan168HotCharts(html) {
  const headings = [...html.matchAll(/<span\b[^>]*>\s*([^<>]{1,20}榜)\s*<\/span>\s*<div\b[^>]*><\/div>\s*<\/div>\s*<div class="flex flex-col gap-0">/g)]
  const charts = new Map()
  for (const [index, heading] of headings.entries()) {
    const name = heading[1].trim()
    if (!HOT_CHARTS.includes(name)) continue
    const content = html.slice(heading.index + heading[0].length, headings[index + 1]?.index)
    const titles = [...content.matchAll(/<a\b[^>]*\shref="\/media\/detail\/[a-f0-9]{32}"[^>]*>([\s\S]*?)<\/a>/gi)]
      .map(([, card]) => decodeTitle(card.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i)?.[1] ?? ''))
      .filter(Boolean)
    if (titles.length) charts.set(name, [...new Set(titles)].slice(0, 10))
  }
  if (!charts.size) throw new Error('绿洲9号未返回可识别的影视榜单')
  return HOT_CHARTS.filter((name) => charts.has(name)).map((name) => ({ name, titles: charts.get(name) }))
}

export async function getPan168HotCharts() {
  if (hotCache && hotCache.expiresAt > Date.now()) return hotCache.data
  hotRequest ??= (async () => {
    const response = await fetch(`${ORIGIN}/top`, {
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
      headers: { Accept: 'text/html' },
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`绿洲9号榜单请求失败（HTTP ${response.status}）`)
    }
    const data = { source: '绿洲9号（Pan168）', charts: parsePan168HotCharts(await response.text()) }
    hotCache = { data, expiresAt: Date.now() + HOT_CACHE_MS }
    return data
  })().catch((error) => {
    if (error.name === 'TimeoutError') throw new Error('绿洲9号榜单请求超时（12 秒）')
    if (error instanceof TypeError) throw new Error('暂时无法连接绿洲9号榜单')
    throw error
  }).finally(() => { hotRequest = undefined })
  return hotRequest
}
