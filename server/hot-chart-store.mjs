import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const sourceNames = {
  pan168: '绿洲9号（Pan168）',
  iqiyi: '爱奇艺',
  tencent: '腾讯视频',
  youku: '优酷',
  bilibili: '哔哩哔哩',
  maoyan: '猫眼',
  baidu: '百度',
}
const sourceKeys = Object.keys(sourceNames)
const categoryNames = {
  movie: '电影榜', tv: '电视榜', variety: '综艺榜',
  anime: '动漫榜', documentary: '纪录片榜', children: '少儿榜',
}
const chartTypes = new Set(['playback', 'search', 'resource', 'overall_heat'])
const isCategory = (key) => typeof key === 'string' && Object.hasOwn(categoryNames, key)
const nonempty = (value) => typeof value === 'string' && value.trim() !== ''
export const HOT_DAY_MS = 86_400_000
// Beijing 04:00 is UTC 20:00 on the preceding calendar day.
const SLOT_OFFSET = 20 * 3_600_000
export const hotSlotAt = (ms) => Math.floor((ms - SLOT_OFFSET) / HOT_DAY_MS) * HOT_DAY_MS + SLOT_OFFSET
export const isHotSource = (key) => typeof key === 'string' && (key === 'all' || Object.hasOwn(sourceNames, key))
const iso = (ms) => new Date(ms).toISOString()

const reasons = {
  empty: '来源未返回非空榜单',
  invalid: '来源榜单格式无效',
  upstream: '来源请求失败',
}
class InvalidSnapshot extends Error {
  constructor(reason) {
    super(reasons[reason])
    this.reason = reason
  }
}

function validateCharts(charts) {
  const keys = new Set()
  if (!Array.isArray(charts) || !charts.some((chart) => chart?.entries?.length > 0)) {
    throw new InvalidSnapshot('empty')
  }
  return charts.map(({ key, name, category = null, type, sourceDate, entries }) => {
    if (!nonempty(key) || keys.has(key) || !nonempty(name) || !chartTypes.has(type)
      || (category !== null && !isCategory(category)) || !Array.isArray(entries)) {
      throw new InvalidSnapshot('invalid')
    }
    keys.add(key)
    return {
      key, name, category, type, sourceDate,
      entries: entries.map((entry) => {
        if (!nonempty(entry?.text) || !Number.isSafeInteger(entry.rank) || entry.rank < 1
          || (entry.category != null && !isCategory(entry.category))
          || (entry.kind != null && entry.kind !== 'work' && entry.kind !== 'keyword')) {
          throw new InvalidSnapshot('invalid')
        }
        const { text, rank, category, kind, sourceItemId, workId, year, url,
          metricKind, metricValue, metricRaw, rankInferred } = entry
        return { text, rank, category, kind, sourceItemId, workId, year, url,
          metricKind, metricValue, metricRaw, rankInferred }
      }),
    }
  })
}

const withTitles = (chart) => ({ ...chart, titles: chart.entries.map(({ text }) => text) })

function explicitId(value) {
  return nonempty(value) || Number.isSafeInteger(value) ? String(value).trim() : ''
}

function workIdentity(source, entry) {
  const id = explicitId(entry.workId)
  // Only these explicitly namespaced IDs can be treated as cross-provider evidence.
  if (/^(?:imdb:tt[0-9]+|douban:[0-9]+|tmdb:(?:movie|tv):[0-9]+)$/.test(id)) {
    return JSON.stringify(['global', id])
  }
  if (id) return JSON.stringify(['local', source, id])
}

function itemIdentity(source, entry) {
  const id = explicitId(entry.sourceItemId)
  if (id) return JSON.stringify(['item', source, id])
}

function titleIdentity(entry) {
  const year = String(entry.year ?? '')
  if (!/^[1-9][0-9]{3}$/.test(year)) return null
  const title = entry.text.normalize('NFC').trim().replace(/\s+/gu, ' ')
  return JSON.stringify(['title-year', title, year])
}

function groupWorks(candidates, itemWorks) {
  const byId = new Map()
  for (const candidate of candidates) {
    const { workId, itemId } = candidate
    const id = workId ?? (itemId && (itemWorks.get(itemId) ?? itemId)) ?? Symbol()
    if (!byId.has(id)) byId.set(id, [])
    byId.get(id).push(candidate)
  }
  const byTitle = new Map()
  const separate = []
  for (const group of byId.values()) {
    const titles = new Set(group.map(({ entry }) => titleIdentity(entry)).filter(Boolean))
    if (!titles.size) separate.push(group)
    for (const title of titles) {
      if (!byTitle.has(title)) byTitle.set(title, [])
      byTitle.get(title).push({ group, ambiguous: titles.size > 1 })
    }
    if (titles.size > 1) separate.push(group)
  }
  for (const bucket of byTitle.values()) {
    const candidates = bucket.flatMap(({ group }) => group)
    const workIds = new Set(candidates.map(({ workId }) => workId).filter(Boolean))
    const itemBySource = new Map()
    const conflict = candidates.some(({ itemId, membership }) => {
      if (!itemId) return false
      const previous = itemBySource.get(membership.source)
      itemBySource.set(membership.source, itemId)
      return (previous !== undefined && previous !== itemId) || itemWorks.get(itemId) === null
    })
    // A title-only row must not bridge conflicting IDs or conflicting aliases.
    if (workIds.size > 1 || conflict || bucket.some(({ ambiguous }) => ambiguous)) {
      separate.push(...bucket.filter(({ ambiguous }) => !ambiguous).map(({ group }) => group))
    } else {
      separate.push(candidates)
    }
  }
  return separate
}

