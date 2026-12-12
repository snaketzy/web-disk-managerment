import { useEffect, useState } from 'react'

const endpoint = '/api/emby-categories'
type Folders = { categories: string[]; folders: string[]; strmFiles?: string[] }
type Match = { target: string; count: number; snapshot: string }
type Inspection = { total: number; matches: Match[] }
type Result = { copied: number; removed: number; skipped: number; pending: number; errors: string[] }

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init)
  if (!response.headers.get('content-type')?.includes('application/json')) {
    if (response.ok || response.status === 404) {
      throw new Error('Emby 分类接口未加载，请重启本地后端后刷新。')
    }
    throw new Error(`Emby 分类接口响应异常（HTTP ${response.status}）。`)
  }
  const json = await response.json()
  if (!response.ok || json.code !== 200) throw new Error(json.message || `请求失败（HTTP ${response.status}）`)
  return json.data as T
}

function useRead<T>(url: string, revision: number) {
  const key = `${revision}:${url}`
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>()
  useEffect(() => {
    if (!url) return
    const controller = new AbortController()
    request<T>(url, { signal: controller.signal }).then(
      (data) => { if (!controller.signal.aborted) setState({ key, data }) },
      (error) => { if (!controller.signal.aborted) setState({ key, error: error.message }) },
    )
    return () => controller.abort()
  }, [url, key])
  return state?.key === key ? state : undefined
}

const toggle = (items: string[], value: string) => items.includes(value)
  ? items.filter((item) => item !== value) : [...items, value]
const sorted = (items: string[]) => [...items].sort((a, b) => a.localeCompare(b, 'zh-CN'))

