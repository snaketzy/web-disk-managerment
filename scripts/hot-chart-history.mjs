import { DatabaseSync } from 'node:sqlite'
import { HOT_DAY_MS, isHotSource } from '../server/hot-chart-store.mjs'

const normalize = (text) => text.normalize('NFC').trim().replace(/\s+/gu, ' ')
const beijingOffset = 8 * 60 * 60 * 1000

function startOfDay(date) {
  const utc = /^\d{4}-\d{2}-\d{2}$/.test(date ?? '') ? Date.parse(`${date}T00:00:00Z`) : NaN
  if (!Number.isFinite(utc) || new Date(utc).toISOString().slice(0, 10) !== date) {
    throw new Error('Dates must be valid YYYY-MM-DD values (Beijing time).')
  }
  return utc - beijingOffset
}

function summarize([filename, source, chartKey, from, to, rawTitle, year, ...rest]) {
  const title = normalize(rawTitle ?? '')
  if (!filename || source === 'all' || !isHotSource(source) || !chartKey || !title
    || (year !== undefined && !/^[1-9]\d{3}$/.test(year)) || rest.length) {
    throw new Error('Usage: node scripts/hot-chart-history.mjs <sqlite> <source> <chart-key> <from> <to> <title> [year]')
  }
  const start = startOfDay(from)
  const end = startOfDay(to) + HOT_DAY_MS
  if (end <= start) throw new Error('The end date must not precede the start date.')

  const db = new DatabaseSync(filename, { readOnly: true })
  const byDay = new Map()
  try {
    const snapshots = db.prepare(`
      SELECT id, collected_at, charts_json FROM hot_chart_snapshots
      WHERE source = ? AND collected_at >= ? AND collected_at < ?
      ORDER BY collected_at, id
    `)
    const entries = db.prepare('SELECT payload FROM hot_chart_entries WHERE snapshot_id = ? AND chart_index = ?')
    for (const snapshot of snapshots.iterate(source, start, end)) {
      const index = JSON.parse(snapshot.charts_json).findIndex(({ key }) => key === chartKey)
      if (index < 0) continue
      const rows = entries.all(snapshot.id, index)
      if (!rows.length) continue
      const day = Math.floor((snapshot.collected_at - start) / HOT_DAY_MS)
      const matches = rows.map(({ payload }) => JSON.parse(payload)).filter((entry) =>
        normalize(entry.text) === title && (year === undefined || String(entry.year) === year))
      const rank = matches.reduce((best, entry) => Math.min(best, entry.rank), byDay.get(day) ?? Infinity)
      byDay.set(day, rank)
    }
  } finally {
    db.close()
  }
  const ranked = [...byDay].filter(([, rank]) => Number.isFinite(rank))
  const dateAt = (day) => new Date(start + day * HOT_DAY_MS + beijingOffset).toISOString().slice(0, 10)
  let longestObservedStreak = 0
  let previous = -2
  let streak = 0
  let bestRank = Infinity
  for (const [day, rank] of ranked) {
    streak = day === previous + 1 ? streak + 1 : 1
    longestObservedStreak = Math.max(longestObservedStreak, streak)
    bestRank = Math.min(bestRank, rank)
    previous = day
  }
  return {
    source, chartKey, title, year: year ?? null, from, to,
    onChartDays: ranked.length,
    observedOffChartDays: byDay.size - ranked.length,
    unknownDays: (end - start) / HOT_DAY_MS - byDay.size,
    longestObservedStreak,
    firstSeen: ranked.length ? dateAt(ranked[0][0]) : null,
    lastSeen: ranked.length ? dateAt(ranked.at(-1)[0]) : null,
    bestRank: ranked.length ? bestRank : null,
  }
}

try {
  console.log(JSON.stringify(summarize(process.argv.slice(2)), null, 2))
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