function aggregate(snapshots) {
  const charts = Object.entries(categoryNames).map(([category, name]) => ({
    key: category, name, category, type: 'overall_heat', entries: [],
  }))
  const groups = new Map(charts.map((chart) => [chart.key, { chart, candidates: [], itemWorks: new Map() }]))
  for (const { source, charts: originals, stale } of snapshots) {
    for (const original of originals) {
      const membership = { source, chartKey: original.key, chartName: original.name, stale }
      for (const entry of original.entries) {
        const category = entry.category === undefined ? original.category : entry.category
        const group = groups.get(category)
        if (!group || entry.kind === 'keyword') continue

        const workId = workIdentity(source, entry)
        const itemId = itemIdentity(source, entry)
        group.candidates.push({ workId, itemId, entry, membership })
        if (itemId && workId) {
          const existing = group.itemWorks.get(itemId)
          group.itemWorks.set(itemId, existing === undefined || existing === workId ? workId : null)
        }
      }
    }
  }
  for (const { chart, candidates, itemWorks } of groups.values()) {
    for (const group of groupWorks(candidates, itemWorks)) {
      const { text } = group[0].entry
      const year = group.find(({ entry }) => entry.year != null)?.entry.year
      const memberships = [...new Set(group.map(({ membership }) => membership))]
      chart.entries.push({ text, category: chart.category, kind: 'work', year, memberships })
    }
  }
  const collator = new Intl.Collator('zh-CN')
  for (const chart of charts) chart.entries.sort((a, b) => collator.compare(a.text, b.text))
  return charts.map(withTitles)
}

