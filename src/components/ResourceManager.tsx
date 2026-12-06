import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  useAdminStoragesQuery,
  useConnectPansouMutation,
  useCreatePansouSubscriptionMutation,
  useDeletePansouResourceMutation,
  useDeletePansouSubscriptionMutation,
  useGetPansouHotChartsQuery,
  useGetPansouResourcesQuery,
  useGetPansouSettingsQuery,
  useGetPansouSubscriptionsQuery,
  useGetPansouStateQuery,
  useParsePan123ShareMutation,
  useRunPansouSubscriptionMutation,
  useSavePansouSettingsMutation,
  useSearchPansouMutation,
  useTransferPan123ShareMutation,
  useCheckPan123ExistsMutation,
  useUpdatePansouResourceMutation,
  useUpdatePansouSubscriptionMutation,
  type PansouHotChart,
  type PansouHotEntry,
  type PansouHotSource,
} from '../features/fs/api'
import { usePrompt } from '../ui/PromptDialog'
import Pan168Search from './Pan168Search'
import type {
  Pan123ShareData,
  Pan123ShareFile,
  Pan123TransferItemResult,
  PansouResource,
  PansouResourceItem,
  PansouResourceStatus,
  PansouSettings,
  PansouSubscription,
} from '../types'

const STATUS_LABELS: Record<string, string> = { new: '未读', seen: '已读', ignored: '已忽略' }

function extractError(e: unknown): string {
  const err = e as { data?: { message?: string }; error?: string; message?: string }
  return err?.data?.message || err?.error || err?.message || '请求失败'
}

