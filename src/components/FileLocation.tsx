import { useEffect, useState } from 'react'

interface IndexStatus {
  updatedAt: string | null
  busy: boolean
  error: string
  progress: { phase: 'queued' | 'scanning'; scanned: number; discovered: number } | null
}

interface SearchPage extends IndexStatus {
  rows: { path: string; size: number | null; modified: string; isDir: number }[]
  total: number
  hasMore: boolean
}

type IndexMode = 'leaf' | 'all'

async function request<T>(path = '', init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/file-location${path}`, init)
  const body = await response.json()
  if (!response.ok || body.code !== 200) throw new Error(body.message || `请求失败（HTTP ${response.status}）`)
  return body.data
}

function formatSize(size: number | null) {
  if (size == null) return '—'
  let unit = 0
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB']
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit++
  }
  return `${unit ? size.toFixed(1) : size} ${units[unit]}`
}

function formatTime(value: string) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', { hour12: false })
}

export default function FileLocation() {
  const [mounts, setMounts] = useState<{ path: string }[]>()
  const [mount, setMount] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    request<{ path: string }[]>('/mounts', { signal: controller.signal })
      .then((data) => {
        setMounts(data)
        setMount(data[0]?.path ?? '')
      })
      .catch((e) => { if (!controller.signal.aborted) setError(e.message) })
    return () => controller.abort()
  }, [])

  return (
    <LocationPanel
      key={mount}
      mount={mount}
      mounts={mounts}
      onSelect={setMount}
      mountError={error}
    />
  )
}

function LocationPanel({ mount, mounts, onSelect, mountError }: {
  mount: string
  mounts?: { path: string }[]
  onSelect: (mount: string) => void
  mountError: string
}) {
  const [query, setQuery] = useState('')
  const [mode, setMode] = useState<IndexMode>('leaf')
  const [page, setPage] = useState(1)
  const [result, setResult] = useState<SearchPage>()
  const [revision, setRevision] = useState(0)
  const [submitting, setSubmitting] = useState(false)
  const [readError, setReadError] = useState('')
  const [writeError, setWriteError] = useState('')
  const [pendingQuery, setPendingQuery] = useState(true)

  useEffect(() => {
    if (!mount) return
    const controller = new AbortController()
    const params = new URLSearchParams({ mount, q: query, page: String(page), mode })
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      let busy = false
      try {
        const data = await request<SearchPage>(`?${params}`, { signal: controller.signal })
        if (controller.signal.aborted) return
        busy = data.busy
        setResult(data)
        setReadError('')
      } catch (e) {
        if (!controller.signal.aborted) setReadError((e as Error).message)
      } finally {
        if (!controller.signal.aborted) {
          setPendingQuery(false)
          timer = setTimeout(() => void load(), busy ? 2000 : 6000)
        }
      }
    }
    timer = setTimeout(() => void load(), 200)
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [mount, query, page, revision, mode])

  async function refresh(action: 'initialize' | 'update') {
    setSubmitting(true)
    setWriteError('')
    try {
      const status = await request<IndexStatus>('', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mount, action }),
      })
      setResult((previous) => previous && { ...previous, ...status })
      setRevision((current) => current + 1)
    } catch (e) {
      setWriteError((e as Error).message)
    } finally {
      setSubmitting(false)
    }
  }

  const blocked = !result || result.busy || submitting
  const message = mountError || readError || writeError || result?.error
  const progress = result?.progress
  return (
    <section className="panel panel-active file-location" aria-label="文件定位">
      <div className="panel-toolbar">
        <select className="storage-select" aria-label="选择 123 网盘" value={mount} onChange={(event) => onSelect(event.target.value)}>
          {!mount && <option value="">{mounts ? '没有可用的 123 网盘' : '选择 123 网盘'}</option>}
          {mounts?.map(({ path }) => <option key={path} value={path}>{path.slice(1)}</option>)}
        </select>
        <button className="ico" disabled={blocked} onClick={() => void refresh(result?.updatedAt ? 'update' : 'initialize')}>更新索引</button>
        <select
          className="storage-select"
          aria-label="索引显示范围"
          disabled={!mount}
          value={mode}
          onChange={(event) => { setPendingQuery(true); setPage(1); setMode(event.target.value as IndexMode) }}
        >
          <option value="leaf">末级目录</option>
          <option value="all">全部文件和目录</option>
        </select>
        <input
          className="file-location-query"
          type="search"
          aria-label={mode === 'leaf' ? '查询末级目录名称' : '查询文件或目录名称'}
          placeholder={mode === 'leaf' ? '输入目录名称' : '输入文件或文件夹名称'}
          value={query}
          maxLength={255}
          disabled={!mount}
          onChange={(event) => { setPendingQuery(true); setPage(1); setQuery(event.target.value) }}
        />
      </div>
      <div className="pathbar" role="status">
        {mount && <span>{mount}</span>}
        {result?.updatedAt && <span>· 最近索引：{formatTime(result.updatedAt)}</span>}
        {!pendingQuery && !readError && result?.updatedAt && (
          <span>· {result.total.toLocaleString('zh-CN')} {mode === 'leaf' ? '个末级目录' : '个条目'}</span>
        )}
        {(result?.busy || submitting) && (
          <span>· {progress?.phase === 'scanning'
            ? `已扫描 ${progress.scanned.toLocaleString('zh-CN')} 个目录，已发现 ${progress.discovered.toLocaleString('zh-CN')} 个`
            : progress?.phase === 'queued' ? '索引任务排队中…' : '正在更新索引…'}</span>
        )}
        {message && <span className="file-location-error">{message}</span>}
      </div>
      <div className="filelist">
        <div className="row row-header">
          <span>{mode === 'leaf' ? '目录位置' : '文件位置'}</span><span className="col-size">{mode === 'leaf' ? '目录容量' : '容量'}</span><span>修改时间</span>
        </div>
        <div className="rows">
          {readError && !pendingQuery ? (
            <div className="list-hint">索引读取失败，正在等待重试</div>
          ) : pendingQuery || !result ? (
            <div className="list-hint">{mount ? '正在读取索引…' : '请选择可用的 123 网盘挂载'}</div>
          ) : !result.updatedAt ? (
            <div className="list-hint">{result.busy ? '正在读取 123 云盘目录…' : '暂无索引，点击「更新索引」建立'}</div>
          ) : !result.rows.length ? (
            <div className="list-hint">{mode === 'leaf' ? '没有匹配的末级目录' : '没有匹配的文件或文件夹'}</div>
          ) : (
            result.rows.map((row) => (
              <div className="row" key={row.path}>
                <span className="col-name" title={row.path}>
                  <span className="file-icon" data-kind={row.isDir ? 'dir' : 'file'} />
                  <span className="file-name">{row.path}</span>
                </span>
                <span className="col-size" title={row.isDir && row.size == null ? '目录内有文件的大小未知' : undefined}>
                  {formatSize(row.size)}
                </span>
                <span className="col-time">{formatTime(row.modified)}</span>
              </div>
            ))
          )}
        </div>
      </div>
      {!readError && (page > 1 || (!pendingQuery && result?.hasMore)) && (
        <div className="pathbar file-location-pages">
          <button className="ico" disabled={page <= 1 || pendingQuery} onClick={() => { setPendingQuery(true); setPage(page - 1) }}>上一页</button>
          <span>第 {page} 页</span>
          <button className="ico" disabled={!result?.hasMore || pendingQuery} onClick={() => { setPendingQuery(true); setPage(page + 1) }}>下一页</button>
        </div>
      )}
    </section>
  )
}