export function createHotChartStore({ filename, now = Date.now, onError = () => {} }) {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true })
  const db = new DatabaseSync(filename)
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS hot_chart_sources (
      source TEXT PRIMARY KEY,
      attempt_slot INTEGER NOT NULL,
      succeeded_at INTEGER,
      failed_at INTEGER,
      failure_reason TEXT
    );
    CREATE TABLE IF NOT EXISTS hot_chart_snapshots (
      id INTEGER PRIMARY KEY,
      source TEXT NOT NULL REFERENCES hot_chart_sources(source),
      collected_at INTEGER NOT NULL,
      charts_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS hot_chart_snapshots_latest ON hot_chart_snapshots(source, id DESC);
    CREATE TABLE IF NOT EXISTS hot_chart_entries (
      snapshot_id INTEGER NOT NULL REFERENCES hot_chart_snapshots(id) ON DELETE CASCADE,
      chart_index INTEGER NOT NULL,
      entry_index INTEGER NOT NULL,
      payload TEXT NOT NULL,
      PRIMARY KEY (snapshot_id, chart_index, entry_index)
    );
  `)
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      fn()
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  const addSnapshot = db.prepare('INSERT INTO hot_chart_snapshots (source, collected_at, charts_json) VALUES (?, ?, ?)')
  const addEntry = db.prepare('INSERT INTO hot_chart_entries VALUES (?, ?, ?, ?)')
  const prune = db.prepare(`
    DELETE FROM hot_chart_snapshots WHERE source = ? AND id < (
      SELECT id FROM hot_chart_snapshots WHERE source = ? ORDER BY id DESC LIMIT 1 OFFSET 29
    )
  `)
  function writeSnapshot(source, time, charts) {
    const headers = charts.map(({ entries, ...header }) => header)
    const { lastInsertRowid } = addSnapshot.run(source, time, JSON.stringify(headers))
    charts.forEach(({ entries }, chartIndex) => {
      entries.forEach((entry, entryIndex) => {
        addEntry.run(lastInsertRowid, chartIndex, entryIndex, JSON.stringify(entry))
      })
    })
    prune.run(source, source)
  }
  const columns = new Set(db.prepare('PRAGMA table_info(hot_chart_sources)').all().map(({ name }) => name))
  if (columns.has('charts_json')) {
    transaction(() => {
      for (const row of db.prepare('SELECT * FROM hot_chart_sources WHERE charts_json IS NOT NULL').all()) {
        writeSnapshot(row.source, row.succeeded_at, JSON.parse(row.charts_json))
      }
      db.exec('ALTER TABLE hot_chart_sources DROP COLUMN charts_json')
      if (!columns.has('failure_reason')) db.exec('ALTER TABLE hot_chart_sources ADD COLUMN failure_reason TEXT')
    })
  }
  const readAttempts = db.prepare('SELECT source, attempt_slot FROM hot_chart_sources')
  const readLatest = db.prepare(`
    SELECT status.*, snapshot.id AS snapshot_id, snapshot.charts_json
    FROM hot_chart_sources status
    LEFT JOIN hot_chart_snapshots snapshot ON snapshot.id = (
      SELECT id FROM hot_chart_snapshots WHERE source = status.source ORDER BY id DESC LIMIT 1
    )
    WHERE ? = 'all' OR status.source = ?
  `)
  const readEntries = db.prepare(`
    SELECT chart_index, payload FROM hot_chart_entries
    WHERE snapshot_id = ? ORDER BY chart_index, entry_index
  `)
  const success = db.prepare(`
    INSERT INTO hot_chart_sources (source, attempt_slot, succeeded_at) VALUES (?, ?, ?)
    ON CONFLICT(source) DO UPDATE SET
      attempt_slot = excluded.attempt_slot, succeeded_at = excluded.succeeded_at
  `)
  const failure = db.prepare(`
    INSERT INTO hot_chart_sources (source, attempt_slot, failed_at, failure_reason) VALUES (?, ?, ?, ?)
    ON CONFLICT(source) DO UPDATE SET
      attempt_slot = excluded.attempt_slot, failed_at = excluded.failed_at, failure_reason = excluded.failure_reason
  `)
  let inFlight

  function collectDue(sources) {
    if (inFlight) return inFlight
    inFlight = Promise.resolve().then(async () => {
      const slot = hotSlotAt(now())
      const attempts = new Map(readAttempts.all().map((row) => [row.source, row.attempt_slot]))
      const due = sourceKeys.filter((key) => typeof sources[key] === 'function'
        && (attempts.get(key) ?? -Infinity) < slot)
      const results = await Promise.allSettled(due.map(async (key) => {
        let charts
        try {
          charts = validateCharts(await sources[key]())
        } catch (error) {
          const reason = error instanceof InvalidSnapshot ? error.reason : 'upstream'
          failure.run(key, slot, now(), reason)
          onError(key, reasons[reason])
          return
        }
        const time = now()
        transaction(() => {
          success.run(key, slot, time)
          writeSnapshot(key, time, charts)
        })
      }))
      for (const result of results) if (result.status === 'rejected') throw result.reason
    }).finally(() => {
      inFlight = undefined
    })
    return inFlight
  }

  function get(sourceKey) {
    const slot = hotSlotAt(now())
    const rows = new Map(readLatest.all(sourceKey, sourceKey).map((row) => [row.source, row]))
    const keys = sourceKey === 'all' ? sourceKeys : [sourceKey]
    const snapshots = keys.flatMap((source) => {
      const row = rows.get(source)
      if (!row?.snapshot_id) return []
      const charts = JSON.parse(row.charts_json).map((header) => ({ ...header, entries: [] }))
      for (const { chart_index, payload } of readEntries.all(row.snapshot_id)) {
        charts[chart_index].entries.push(JSON.parse(payload))
      }
      return [{
        source,
        charts,
        collectedAt: iso(row.succeeded_at),
        stale: row.succeeded_at < slot || row.failed_at > row.succeeded_at,
      }]
    })
    if (!snapshots.length) {
      const failed = keys.map((key) => rows.get(key)).filter((row) => row?.failed_at != null)
        .sort((a, b) => b.failed_at - a.failed_at)[0]
      const message = failed
        ? `${sourceNames[sourceKey] ?? '总榜'}暂无有效榜单快照；最近采集失败于 ${iso(failed.failed_at)}（${reasons[failed.failure_reason] ?? reasons.upstream}）`
        : `${sourceNames[sourceKey] ?? '总榜'}暂无有效榜单快照；尚未成功采集`
      return { code: 503, message, data: null }
    }
    return {
      code: 200,
      message: 'success',
      data: {
        source: sourceNames[sourceKey] ?? '总榜',
        sourceKey,
        collectedAt: snapshots.map(({ collectedAt }) => collectedAt).sort().at(-1),
        stale: snapshots.some(({ stale }) => stale),
        ...(sourceKey === 'all' && { unavailableSources: keys.filter((key) => !rows.get(key)?.snapshot_id) }),
        charts: sourceKey === 'all' ? aggregate(snapshots) : snapshots[0].charts.map(withTitles),
      },
    }
  }

  return { collectDue, get, close: () => db.close() }
}