export default function EmbyCategories() {
  const [path, setPath] = useState('')
  const [active, setActive] = useState('')
  const [batch, setBatch] = useState<string[]>([])
  const [targets, setTargets] = useState<string[]>([])
  const [removals, setRemovals] = useState<Match[]>([])
  const [confirmRemoval, setConfirmRemoval] = useState<Match>()
  const [revision, setRevision] = useState(0)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [errors, setErrors] = useState<string[]>([])
  const isBatch = batch.length > 0
  const folders = useRead<Folders>(`${endpoint}/folders?path=${encodeURIComponent(path)}`, revision)
  const leftFolders = sorted(folders?.data?.folders ?? [])
  const leftFiles = sorted(folders?.data?.strmFiles ?? [])
  const inspection = useRead<Inspection>(
    active && !isBatch ? `${endpoint}/matches?source=${encodeURIComponent(active)}` : '', revision,
  )
  const sources = isBatch ? batch : active ? [active] : []
  const hasChanges = targets.length > 0 || removals.length > 0
  const clearTargets = () => { setTargets([]); setRemovals([]) }
  const refresh = () => { clearTargets(); setRevision((value) => value + 1) }

  function selectBatch(source: string) {
    const next = toggle(batch, source)
    if (!isBatch || !next.length) clearTargets()
    setBatch(next)
  }

  function toggleTarget(target: string, match?: Match) {
    if (match && !removals.some((item) => item.target === target)) {
      setConfirmRemoval(match)
    } else if (match) {
      setRemovals(removals.filter((item) => item.target !== target))
    } else {
      setTargets(toggle(targets, target))
    }
  }

  async function apply() {
    setBusy(true)
    setMessage('')
    setErrors([])
    try {
      const result = await request<Result>(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sources, targets, removals }),
      })
      setMessage(`复制 ${result.copied} 个，删除 ${result.removed} 个，跳过 ${result.skipped} 个`
        + (result.pending ? `；另有 ${result.pending} 个已提交 OpenList，请查看任务栏` : ''))
      setErrors(result.errors)
    } catch (error) {
      setErrors([error instanceof Error ? error.message : String(error)])
    } finally {
      refresh()
      setBusy(false)
    }
  }

  return (
    <section className="strm-view">
      <header className="strm-header">
        <h2 className="strm-title">Emby 分类管理</h2>
        <div className="strm-hint">点击左侧作品查看分类；勾选作品进入批量复制。更改在点击「确定」后生效。</div>
        <div className="strm-crumbs">
          <button className="strm-mini-btn" disabled={busy || !sources.length || !hasChanges} onClick={apply}>
            {busy ? '处理中…' : '确定'}
          </button>
          <button className="strm-mini-btn" disabled={busy} onClick={refresh}>刷新</button>
          {isBatch && <button className="strm-mini-btn" disabled={busy} onClick={() => {
            setBatch([]); clearTargets()
          }}>退出批量</button>}
          <span>{isBatch ? `已勾选 ${batch.length} 个作品` : active || '未选择作品'}</span>
        </div>
      </header>
      <div className="strm-cols">
        <section className="strm-col">
          <h3 className="strm-col-head">作品目录</h3>
          <div className="strm-crumbs">
            <button className="strm-mini-btn" disabled={busy || !path} onClick={() => setPath(path.split('/').slice(0, -1).join('/'))}>返回上级</button>
            <span>Emby-strm{path && ` / ${path}`}</span>
          </div>
          <div className="strm-browse">
            {folders?.error ?? (!folders ? '载入中…' : !leftFolders.length && !leftFiles.length ? '没有子文件夹或 STRM 文件' : null)}
            {leftFolders.map((name) => {
              const source = path ? `${path}/${name}` : name
              return <div className={`strm-row${source === active || batch.includes(source) ? ' strm-row-on' : ''}`} key={source}>
                <input type="checkbox" aria-label={`批量选择 ${name}`} checked={batch.includes(source)}
                  disabled={!path || busy} onChange={() => selectBatch(source)} />
                <button className="strm-mini-btn strm-row-name" disabled={busy || (!!path && isBatch)} onClick={() => {
                  if (!path) setPath(source)
                  else if (source !== active) { clearTargets(); setActive(source) }
                }}>{name}</button>
                {path && <button className="strm-mini-btn" disabled={busy} onClick={() => setPath(source)}>进入</button>}
              </div>
            })}
            {leftFiles.map((name) => (
              <div className="strm-row" key={`file:${name}`}>
                <span className="strm-row-name" title={name}>{name}</span>
                <span className="strm-row-meta">STRM 文件</span>
              </div>
            ))}
          </div>
        </section>
        <section className="strm-col">
          <h3 className="strm-col-head">分类目标</h3>
          <div className="strm-crumbs">
            {isBatch ? '批量模式只复制，不删除' : !active ? '请先点击左侧作品' :
              inspection?.error ?? (inspection?.data ? `作品含 ${inspection.data.total} 个 .strm` : '正在查找已有分类…')}
          </div>
          <div className="strm-browse">
            {sorted(folders?.data?.categories ?? []).map((target) => {
              const inspected = inspection?.data
              const match = inspected?.matches.find((item) => item.target === target)
              const removed = removals.some((item) => item.target === target)
              const chosen = targets.includes(target)
              const unavailable = sources.every((source) => source.split('/')[0] === target)
              return <div className="strm-row" key={target}>
                <label className="strm-row-name">
                  <input type="checkbox" checked={!unavailable && (chosen || (!!match && !removed))}
                    disabled={busy || unavailable || (!isBatch && !inspected?.total)}
                    onChange={() => toggleTarget(target, match)} /> {target}
                </label>
                <span className="strm-row-meta">{unavailable && sources.length ? '来源分类' :
                  removed ? '待删除' : chosen ? '待复制' : match ? `已有 ${match.count}/${inspected?.total}` : ''}</span>
                {match && inspected && match.count < inspected.total && !removed &&
                  <button className="strm-mini-btn" disabled={busy} onClick={() => setTargets(toggle(targets, target))}>
                    {chosen ? '取消补齐' : '补齐'}
                  </button>}
              </div>
            })}
          </div>
        </section>
      </div>
      {(message || errors.length > 0) && <div className="strm-job" role="status">
        {message}
        {errors.length > 0 && <ul className="strm-errors">{errors.map((error, i) => <li key={i}>{error}</li>)}</ul>}
      </div>}
      {confirmRemoval && <dialog className="modal" aria-labelledby="emby-category-removal-title"
        ref={(node) => { if (node && !node.open) node.showModal() }}
        onCancel={(event) => { event.preventDefault(); setConfirmRemoval(undefined) }}>
        <div className="modal-title" id="emby-category-removal-title">确认取消分类</div>
        <div className="modal-message">点击工具栏「确定」后，将删除「{confirmRemoval.target}」中的 {confirmRemoval.count} 个对应 .strm 文件。原文件保留。</div>
        <div className="modal-actions">
          <button className="btn" autoFocus onClick={() => setConfirmRemoval(undefined)}>取消</button>
          <button className="btn btn-primary" onClick={() => {
            setTargets((items) => items.filter((item) => item !== confirmRemoval.target))
            setRemovals((items) => [...items, confirmRemoval])
            setConfirmRemoval(undefined)
          }}>确认取消分类</button>
        </div>
      </dialog>}
    </section>
  )
}