function splitList(s: string): string[] {
  return String(s || '')
    .split(/[\n,，]/)
    .map((x) => x.trim())
    .filter(Boolean)
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

function resourceText(item: { url: string; password: string }): string {
  return item.password ? `${item.url}\n提取码：${item.password}` : item.url
}

function fmtTime(v?: string): string {
  if (!v) return '—'
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString()
}

function fmtEpoch(ms?: number): string {
  if (!ms) return '—'
  return new Date(ms).toLocaleString()
}

function fmtInterval(mins: number): string {
  const m = Number(mins) || 1440
  if (m % 1440 === 0) return `${m / 1440} 天`
  if (m % 60 === 0) return `${m / 60} 小时`
  return `${m} 分钟`
}

function fmtSize(bytes: number): string {
  const n = Number(bytes) || 0
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = n / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`
}

// 生成 123 上合法的目录名：去掉路径分隔符/控制字符，收敛空白并限长
function sanitizeDirName(name: string): string {
  return String(name || '')
    .replace(/[\\/\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, 80)
}

interface CloudPickerProps {
  cloudTypes: Record<string, string>
  value: string[]
  onChange: (next: string[]) => void
}

function CloudPicker({ cloudTypes, value, onChange }: CloudPickerProps) {
  const entries = Object.entries(cloudTypes)
  return (
    <div className="pansou-chips">
      <button
        type="button"
        className={`chip${value.length === 0 ? ' chip-active' : ''}`}
        onClick={() => onChange([])}
      >
        全部
      </button>
      {entries.map(([code, name]) => {
        const active = value.includes(code)
        return (
          <button
            key={code}
            type="button"
            className={`chip${active ? ' chip-active' : ''}`}
            onClick={() => onChange(active ? value.filter((c) => c !== code) : [...value, code])}
          >
            {name}
          </button>
        )
      })}
    </div>
  )
}

const RESOURCE_TABS = [
  ['pansou', 'pansou'],
  ['pan168', 'pan168'],
  ['hot', '热搜资源'],
] as const

const PANSOU_TABS = [
  ['search', '搜索资源'],
  ['subscriptions', '我的订阅'],
  ['resources', '资源索引'],
] as const

type ResourceTab = typeof RESOURCE_TABS[number][0]
type PansouView = typeof PANSOU_TABS[number][0]

const HOT_CHART_TABS = [
  ['all', '总榜'],
  ['pan168', '绿洲9号'],
  ['iqiyi', '爱奇艺'],
  ['tencent', '腾讯视频'],
  ['youku', '优酷'],
  ['bilibili', '哔哩哔哩'],
  ['maoyan', '猫眼'],
  ['baidu', '百度'],
] as const satisfies readonly (readonly [PansouHotSource, string])[]

const HOT_TOTAL_GROUPS = [
  ['movie', '电影榜'],
  ['tv', '电视榜'],
  ['variety', '综艺榜'],
  ['anime', '动漫榜'],
  ['documentary', '纪录片榜'],
  ['children', '少儿榜'],
] as const

const MAX_SEARCH_KEYWORDS = 20

function hotSourceLabel(source: string): string {
  return HOT_CHART_TABS.find(([key]) => key === source)?.[1] ?? source
}

/** 触发「转存到123」的资源信息 */
interface TransferTarget {
  url: string
  password: string
  title: string
}

export default function ResourceManager() {
  const [provider, setProvider] = useState<ResourceTab>('pansou')
  const [view, setView] = useState<PansouView>('search')
  const [hotKeywords, setHotKeywords] = useState<string[] | null>(null)
  const [hotSearchId, setHotSearchId] = useState(0)
  const [hotSource, setHotSource] = useState<PansouHotSource>('all')

  return (
    <div className="pansou-view">
      <div className="pansou-toolbar">
        <div className="pansou-tabs" role="group" aria-label="资源管理栏目">
          {RESOURCE_TABS.map(([name, label]) => (
            <button
              type="button"
              key={name}
              aria-pressed={provider === name}
              className={`pansou-tab${provider === name ? ' pansou-tab-active' : ''}`}
              onClick={() => setProvider(name)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <PansouManager
        hidden={provider !== 'pansou'}
        view={view}
        onViewChange={(next) => { setHotKeywords(null); setView(next) }}
        hotKeywords={hotKeywords}
        hotSearchId={hotSearchId}
      />
      <div className="resource-provider-panel" hidden={provider !== 'pan168'}>
        <Pan168Search />
      </div>
      {provider === 'hot' && (
        <div className="resource-provider-panel">
          <div className="pansou-body">
            <HotChartsView
              source={hotSource}
              onSourceChange={setHotSource}
              onSearch={(titles) => {
                if (!titles.length) return
                setHotKeywords(titles)
                setHotSearchId((id) => id + 1)
                setView('search')
                setProvider('pansou')
              }}
            />
          </div>
        </div>
      )}
    </div>
  )
}

function PansouManager({ hidden, view, onViewChange, hotKeywords, hotSearchId }: {
  hidden: boolean
  view: PansouView
  onViewChange: (view: PansouView) => void
  hotKeywords: string[] | null
  hotSearchId: number
}) {
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [subFormOpen, setSubFormOpen] = useState(false)
  const [transferTarget, setTransferTarget] = useState<TransferTarget | null>(null)

  const settingsQ = useGetPansouSettingsQuery()
  const cloudTypes = settingsQ.data?.data?.cloudTypes ?? {}
  const sources = settingsQ.data?.data?.sources ?? { all: '全部' }
  const settings = settingsQ.data?.data?.settings

  const openTransfer = (item: { url: string; password: string; title: string }) =>
    setTransferTarget({ url: item.url, password: item.password, title: item.title })

  return (
    <div className="resource-provider-panel" hidden={hidden}>
      <div className="pansou-toolbar">
        <div className="pansou-tabs">
          {PANSOU_TABS.map(([v, label]) => (
            <button
              key={v}
              type="button"
              aria-pressed={view === v}
              className={`pansou-tab${view === v ? ' pansou-tab-active' : ''}`}
              onClick={() => onViewChange(v)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="pansou-actions">
          <button className="btn" onClick={() => setSettingsOpen(true)}>
            盘搜设置
          </button>
          {view === 'subscriptions' && (
            <button className="btn btn-primary" onClick={() => setSubFormOpen(true)}>
              添加订阅
            </button>
          )}
        </div>
      </div>
      <div className="pansou-body">
        {view === 'search' && (
          <SearchView
            key={hotSearchId}
            initialKeywords={hotKeywords}
            cloudTypes={cloudTypes}
            sources={sources}
            configured={!!settings?.url}
            onOpenSettings={() => setSettingsOpen(true)}
            onTransfer123={openTransfer}
          />
        )}
        {view === 'subscriptions' && (
          <SubscriptionsView
            cloudTypes={cloudTypes}
            sources={sources}
            formOpen={subFormOpen}
            setFormOpen={setSubFormOpen}
          />
        )}
        {view === 'resources' && <ResourcesView cloudTypes={cloudTypes} onTransfer123={openTransfer} />}
      </div>
      {settingsOpen && <SettingsDialog initial={settings} onClose={() => setSettingsOpen(false)} />}
      {transferTarget && <Transfer123Dialog item={transferTarget} onClose={() => setTransferTarget(null)} />}
    </div>
  )
}

function HotChartsView({ source, onSourceChange, onSearch }: {
  source: PansouHotSource
  onSourceChange: (source: PansouHotSource) => void
  onSearch: (titles: string[]) => void
}) {
  const [selectedEntries, setSelectedEntries] = useState<Map<string, string>>(() => new Map())
  const chartsQ = useGetPansouHotChartsQuery(source, { refetchOnMountOrArgChange: 600 })
  const data = chartsQ.currentData?.data
  const isTotal = source === 'all'
  const unavailableSources = isTotal
    ? HOT_CHART_TABS.filter(([key]) => key !== 'all' && data?.unavailableSources?.includes(key)).map(([key]) => key)
    : []
  const charts: PansouHotChart[] = !data ? [] : isTotal
    ? HOT_TOTAL_GROUPS.map(([key, name]) => ({
      titles: [],
      ...data.charts.find((chart) => chart.key === key || chart.name === name),
      key,
      name,
    }))
    : data.charts
  const collectedAt = typeof data?.collectedAt === 'number'
    ? fmtEpoch(data.collectedAt)
    : fmtTime(data?.collectedAt)
  const keywords = new Set(selectedEntries.values())
  const atLimit = keywords.size >= MAX_SEARCH_KEYWORDS

  function toggleEntry(id: string, keyword: string) {
    setSelectedEntries((current) => {
      const next = new Map(current)
      if (next.delete(id)) return next
      const currentKeywords = new Set(next.values())
      if (currentKeywords.size >= MAX_SEARCH_KEYWORDS && !currentKeywords.has(keyword)) return current
      return next.set(id, keyword)
    })
  }

  return (
    <div className="pansou-section">
      <div className="hot-source-bar">
        <span className="hot-source-label" aria-hidden="true">榜单来源</span>
        <div className="hot-source-options" role="group" aria-label="影视热榜来源">
          {HOT_CHART_TABS.map(([key, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={source === key}
              onClick={() => {
                if (key === source) return
                setSelectedEntries(new Map())
                onSourceChange(key)
              }}
            >
              {label}
              {key !== 'all' && unavailableSources.includes(key) && (
                <span className="hot-stale">（暂无快照）</span>
              )}
            </button>
          ))}
        </div>
      </div>
      {(chartsQ.isLoading || chartsQ.isFetching) && !data && (
        <div className="pansou-empty" role="status">正在加载影视热榜…</div>
      )}
      {chartsQ.isError && (
        <div className="pansou-notice" role="alert">
          {extractError(chartsQ.error)}
          <button type="button" className="link-btn" disabled={chartsQ.isFetching} onClick={() => void chartsQ.refetch()}>
            重试
          </button>
        </div>
      )}
      {data && (
        <>
          <div className="pansou-hint hot-chart-meta">
            <span>榜单来源：{hotSourceLabel(source)}</span>
            {!isTotal && <span>采集时间：{collectedAt}</span>}
            {data.stale && (
              <span className="hot-stale">
                {isTotal ? '总榜包含已过期的来源快照' : '榜单已过期，当前显示缓存数据'}
              </span>
            )}
            <div className="hot-search-actions">
              <span role="status">已选关键词 {keywords.size} / {MAX_SEARCH_KEYWORDS}</span>
              <button
                type="button"
                className="btn btn-primary hot-search-all"
                disabled={!keywords.size}
                onClick={() => onSearch([...keywords])}
              >
                搜索
              </button>
            </div>
          </div>
          {unavailableSources.length > 0 && (
            <div className="pansou-notice" role="status">
              以下来源暂无可用快照，未纳入总榜：{unavailableSources.map(hotSourceLabel).join('、')}
            </div>
          )}
          {charts.length === 0 && <div className="pansou-empty">暂无榜单</div>}
          {charts.map((chart) => (
            <HotChart
              key={chart.key ?? chart.name}
              chart={chart}
              isTotal={isTotal}
              selectedEntries={selectedEntries}
              canSelect={(keyword) => !atLimit || keywords.has(keyword)}
              onToggle={toggleEntry}
            />
          ))}
        </>
      )}
    </div>
  )
}

function HotChart({ chart, isTotal, selectedEntries, canSelect, onToggle }: {
  chart: PansouHotChart
  isTotal: boolean
  selectedEntries: ReadonlyMap<string, string>
  canSelect: (keyword: string) => boolean
  onToggle: (id: string, keyword: string) => void
}) {
  const entries: PansouHotEntry[] = chart.entries ?? chart.titles.map((text) => ({ text }))
  const visibleEntries = entries.filter(({ text }) => text.trim())
  return (
    <section className="pansou-list" aria-label={chart.name}>
      <div className="pansou-list-head">
        <h3 className="hot-chart-title">{chart.name}</h3>
      </div>
      {visibleEntries.length ? (
        <ul className={`pansou-card hot-chart-entries${isTotal ? ' hot-chart-total' : ''}`}>
          {visibleEntries.map(({ text, rank, memberships }, index) => {
            const keyword = text.trim()
            const id = JSON.stringify([chart.key ?? chart.name, rank ?? index, keyword])
            const checked = selectedEntries.has(id)
            return (
              <li key={id} className="hot-chart-entry">
                <label className={`chip hot-chart-choice${checked ? ' chip-active' : ''}`}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!checked && !canSelect(keyword)}
                    onChange={() => onToggle(id, keyword)}
                  />
                  <span>{!isTotal && rank != null ? `${rank}. ` : ''}{text}</span>
                </label>
                {isTotal && !!memberships?.length && (
                  <ul className="hot-memberships" aria-label="入选来源榜单">
                    {memberships.map(({ source, chartKey, chartName, stale }) => (
                      <li key={`${source}:${chartKey}`} className={stale ? 'hot-stale' : undefined}>
                        {hotSourceLabel(source)} · {chartName}{stale && '（已过期）'}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            )
          })}
        </ul>
      ) : <div className="pansou-empty">暂无热词</div>}
    </section>
  )
}

interface SearchViewProps {
  initialKeywords: string[] | null
  cloudTypes: Record<string, string>
  sources: Record<string, string>
  configured: boolean
  onOpenSettings: () => void
  onTransfer123: (item: { url: string; password: string; title: string }) => void
}

interface SearchResultGroup {
  keyword: string
  items: PansouResourceItem[]
  error?: string
}

function uniqueResourceLinks(items: PansouResourceItem[]): PansouResourceItem[] {
  const byUrl = new Map<string, PansouResourceItem>()
  for (const item of items) {
    const previous = byUrl.get(item.url)
    if (!previous || (!previous.password && item.password)) byUrl.set(item.url, item)
  }
  return [...byUrl.values()]
}

function SearchView({ initialKeywords, cloudTypes, sources, configured, onOpenSettings, onTransfer123 }: SearchViewProps) {
  const { prompt } = usePrompt()
  const initialKeyword = initialKeywords?.join(', ') ?? ''
  const [kw, setKw] = useState(initialKeyword)
  const startedHotSearch = useRef(false)
  const activeSearch = useRef<Set<() => void> | null>(null)
  const [progress, setProgress] = useState<{ completed: number; total: number } | null>(null)
  const [source, setSource] = useState('all')
  const [clouds, setClouds] = useState<string[]>([])
  const [include, setInclude] = useState('')
  const [exclude, setExclude] = useState('')
  const [groups, setGroups] = useState<SearchResultGroup[]>([])
  const [msg, setMsg] = useState('')
  const [search] = useSearchPansouMutation()
  const isLoading = progress !== null
  const resultCount = groups.reduce((count, group) => count + group.items.length, 0)

  // 「已存在」校验：先选 123 挂载 + 分类，再对全部结果按目录名比对
  const storagesQ = useAdminStoragesQuery()
  const mounts = (storagesQ.data?.data?.content ?? []).filter((s) => s.driver === '123 Open')
  const [dstMount, setDstMount] = useState('')
  const [category, setCategory] = useState('')
  const [checking, setChecking] = useState(false)
  const [checkErr, setCheckErr] = useState('')
  const [existsMap, setExistsMap] = useState(() => new Map<string, boolean>())
  const [checkExists] = useCheckPan123ExistsMutation()

  useEffect(() => () => {
    const pending = activeSearch.current
    activeSearch.current = null
    pending?.forEach((abort) => abort())
  }, [])

  const doSearch = useCallback(async (keywords: string[]) => {
    if (activeSearch.current) return
    const queries = [...new Set(keywords.map((keyword) => keyword.trim()).filter(Boolean))]
    if (!queries.length) {
      setMsg('请输入搜索关键词')
      return
    }
    if (queries.length > MAX_SEARCH_KEYWORDS) {
      setMsg(`每次最多搜索 ${MAX_SEARCH_KEYWORDS} 个关键词`)
      return
    }
    const pending = new Set<() => void>()
    activeSearch.current = pending
    setMsg('')
    setGroups([])
    setExistsMap(new Map())
    setCheckErr('')
    setProgress({ completed: 0, total: queries.length })

    const filters = { source, cloudTypes: clouds, include: splitList(include), exclude: splitList(exclude) }
    const results: SearchResultGroup[] = queries.map((keyword) => ({ keyword, items: [] }))
    let next = 0
    let completed = 0
    async function worker() {
      while (activeSearch.current === pending && next < queries.length) {
        const index = next++
        const query = queries[index]
        const request = search({ query, ...filters })
        const abort = () => request.abort()
        pending.add(abort)
        try {
          const res = await request.unwrap()
          results[index].items = uniqueResourceLinks(res.data?.resources ?? [])
        } catch (error) {
          results[index].error = extractError(error)
        } finally {
          pending.delete(abort)
          completed += 1
          if (activeSearch.current === pending) setProgress({ completed, total: queries.length })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(2, queries.length) }, () => worker()))
    if (activeSearch.current !== pending) return

    activeSearch.current = null
    setProgress(null)
    setGroups(results)
  }, [search, source, clouds, include, exclude])

  useEffect(() => {
    if (!configured || !initialKeywords || initialKeyword !== kw || startedHotSearch.current) return
    const timer = window.setTimeout(() => {
      startedHotSearch.current = true
      void doSearch(initialKeywords)
    }, 0)
    return () => window.clearTimeout(timer)
  }, [configured, initialKeywords, initialKeyword, kw, doSearch])

  const searchInput = () => doSearch(initialKeywords && kw === initialKeyword ? initialKeywords : splitList(kw))

  async function checkAll() {
    setCheckErr('')
    setExistsMap(new Map())
    if (!dstMount) {
      setCheckErr('请先选择 123 挂载')
      return
    }
    if (!resultCount) return
    const dstDir = category ? `${dstMount}/${category}` : dstMount
    const names = [...new Set(groups.flatMap(({ items }) => items.map((it) => sanitizeDirName(it.title || ''))))]
    setChecking(true)
    try {
      const res = await checkExists({ dstMount, dstDir, names }).unwrap()
      const list = res.data?.results ?? []
      setExistsMap(new Map(names.map((name, i) => [name, !!list[i]?.exists])))
    } catch (e) {
      setCheckErr(extractError(e))
    } finally {
      setChecking(false)
    }
  }

  async function copyItem(it: PansouResourceItem) {
    const ok = await copyText(resourceText(it))
    if (!ok) await prompt({ title: '复制链接', label: '请手动复制以下内容', defaultValue: resourceText(it) })
  }

  return (
    <div className="pansou-section pansou-search-section">
      {!configured && (
        <div className="pansou-notice">
          尚未配置盘搜服务地址。
          <button className="link-btn" onClick={onOpenSettings}>
            去设置
          </button>
        </div>
      )}
      <div className="pansou-form">
        <div className="pansou-row">
          <input
            className="modal-input"
            placeholder="输入关键词，多个用逗号分隔"
            value={kw}
            onChange={(e) => setKw(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && !isLoading) void searchInput()
            }}
          />
          <select
            className="modal-input pansou-select"
            value={source}
            onChange={(e) => setSource(e.target.value)}
          >
            {Object.entries(sources).map(([code, name]) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </select>
          <button className="btn btn-primary" disabled={isLoading} onClick={() => void searchInput()}>
            {isLoading ? '搜索中…' : '搜索'}
          </button>
        </div>
        <div className="pansou-field">
          <span className="pansou-field-label">网盘类型</span>
          <CloudPicker cloudTypes={cloudTypes} value={clouds} onChange={setClouds} />
        </div>
        <div className="pansou-row">
          <input
            className="modal-input"
            placeholder="包含关键词（逗号分隔，可留空）"
            value={include}
            onChange={(e) => setInclude(e.target.value)}
          />
          <input
            className="modal-input"
            placeholder="排除关键词（逗号分隔，可留空）"
            value={exclude}
            onChange={(e) => setExclude(e.target.value)}
          />
        </div>
      </div>
      {progress && progress.total > 1 && (
        <div className="pansou-hint" role="status">已搜索 {progress.completed} / {progress.total} 个关键词</div>
      )}
      {msg && <div className="pansou-msg">{msg}</div>}
      {groups.length > 0 && (
        <div className="pansou-list pansou-search-results" role="region" aria-label="PanSou 搜索结果" tabIndex={0}>
          <div className="pansou-list-head">共 {groups.length} 个关键词，{resultCount} 条链接</div>
          {resultCount > 0 && <div className="pansou-check-bar">
            <select
              className="modal-input pansou-select"
              value={dstMount}
              onChange={(e) => {
                setDstMount(e.target.value)
                setExistsMap(new Map())
              }}
            >
              <option value="">选择 123 挂载…</option>
              {mounts.map((m) => (
                <option key={m.mount_path} value={m.mount_path}>
                  {m.mount_path}
                </option>
              ))}
            </select>
            <div className="pansou-cat-radios">
              {['movie', 'tv', 'documents'].map((c) => (
                <label key={c} title={`校验 ${c} 目录`}>
                  <input
                    type="radio"
                    name="pansou-check-category"
                    checked={category === c}
                    onChange={() => {
                      setCategory((cur) => (cur === c ? '' : c))
                      setExistsMap(new Map())
                    }}
                  />
                  {c}
                </label>
              ))}
            </div>
            <button className="btn" disabled={checking || !dstMount} onClick={() => void checkAll()}>
              {checking ? '校验中…' : '一键校验全部'}
            </button>
          </div>}
          {resultCount > 0 && mounts.length === 0 && (
            <div className="pansou-hint">未找到「123 开放平台」挂载，请先在「挂载管理」里添加 123 Open 存储。</div>
          )}
          {checkErr && <div className="pansou-msg">{checkErr}</div>}
          {groups.map((group) => (
            <SearchResultDetails key={group.keyword} group={group} initiallyOpen={groups.length === 1}>
              {() => group.items.map((it) => (
                <ResourceRow
                  key={it.url}
                  item={it}
                  cloudTypes={cloudTypes}
                  exists={existsMap.get(sanitizeDirName(it.title || ''))}
                  onCopy={() => void copyItem(it)}
                  onTransfer123={() => onTransfer123(it)}
                />
              ))}
            </SearchResultDetails>
          ))}
        </div>
      )}
    </div>
  )
}

function SearchResultDetails({ group, initiallyOpen, children }: {
  group: SearchResultGroup
  initiallyOpen: boolean
  children: () => ReactNode
}) {
  const [open, setOpen] = useState(initiallyOpen)
  return (
    <details className="pansou-result-group" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <span className="pansou-result-group-name">{group.keyword}</span>
        <span className="pansou-result-group-count">{group.error ? '搜索失败' : `${group.items.length} 条链接`}</span>
      </summary>
      {open && (
        group.error ? <div className="pansou-msg">{group.error}</div>
          : group.items.length ? children()
            : <div className="pansou-empty">没有找到资源</div>
      )}
    </details>
  )
}

interface ResourceRowProps {
  item: PansouResourceItem
  cloudTypes: Record<string, string>
  exists?: boolean
  onCopy: () => void
  onTransfer123: () => void
}

function ResourceRow({ item, cloudTypes, exists, onCopy, onTransfer123 }: ResourceRowProps) {
  return (
    <div className="pansou-card">
      <div className="pansou-card-main">
        <div className="pansou-card-title">
          {item.title || '(无标题)'}
          {exists !== undefined && (
            <span className={`badge${exists ? ' badge-on' : ' badge-off'}`}>{exists ? '已存在' : '未存在'}</span>
          )}
        </div>
        <div className="pansou-card-meta">
          <span className="badge">{cloudTypes[item.cloud] || item.cloud}</span>
          {item.source && <span className="pansou-meta-item">{item.source}</span>}
          {item.published && <span className="pansou-meta-item">{item.published}</span>}
          {item.password && <span className="pansou-meta-item">提取码：{item.password}</span>}
        </div>
        <div className="pansou-card-url" title={item.url}>
          {item.url}
        </div>
      </div>
      <div className="pansou-card-actions">
        <button className="btn" onClick={onCopy}>
          复制链接
        </button>
        <button className="btn" onClick={() => window.open(item.url, '_blank', 'noopener')}>
          打开网盘
        </button>
        {item.cloud === '123' && (
          <button className="btn" onClick={onTransfer123}>
            转存到123
          </button>
        )}
      </div>
    </div>
  )
}

interface SubscriptionsViewProps {
  cloudTypes: Record<string, string>
  sources: Record<string, string>
  formOpen: boolean
  setFormOpen: (open: boolean) => void
}

function SubscriptionsView({ cloudTypes, sources, formOpen, setFormOpen }: SubscriptionsViewProps) {
  const { confirm } = usePrompt()
  const [editing, setEditing] = useState<PansouSubscription | null>(null)
  const subsQ = useGetPansouSubscriptionsQuery()
  const stateQ = useGetPansouStateQuery(undefined, { pollingInterval: 4000 })
  const [deleteSub] = useDeletePansouSubscriptionMutation()
  const [runSub] = useRunPansouSubscriptionMutation()
  const [updateSub] = useUpdatePansouSubscriptionMutation()
  const [msg, setMsg] = useState('')

  const subs = subsQ.data?.data ?? []
  const running = stateQ.data?.data?.running ?? false

  function closeForm() {
    setFormOpen(false)
    setEditing(null)
  }

  async function doRun(sub: PansouSubscription) {
    setMsg('')
    try {
      await runSub(sub.id).unwrap()
      setMsg(`已开始搜索「${sub.title}」，稍后可到「资源索引」查看结果`)
    } catch (e) {
      setMsg(extractError(e))
    }
  }

  async function doToggle(sub: PansouSubscription) {
    try {
      await updateSub({ id: sub.id, enabled: !sub.enabled }).unwrap()
    } catch (e) {
      setMsg(extractError(e))
    }
  }

  async function doDelete(sub: PansouSubscription) {
    const ok = await confirm({
      title: '删除订阅',
      message: `确定删除订阅「${sub.title}」吗？已索引的历史资源不会被删除。`,
      okText: '删除',
      danger: true,
    })
    if (!ok) return
    try {
      await deleteSub(sub.id).unwrap()
    } catch (e) {
      setMsg(extractError(e))
    }
  }

  return (
    <div className="pansou-section">
      {msg && <div className="pansou-msg">{msg}</div>}
      {running && <div className="pansou-notice">后台正在搜索订阅，请稍候…</div>}
      {subsQ.isLoading && <div className="pansou-msg">加载中…</div>}
      {!subsQ.isLoading && subs.length === 0 && (
        <div className="pansou-empty">暂无订阅，点击右上角「添加订阅」开始追新。</div>
      )}
      {subs.length > 0 && (
        <div className="pansou-list">
          {subs.map((sub) => (
            <div className="pansou-card" key={sub.id}>
              <div className="pansou-card-main">
                <div className="pansou-card-title">
                  {sub.title}
                  <span className={`badge${sub.enabled ? '' : ' badge-muted'}`}>
                    {sub.enabled ? '已启用' : '已停用'}
                  </span>
                </div>
                <div className="pansou-card-meta">
                  <span className="pansou-meta-item">关键词：{sub.query}</span>
                  <span className="pansou-meta-item">来源：{sources[sub.source] || sub.source}</span>
                  <span className="pansou-meta-item">频率：{fmtInterval(sub.intervalMinutes)}</span>
                  <span className="pansou-meta-item">
                    网盘：{sub.cloudTypes.length ? sub.cloudTypes.map((c) => cloudTypes[c] || c).join('/') : '全部'}
                  </span>
                  {sub.include.length > 0 && (
                    <span className="pansou-meta-item">包含：{sub.include.join('/')}</span>
                  )}
                  {sub.exclude.length > 0 && (
                    <span className="pansou-meta-item">排除：{sub.exclude.join('/')}</span>
                  )}
                </div>
                <div className="pansou-card-meta">
                  <span className="pansou-meta-item">上次运行：{fmtTime(sub.lastRun)}</span>
                  <span className="pansou-meta-item">
                    状态：{sub.lastStatus === 'error' ? '失败' : sub.lastStatus === 'running' ? '运行中' : sub.lastStatus === 'ok' ? '成功' : '待运行'}
                  </span>
                  <span className="pansou-meta-item">新增：{sub.lastCount}</span>
                </div>
              </div>
              <div className="pansou-card-actions">
                <button className="btn" disabled={running} onClick={() => void doRun(sub)}>
                  立即运行
                </button>
                <button
                  className="btn"
                  onClick={() => {
                    setEditing(sub)
                    setFormOpen(true)
                  }}
                >
                  编辑
                </button>
                <button className="btn" onClick={() => void doToggle(sub)}>
                  {sub.enabled ? '停用' : '启用'}
                </button>
                <button className="btn btn-danger" onClick={() => void doDelete(sub)}>
                  删除
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
      {formOpen && (
        <SubscriptionForm
          cloudTypes={cloudTypes}
          sources={sources}
          initial={editing}
          onClose={closeForm}
        />
      )}
    </div>
  )
}

interface SubscriptionFormProps {
  cloudTypes: Record<string, string>
  sources: Record<string, string>
  initial: PansouSubscription | null
  onClose: () => void
}

function SubscriptionForm({ cloudTypes, sources, initial, onClose }: SubscriptionFormProps) {
  const [title, setTitle] = useState(initial?.title ?? '')
  const [query, setQuery] = useState(initial?.query ?? '')
  const [source, setSource] = useState(initial?.source ?? 'all')
  const [clouds, setClouds] = useState<string[]>(initial?.cloudTypes ?? [])
  const [include, setInclude] = useState((initial?.include ?? []).join(','))
  const [exclude, setExclude] = useState((initial?.exclude ?? []).join(','))
  const [enabled, setEnabled] = useState(initial?.enabled ?? true)
  const [intervalMinutes, setIntervalMinutes] = useState(initial?.intervalMinutes ?? 1440)
  const [msg, setMsg] = useState('')

  const [createSub, createState] = useCreatePansouSubscriptionMutation()
  const [updateSub, updateState] = useUpdatePansouSubscriptionMutation()
  const busy = createState.isLoading || updateState.isLoading

  async function submit() {
    const q = query.trim()
    if (!q) {
      setMsg('订阅关键词不能为空')
      return
    }
    const payload = {
      title: title.trim() || q,
      query: q,
      source,
      cloudTypes: clouds,
      include: splitList(include),
      exclude: splitList(exclude),
      enabled,
      intervalMinutes: Number(intervalMinutes) > 0 ? Number(intervalMinutes) : 1440,
    }
    try {
      if (initial) await updateSub({ id: initial.id, ...payload }).unwrap()
      else await createSub(payload).unwrap()
      onClose()
    } catch (e) {
      setMsg(extractError(e))
    }
  }

  return (
    <div className="modal-overlay" onMouseDown={onClose}>
      <div className="modal modal-wide" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-title">{initial ? '编辑订阅' : '添加订阅'}</div>
        <label className="modal-label">标题（留空则用关键词）</label>
        <input className="modal-input" value={title} onChange={(e) => setTitle(e.target.value)} />
        <label className="modal-label">关键词</label>
        <input
          className="modal-input"
          placeholder="如：庆余年"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="pansou-form-row">
          <div>
            <label className="modal-label">搜索来源</label>
            <select
              className="modal-input pansou-select"
              value={source}
              onChange={(e) => setSource(e.target.value)}
            >
              {Object.entries(sources).map(([code, name]) => (
                <option key={code} value={code}>
                  {name}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="modal-label">搜索频率（分钟）</label>
            <input
              className="modal-input"
              type="number"
              min={5}
              value={intervalMinutes}
              onChange={(e) => setIntervalMinutes(Number(e.target.value))}
            />
          </div>
          <div>
            <label className="modal-label">启用</label>
            <select
              className="modal-input pansou-select"
              value={enabled ? '1' : '0'}
              onChange={(e) => setEnabled(e.target.value === '1')}
            >
              <option value="1">启用</option>
              <option value="0">停用</option>
            </select>
          </div>
        </div>
        <label className="modal-label">网盘类型</label>
        <CloudPicker cloudTypes={cloudTypes} value={clouds} onChange={setClouds} />
        <label className="modal-label">包含关键词（逗号分隔，可留空）</label>
        <input className="modal-input" value={include} onChange={(e) => setInclude(e.target.value)} />
        <label className="modal-label">排除关键词（逗号分隔，可留空）</label>
        <input className="modal-input" value={exclude} onChange={(e) => setExclude(e.target.value)} />
        {msg && <div className="pansou-msg">{msg}</div>}
        <div className="modal-actions">
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn btn-primary" disabled={busy} onClick={() => void submit()}>
            {busy ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  )
}

interface ResourcesViewProps {
  cloudTypes: Record<string, string>
  onTransfer123: (item: { url: string; password: string; title: string }) => void
}

function ResourcesView({ cloudTypes, onTransfer123 }: ResourcesViewProps) {
  const { confirm } = usePrompt()
  const [status, setStatus] = useState('all')
  const [subscription, setSubscription] = useState('')
  const [q, setQ] = useState('')
  const [kw, setKw] = useState('')
  const [page, setPage] = useState(1)
  const pageSize = 50

  const subsQ = useGetPansouSubscriptionsQuery()
  const listQ = useGetPansouResourcesQuery({ status, subscription: subscription || undefined, q: kw || undefined, page, pageSize })
  const [updateRes] = useUpdatePansouResourceMutation()
  const [deleteRes] = useDeletePansouResourceMutation()
  const [msg, setMsg] = useState('')

  // 「已存在」校验：先选 123 挂载 + 分类，再对当前页结果按目录名比对
  const storagesQ = useAdminStoragesQuery()
  const mounts = (storagesQ.data?.data?.content ?? []).filter((s) => s.driver === '123 Open')
  const [dstMount, setDstMount] = useState('')
  const [category, setCategory] = useState('')
  const [checking, setChecking] = useState(false)
  const [checkErr, setCheckErr] = useState('')
  const [existsMap, setExistsMap] = useState<Record<string, boolean>>({})
  const [checkExists] = useCheckPan123ExistsMutation()

  const subs = subsQ.data?.data ?? []
  const data = listQ.data?.data
  const content = data?.content ?? []
  const total = data?.total ?? 0
  const maxPage = Math.max(1, Math.ceil(total / pageSize))

  async function checkAll() {
    setCheckErr('')
    setExistsMap({})
    if (!dstMount) {
      setCheckErr('请先选择 123 挂载')
      return
    }
    if (!content.length) return
    const dstDir = category ? `${dstMount}/${category}` : dstMount
    const names = content.map((it) => sanitizeDirName(it.title || ''))
    setChecking(true)
    try {
      const res = await checkExists({ dstMount, dstDir, names }).unwrap()
      const list = res.data?.results ?? []
      const map: Record<string, boolean> = {}
      content.forEach((it, i) => {
        map[String(it.id)] = !!list[i]?.exists
      })
      setExistsMap(map)
    } catch (e) {
      setCheckErr(extractError(e))
    } finally {
      setChecking(false)
    }
  }

  async function setResStatus(item: PansouResource, next: PansouResourceStatus) {
    try {
      await updateRes({ id: item.id, status: next }).unwrap()
    } catch (e) {
      setMsg(extractError(e))
    }
  }

  async function doDelete(item: PansouResource) {
    const ok = await confirm({ title: '删除资源', message: `确定删除「${item.title}」？`, okText: '删除', danger: true })
    if (!ok) return
    try {
      await deleteRes(item.id).unwrap()
    } catch (e) {
      setMsg(extractError(e))
    }
  }

  async function copyItem(item: PansouResource) {
    const ok = await copyText(resourceText(item))
    if (!ok) setMsg(`请手动复制：${resourceText(item)}`)
  }

  function applySearch() {
    setKw(q.trim())
    setPage(1)
  }

  return (
    <div className="pansou-section">
      <div className="pansou-filters">
        <select
          className="modal-input pansou-select"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value)
            setPage(1)
          }}
        >
          <option value="all">全部状态</option>
          <option value="new">未读</option>
          <option value="seen">已读</option>
          <option value="ignored">已忽略</option>
        </select>
        <select
          className="modal-input pansou-select"
          value={subscription}
          onChange={(e) => {
            setSubscription(e.target.value)
            setPage(1)
          }}
        >
          <option value="">全部订阅</option>
          {subs.map((s) => (
            <option key={s.id} value={s.id}>
              {s.title}
            </option>
          ))}
        </select>
        <input
          className="modal-input"
          placeholder="按标题/链接筛选"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') applySearch()
          }}
        />
        <button className="btn" onClick={applySearch}>
          筛选
        </button>
      </div>
      {msg && <div className="pansou-msg">{msg}</div>}
      {listQ.isLoading && <div className="pansou-msg">加载中…</div>}
      {!listQ.isLoading && content.length === 0 && (
        <div className="pansou-empty">暂无资源。可在「我的订阅」里运行订阅，或直接搜索资源。</div>
      )}
      {content.length > 0 && (
        <div className="pansou-check-bar">
          <select
            className="modal-input pansou-select"
            value={dstMount}
            onChange={(e) => {
              setDstMount(e.target.value)
              setExistsMap({})
            }}
          >
            <option value="">选择 123 挂载…</option>
            {mounts.map((m) => (
              <option key={m.mount_path} value={m.mount_path}>
                {m.mount_path}
              </option>
            ))}
          </select>
          <div className="pansou-cat-radios">
            {['movie', 'tv', 'documents'].map((c) => (
              <label key={c} title={`校验 ${c} 目录`}>
                <input
                  type="radio"
                  name="pansou-check-category-res"
                  checked={category === c}
                  onChange={() => {
                    setCategory((cur) => (cur === c ? '' : c))
                    setExistsMap({})
                  }}
                />
                {c}
              </label>
            ))}
          </div>
          <button className="btn" disabled={checking || !dstMount} onClick={() => void checkAll()}>
            {checking ? '校验中…' : '一键校验全部'}
          </button>
        </div>
      )}
      {checkErr && <div className="pansou-msg">{checkErr}</div>}
      <div className="pansou-list">
        {content.map((item) => (
          <div className="pansou-card" key={item.id}>
            <div className="pansou-card-main">
              <div className="pansou-card-title">
                {item.title || '(无标题)'}
                <span className={`badge badge-${item.status}`}>{STATUS_LABELS[item.status] || item.status}</span>
                {existsMap[item.id] !== undefined && (
                  <span className={`badge${existsMap[item.id] ? ' badge-on' : ' badge-off'}`}>
                    {existsMap[item.id] ? '已存在' : '未存在'}
                  </span>
                )}
              </div>
              <div className="pansou-card-meta">
                <span className="badge">{cloudTypes[item.cloud] || item.cloud}</span>
                {item.subscriptionTitle && <span className="pansou-meta-item">订阅：{item.subscriptionTitle}</span>}
                {item.source && <span className="pansou-meta-item">{item.source}</span>}
                {item.published && <span className="pansou-meta-item">{item.published}</span>}
                {item.password && <span className="pansou-meta-item">提取码：{item.password}</span>}
                <span className="pansou-meta-item">发现：{fmtEpoch(item.firstSeen)}</span>
              </div>
              <div className="pansou-card-url" title={item.url}>
                {item.url}
              </div>
            </div>
            <div className="pansou-card-actions">
              <button className="btn" onClick={() => void copyItem(item)}>
                复制链接
              </button>
              <button className="btn" onClick={() => window.open(item.url, '_blank', 'noopener')}>
                打开网盘
              </button>
              {item.cloud === '123' && (
                <button className="btn" onClick={() => onTransfer123(item)}>
                  转存到123
                </button>
              )}
              {item.status !== 'seen' && (
                <button className="btn" onClick={() => void setResStatus(item, 'seen')}>
                  标记已读
                </button>
              )}
              {item.status !== 'ignored' && (
                <button className="btn" onClick={() => void setResStatus(item, 'ignored')}>
                  忽略
                </button>
              )}
              {item.status !== 'new' && (
                <button className="btn" onClick={() => void setResStatus(item, 'new')}>
                  恢复未读
                </button>
              )}
              <button className="btn btn-danger" onClick={() => void doDelete(item)}>
                删除
              </button>
            </div>
          </div>
        ))}
      </div>
      {total > 0 && (
        <div className="pansou-pager">
          <button className="btn" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
            上一页
          </button>
          <span className="pansou-pager-info">
            {page} / {maxPage}（共 {total} 条）
          </span>
          <button className="btn" disabled={page >= maxPage} onClick={() => setPage((p) => p + 1)}>
            下一页
          </button>
        </div>
      )}
    </div>
  )
}

interface Transfer123DialogProps {
  item: TransferTarget
  onClose: () => void
}

/**
 * 转存到 123：解析分享 → 选文件 → 选目标 123 挂载目录 → 秒传转存。
 * 走分享列表的 Etag(MD5) 复用既有秒传链路（跨账号 123 秒传），无需账号密码。
 */
function Transfer123Dialog({ item, onClose }: Transfer123DialogProps) {
  const [parseShare] = useParsePan123ShareMutation()
  const [transfer, transferState] = useTransferPan123ShareMutation()
  const storagesQ = useAdminStoragesQuery()
  const mounts = (storagesQ.data?.data?.content ?? []).filter((s) => s.driver === '123 Open')

  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [share, setShare] = useState<Pan123ShareData | null>(null)
  const [trail, setTrail] = useState<{ id: number; name: string }[]>([])
  const [selected, setSelected] = useState<Record<number, Pan123ShareFile>>({})
  const [dstMount, setDstMount] = useState('')
  const [subDir, setSubDir] = useState('')
  const [category, setCategory] = useState('')
  const [chosenDirName, setChosenDirName] = useState('')
  const dirTouched = useRef(false)
  // 根目录「全选」：递归选中该目录下所有文件
  const [rootAllFiles, setRootAllFiles] = useState<Pan123ShareFile[]>([])
  const [rootAllSelected, setRootAllSelected] = useState(false)
  const [rootAllLoading, setRootAllLoading] = useState(false)
  const rootAllInitRef = useRef(false)
  const [results, setResults] = useState<Pan123TransferItemResult[] | null>(null)

  const currentParent = trail.length ? trail[trail.length - 1].id : 0

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setErr('')
    parseShare({ url: item.url, password: item.password || undefined, parentFileId: currentParent })
      .unwrap()
      .then((res) => {
        if (!cancelled) setShare(res.data ?? null)
      })
      .catch((e) => {
        if (!cancelled) setErr(extractError(e))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentParent])

  useEffect(() => {
    if (!dstMount && mounts.length) setDstMount(mounts[0].mount_path)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mounts.length])

  // 默认勾选第一个目录（用于命名新建目录）；用户手动操作后不再自动覆盖
  useEffect(() => {
    if (dirTouched.current) return
    const firstDir = (share?.files ?? []).find((f) => f.isDir)
    if (firstDir) setChosenDirName(firstDir.name)
  }, [share])

  // 进入分享后默认勾选「全选」（仅根目录且存在子目录时执行一次）
  useEffect(() => {
    if (rootAllInitRef.current) return
    if (!share) return
    if (trail.length !== 0) return
    if (!(share.files ?? []).some((f) => f.isDir)) return
    rootAllInitRef.current = true
    void toggleRootSelectAll()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [share])

  const files = share?.files ?? []
  const selectedFiles = Object.values(selected)
  // 仅文件可秒传（目录无 MD5）；MD5 为空的文件也无法秒传
  const selectableFiles = files.filter((f) => !f.isDir && f.md5)
  const allSelected = selectableFiles.length > 0 && selectableFiles.every((f) => selected[f.fileId])
  // 新建目录的「默认名」（分享名优先，缺失回退资源标题）
  const defaultDirName = sanitizeDirName(share?.shareName || item.title || '')
  // 实际新建的目录名：勾选了某个目录则用该目录名，否则用默认名
  const effectiveDirName = sanitizeDirName(chosenDirName) || defaultDirName

  function enterDir(f: Pan123ShareFile) {
    setTrail((t) => [...t, { id: f.fileId, name: f.name }])
  }

  function gotoCrumb(idx: number) {
    setTrail((t) => t.slice(0, idx))
  }

  function toggleFile(f: Pan123ShareFile) {
    setSelected((s) => {
      const next = { ...s }
      if (next[f.fileId]) delete next[f.fileId]
      else next[f.fileId] = f
      return next
    })
  }

  function toggleSelectAll() {
    setSelected((s) => {
      const next = { ...s }
      if (allSelected) {
        selectableFiles.forEach((f) => delete next[f.fileId])
      } else {
        selectableFiles.forEach((f) => {
          next[f.fileId] = f
        })
      }
      return next
    })
  }

  // 根目录「全选」：递归拉取该目录下所有文件并全部勾选；再次点击取消
  async function toggleRootSelectAll() {
    if (rootAllSelected) {
      setSelected((s) => {
        const next = { ...s }
        rootAllFiles.forEach((f) => delete next[f.fileId])
        return next
      })
      setRootAllSelected(false)
      return
    }
    setErr('')
    setRootAllLoading(true)
    try {
      const res = await parseShare({ url: item.url, password: item.password || undefined, recursive: true }).unwrap()
      const all = (res.data?.files ?? []).filter((f) => !f.isDir && f.md5)
      setRootAllFiles(all)
      setSelected((s) => {
        const next = { ...s }
        all.forEach((f) => {
          next[f.fileId] = f
        })
        return next
      })
      setRootAllSelected(all.length > 0)
    } catch (e) {
      setErr(extractError(e))
    } finally {
      setRootAllLoading(false)
    }
  }

  async function doTransfer() {
    setErr('')
    setResults(null)
    if (!selectedFiles.length) {
      setErr('请先勾选要转存的文件')
      return
    }
    if (!dstMount) {
      setErr('请选择转存目标（123 挂载）')
      return
    }
    if (!category) {
      setErr('请选择目标分类（movie / tv / documents）')
      return
    }
    const sub = subDir.trim().replace(/^\/+|\/+$/g, '')
    let dstDir = dstMount.replace(/\/+$/, '')
    if (sub) dstDir += `/${sub}`
    if (category) dstDir += `/${category}`
    // 始终在目标下新建目录：勾选目录则用该目录名，否则用默认名
    const useDir = !!effectiveDirName
    if (useDir) dstDir += `/${effectiveDirName}`
    try {
      const res = await transfer({
        dstMount,
        dstDir,
        items: selectedFiles.map((f) => ({ name: f.name, size: f.size, md5: f.md5 })),
        createMissing: useDir,
      }).unwrap()
      setResults(res.data?.results ?? [])
    } catch (e) {
      setErr(extractError(e))
    }
  }

  return (
    <div className="modal-overlay" onMouseDown={onClose}>
      <div className="modal modal-wide" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-title">转存到 123 云盘</div>
        <div className="pansou-hint" title={item.url}>
          来源：{item.title || item.url}
          {item.password ? `（提取码 ${item.password}）` : ''}
        </div>

        {loading && <div className="pansou-msg">正在解析分享…</div>}
        {err && <div className="pansou-msg">{err}</div>}

        {!loading && share && (
          <>
            <div className="pansou-list-head">
              <span>
                {share.shareName ? `${share.shareName} · ` : ''}共 {files.length} 项
              </span>
              {selectableFiles.length > 0 && (
                <button type="button" className="chip" onClick={toggleSelectAll}>
                  {allSelected ? '取消全选' : `全选（${selectableFiles.length}）`}
                </button>
              )}
            </div>
            <div className="pansou-chips">
              <button
                type="button"
                className={`chip${trail.length === 0 ? ' chip-active' : ''}`}
                onClick={() => gotoCrumb(0)}
              >
                {share.shareName || '根目录'}
              </button>
              {trail.length === 0 && files.some((f) => f.isDir) && (
                <label className="pansou-root-all" title="选中该目录下所有文件">
                  <input
                    type="checkbox"
                    checked={rootAllSelected}
                    disabled={rootAllLoading}
                    onChange={toggleRootSelectAll}
                  />
                  {rootAllLoading ? '加载中…' : '全选'}
                </label>
              )}
              {trail.map((t, i) => (
                <button
                  key={t.id}
                  type="button"
                  className={`chip${i === trail.length - 1 ? ' chip-active' : ''}`}
                  onClick={() => gotoCrumb(i + 1)}
                >
                  {t.name}
                </button>
              ))}
            </div>
            {files.length === 0 && <div className="pansou-empty">该目录为空。</div>}
            <div className="pansou-list pansou-list-scroll">
              {files.map((f) => (
                <div className="pansou-card" key={f.fileId}>
                  <div className="pansou-card-main">
                    {f.isDir ? (
                      <label className="pansou-card-title" style={{ cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={chosenDirName === f.name}
                          onChange={() => {
                            dirTouched.current = true
                            setChosenDirName((cur) => (cur === f.name ? '' : f.name))
                          }}
                        />{' '}
                        📁 {f.name}
                        {chosenDirName === f.name && <span className="pansou-meta-item">以该名新建目录</span>}
                      </label>
                    ) : (
                      <label className="pansou-card-title" style={{ cursor: 'pointer' }}>
                        <input type="checkbox" checked={!!selected[f.fileId]} onChange={() => toggleFile(f)} /> 📄{' '}
                        {f.name}
                      </label>
                    )}
                    <div className="pansou-card-meta">
                      <span className="pansou-meta-item">{f.isDir ? '目录' : fmtSize(f.size)}</span>
                      {!f.isDir && f.md5 && <span className="pansou-meta-item">MD5：{f.md5.slice(0, 8)}…</span>}
                    </div>
                  </div>
                  {f.isDir && (
                    <div className="pansou-card-actions">
                      <button className="btn" onClick={() => enterDir(f)}>
                        进入
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>

            <label className="modal-label">目标位置（123 挂载）</label>
            {mounts.length === 0 ? (
              <div className="pansou-notice">未找到「123 开放平台」挂载，请先在「挂载管理」里添加 123 Open 存储。</div>
            ) : (
              <div className="pansou-form-row">
                <div>
                  <select className="modal-input pansou-select" value={dstMount} onChange={(e) => setDstMount(e.target.value)}>
                    {mounts.map((m) => (
                      <option key={m.mount_path} value={m.mount_path}>
                        {m.mount_path}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <input
                    className="modal-input"
                    placeholder="子目录（可留空，须已存在）如：电影/2024"
                    value={subDir}
                    onChange={(e) => setSubDir(e.target.value)}
                  />
                </div>
                <div className="pansou-cat-radios">
                  {['movie', 'tv', 'documents'].map((c) => (
                    <label key={c} title={`放入 ${c} 目录`}>
                      <input
                        type="radio"
                        name="pansou-category"
                        checked={category === c}
                        onChange={() => setCategory(c)}
                      />
                      {c}
                    </label>
                  ))}
                </div>
              </div>
            )}
            <div className="pansou-hint">
              将在目标下新建目录
              <span className="pansou-dirname">「{effectiveDirName || '（未命名）'}」</span>
              ，文件放入其中；勾选上方某个目录名可改用该名。
            </div>
            <div className="pansou-hint">
              转存通过分享文件的 MD5 秒传实现；若目标目录已同名或 123 侧无该 MD5 副本会失败并显示原因。
              已勾选 {selectedFiles.length} 个文件。
            </div>

            {results && (
              <div className="pansou-list">
                <div className="pansou-list-head">转存结果</div>
                <div className="pansou-list-scroll">
                  {results.map((r, i) => (
                    <div className="pansou-result-row" key={`${r.name}-${i}`} title={r.name}>
                      <span className={`badge${r.ok ? ' badge-on' : ' badge-off'}`}>{r.ok ? '成功' : '失败'}</span>
                      <span className="pansou-result-name">{r.name}</span>
                      <span className={`pansou-result-msg${r.ok ? '' : ' err'}`}>{r.message}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </>
        )}

        <div className="modal-actions">
          <button className="btn" onClick={onClose}>
            关闭
          </button>
          <button
            className="btn btn-primary"
            disabled={transferState.isLoading || loading || !mounts.length || !selectedFiles.length}
            onClick={() => void doTransfer()}
          >
            {transferState.isLoading ? '转存中…' : `转存到123（${selectedFiles.length}）`}
          </button>
        </div>
      </div>
    </div>
  )
}

interface SettingsDialogProps {
  initial?: PansouSettings
  onClose: () => void
}

function SettingsDialog({ initial, onClose }: SettingsDialogProps) {
  const [url, setUrl] = useState(initial?.url ?? '')
  const [username, setUsername] = useState(initial?.username ?? '')
  const [password, setPassword] = useState('')
  const [token, setToken] = useState('')
  const [enabled, setEnabled] = useState(initial?.enabled ?? false)
  const [msg, setMsg] = useState('')
  const [ok, setOk] = useState(false)

  const [save, saveState] = useSavePansouSettingsMutation()
  const [connect, connectState] = useConnectPansouMutation()

  async function doSave(clearCredentials = false) {
    setMsg('')
    setOk(false)
    try {
      await save({ url, username, password, token, enabled, clearCredentials }).unwrap()
      setPassword('')
      setToken('')
      setMsg(clearCredentials ? '已清空保存的凭据' : '已保存')
      setOk(true)
      if (clearCredentials) window.location.reload()
    } catch (e) {
      setMsg(extractError(e))
    }
  }

  async function doConnect() {
    setMsg('')
    setOk(false)
    try {
      const res = await connect().unwrap()
      const d = res.data as { plugin_count?: number; channels_count?: number; auth_enabled?: boolean } | undefined
      setMsg(`连接成功${d ? `（插件 ${d.plugin_count ?? 0} / 频道 ${d.channels_count ?? 0}${d.auth_enabled ? ' / 需认证' : ''}）` : ''}`)
      setOk(true)
    } catch (e) {
      setMsg(extractError(e))
    }
  }

  const hasSavedCred = !!initial?.token || !!initial?.password

  return (
    <div className="modal-overlay" onMouseDown={onClose}>
      <div className="modal modal-wide" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-title">盘搜设置</div>
        <label className="modal-label">PanSou 服务地址</label>
        <input
          className="modal-input"
          placeholder="如：http://your-host:8888"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <div className="pansou-hint">填写 PanSou 服务根地址即可，无需带 /api 后缀。</div>
        <div className="pansou-form-row">
          <div>
            <label className="modal-label">账号（可选）</label>
            <input className="modal-input" value={username} onChange={(e) => setUsername(e.target.value)} />
          </div>
          <div>
            <label className="modal-label">密码（可选）</label>
            <input
              className="modal-input"
              type="password"
              placeholder={initial?.password ? '已保存，留空则不修改' : ''}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </div>
        </div>
        <label className="modal-label">Token（可选，认证服务用）</label>
        <input
          className="modal-input"
          placeholder={initial?.token ? '已保存，留空则不修改' : ''}
          value={token}
          onChange={(e) => setToken(e.target.value)}
        />
        <div className="pansou-hint">账号/密码或 Token 二选一；两者都填时优先用账号密码登录。</div>
        <label className="modal-label">定时搜索</label>
        <select
          className="modal-input pansou-select"
          value={enabled ? '1' : '0'}
          onChange={(e) => setEnabled(e.target.value === '1')}
        >
          <option value="1">启用定时搜索</option>
          <option value="0">关闭定时搜索</option>
        </select>
        {msg && <div className={`pansou-msg${ok ? ' pansou-msg-ok' : ''}`}>{msg}</div>}
        <div className="modal-actions">
          {hasSavedCred && (
            <button className="btn btn-danger" disabled={saveState.isLoading} onClick={() => void doSave(true)}>
              清空凭据
            </button>
          )}
          <button className="btn" disabled={connectState.isLoading} onClick={() => void doConnect()}>
            {connectState.isLoading ? '检测中…' : '检查已保存的连接'}
          </button>
          <button className="btn" onClick={onClose}>
            关闭
          </button>
          <button className="btn btn-primary" disabled={saveState.isLoading} onClick={() => void doSave(false)}>
            {saveState.isLoading ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  )
}
