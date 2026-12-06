import { createHash, timingSafeEqual } from 'node:crypto'
import { HOT_DAY_MS, hotSlotAt, isHotSource } from './hot-chart-store.mjs'

export function startHotChartScheduler({
  enabled = true, collect, now = Date.now,
  schedule = setTimeout, cancel = clearTimeout, onError = () => {},
}) {
  if (!enabled) return () => {}
  let stopped = false
  let timer
  async function tick() {
    const next = hotSlotAt(now()) + HOT_DAY_MS
    try {
      await collect()
    } catch (error) {
      onError(error)
    } finally {
      if (!stopped) {
        timer = schedule(tick, Math.max(0, next - now()))
        timer?.unref?.()
      }
    }
  }
  void tick()
  return () => {
    stopped = true
    if (timer !== undefined) cancel(timer)
  }
}

const digest = (token) => createHash('sha256').update(token).digest()

export function hotChartHandler({ get, defaultSource, token }) {
  const protectedRoute = token !== undefined
  const expected = token?.trim() ? digest(token.trim()) : null
  return (req, res) => {
    const reply = (code, message) => res.status(code).json({ code, message, data: null })
    res.set('Cache-Control', 'no-store')
    if (protectedRoute) {
      if (!expected) return reply(503, '热榜 API 未配置 WDM_HOT_API_TOKEN')
      const auth = /^Bearer +([A-Za-z0-9._~+/=-]+)$/i.exec(req.get('Authorization') ?? '')
      if (!auth || !timingSafeEqual(expected, digest(auth[1]))) {
        res.set('WWW-Authenticate', 'Bearer')
        return reply(401, '热榜 API Bearer 凭证无效或缺失')
      }
    }
    const source = req.query.source ?? defaultSource
    if (!isHotSource(source)) return reply(400, '不支持的影视榜单来源')
    try {
      const body = get(source)
      return res.status(body.code).json(body)
    } catch {
      return reply(503, '热榜 SQLite 数据暂不可读')
    }
  }
}
