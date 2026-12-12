import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { useAppDispatch } from '../app/hooks'
import { api, useCancelTaskMutation, useRetryTaskMutation, useTaskUndoneQuery, useTransferTasksQuery } from '../features/fs/api'
import { CANCELABLE_STATES, TaskState, type TaskInfo, type TaskKind } from '../types'

interface TaskRow extends TaskInfo {
  kind: TaskKind
}

type RemoteTask = NonNullable<ReturnType<typeof useTransferTasksQuery>['data']>['data'][number]
type TransferSample = { bytes: number; at: number; speed?: number }

const remoteKey = (row: RemoteTask) => `${row.source ?? 'hk'}:${row.id}`
const isRetrying = (row: RemoteTask) => row.source === 'dmit' && row.retrying
const isResuming = (row: RemoteTask) => row.source === 'dmit' && row.resuming === true

const STATE_TEXT: Record<number, string> = {
  0: '等待中',
  1: '传输中',
  2: '已完成',
  3: '取消中…',
  4: '已取消',
  5: '出错，将重试',
  6: '失败中…',
  7: '失败',
  8: '等待重试',
  9: '准备重试',
}

const KIND_TEXT: Record<TaskKind, string> = { copy: '复制', move: '移动' }

const clamp = (n: number) => Math.min(100, Math.max(0, Number.isFinite(n) ? n : 0))

const formatBytes = (bytes: number, decimal: boolean) => {
  const base = decimal ? 1000 : 1024
  const unit = Math.min(4, Math.floor(Math.log(Math.max(1, bytes)) / Math.log(base)))
  return `${(bytes / base ** unit).toFixed(unit ? (decimal ? 2 : 1) : 0)} ${['B', 'KB', 'MB', 'GB', 'TB'][unit]}`
}

const pad2 = (n: number) => String(n).padStart(2, '0')

/** 解析 OpenList 时间字符串（可能带纳秒精度），失败返回 NaN */
const parseTime = (s: string | null) => (s ? Date.parse(s.replace(/(\.\d{3})\d+/, '$1')) : NaN)

/** 毫秒 → 已用时文本，如 03:21 / 1:02:03 */
const formatElapsed = (ms: number) => {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`
}

export default function TaskBar() {
  const dispatch = useAppDispatch()
  const [expanded, setExpanded] = useState(false)
  const [showDone, setShowDone] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  // 复制/移动是 OpenList 的异步任务，这里轮询未完成列表拿进度
  const copyRes = useTaskUndoneQuery('copy', { pollingInterval: 2000 })
  const moveRes = useTaskUndoneQuery('move', { pollingInterval: 2000 })
  const remoteRes = useTransferTasksQuery(undefined, { pollingInterval: 2000 })
  const previousSamples = useRef(new Map<string, TransferSample>())
  const [samples, setSamples] = useState<ReadonlyMap<string, TransferSample>>(() => new Map())
  useEffect(() => {
    const nextSamples = new Map<string, TransferSample>()
    if (!remoteRes.isError) {
      for (const row of remoteRes.data?.data ?? []) {
        const at = row.source === 'dmit' ? row.sampledAt : remoteRes.fulfilledTimeStamp
        const bytes = row.processedBytes
        if (at === undefined || row.state !== 'running' || row.statusUnavailable || isRetrying(row) ||
            !row.totalBytes || bytes == null || bytes >= row.totalBytes) continue
        const key = remoteKey(row)
        const previous = previousSamples.current.get(key)
        const elapsed = previous ? at - previous.at : -1
        const speed = previous && elapsed > 0 && elapsed <= 10_000 && bytes >= previous.bytes
          ? (bytes - previous.bytes) * 1000 / elapsed
          : previous && elapsed === 0 && bytes === previous.bytes ? previous.speed : undefined
        nextSamples.set(key, { bytes, at, speed })
      }
    }
    previousSamples.current = nextSamples
    setSamples(nextSamples)
  }, [remoteRes.data, remoteRes.fulfilledTimeStamp, remoteRes.isError])
  const remoteRows = remoteRes.data?.data ?? []
  const summaries = [
    { title: '香港直拉', tasks: remoteRows.filter((row) => row.source !== 'dmit') },
    { title: 'DMIT 续传', tasks: remoteRows.filter(isResuming) },
    { title: 'DMIT 直拉', tasks: remoteRows.filter((row) => row.source === 'dmit' && !isResuming(row)) },
  ].flatMap(({ title, tasks }) => {
    const running = tasks.filter((row) => row.state === 'running')
    const row = running[0] ?? tasks[0]
    return row ? [{ title, row, runningCount: running.length }] : []
  })
  const remoteStatus = (row: RemoteTask) => {
    if (row.statusUnavailable || (remoteRes.isError && row.state === 'running')) return '进度暂不可用'
    if (row.state === 'done') return '已完成'
    if (row.state === 'error') return '失败'
    if (row.state === 'canceled') return '已取消'
    if (isRetrying(row)) return '重试中'
    if (!row.totalBytes) return '准备中'
    return row.processedBytes === row.totalBytes ? '校验或发布中' : isResuming(row) ? '续传中' : '传输中'
  }
  const remotePercent = (row: RemoteTask) => row.state === 'done' ? 100
    : row.totalBytes ? Math.min(99, Math.floor(clamp(100 * (row.processedBytes ?? 0) / row.totalBytes))) : undefined
  const remoteBytes = (row: RemoteTask) => row.totalBytes
    ? `${formatBytes(row.processedBytes ?? 0, row.source === 'dmit')} / ${formatBytes(row.totalBytes, row.source === 'dmit')}` : ''
  const remoteSpeed = (row: RemoteTask) => {
    if (row.state !== 'running' || row.statusUnavailable || remoteRes.isError || isRetrying(row) ||
        !row.totalBytes || row.processedBytes == null || row.processedBytes >= row.totalBytes) return ''
    const speed = samples.get(remoteKey(row))?.speed
    return speed === undefined ? '测速中…' : `${formatBytes(speed, row.source === 'dmit')}/s`
  }
  const [cancelTask] = useCancelTaskMutation()
  const [retryTask] = useRetryTaskMutation()

  const rows = useMemo<TaskRow[]>(
    () => [
      ...(copyRes.data?.data ?? []).map((t) => ({ ...t, kind: 'copy' as TaskKind })),
      ...(moveRes.data?.data ?? []).map((t) => ({ ...t, kind: 'move' as TaskKind })),
    ],
    [copyRes.data, moveRes.data]
  )

  // 任务集合变化（新增/完成）时刷新文件列表；全部完成时再提示一下
  const ids = rows.map((r) => `${r.kind}:${r.id}`).join(',')
  const prevIdsRef = useRef('')
  useEffect(() => {
    const prev = prevIdsRef.current
    prevIdsRef.current = ids
    if (prev === ids) return
    if (prev) dispatch(api.util.invalidateTags(['List']))
    if (prev && !ids) {
      setShowDone(true)
      const timer = setTimeout(() => setShowDone(false), 4000)
      return () => clearTimeout(timer)
    }
  }, [ids, dispatch])

  // 有任务在跑时每秒刷新一次「已用时」
  useEffect(() => {
    if (!rows.length) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [rows.length])

  if (!rows.length && !showDone && !summaries.length) return null

  const avg = rows.length
    ? Math.round(rows.reduce((sum, r) => sum + clamp(r.progress), 0) / rows.length)
    : 100

  // 以最早开始的任务为起点计算整体已用时
  const startMs = rows.reduce<number | null>((min, r) => {
    const t = parseTime(r.start_time)
    if (Number.isNaN(t)) return min
    return min === null || t < min ? t : min
  }, null)
  const elapsed = startMs === null ? 0 : now - startMs

  const cancel = async (row: TaskRow) => {
    const res = await cancelTask({ kind: row.kind, tid: row.id })
    if ('error' in res || res.data?.code !== 200) setError('取消失败')
  }

  const retry = async (row: TaskRow) => {
    const res = await retryTask({ kind: row.kind, tid: row.id })
    if ('error' in res || res.data?.code !== 200) setError('重试失败')
  }

  const cancelAll = async () => {
    if (cancelling) return
    const targets = rows.filter((r) => CANCELABLE_STATES.includes(r.state))
    if (!targets.length) return
    setError(null)
    setCancelling(true)
    // 任务可能有上千项，逐批取消，避免一次性发起大量请求把页面卡死
    const CONCURRENCY = 6
    let cursor = 0
    let failed = false
    const worker = async () => {
      while (cursor < targets.length) {
        const row = targets[cursor++]
        const res = await cancelTask({ kind: row.kind, tid: row.id })
        if ('error' in res || res.data?.code !== 200) failed = true
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => worker())
    )
    setCancelling(false)
    if (failed) setError('部分任务取消失败')
  }

  return (
    <div className="taskbar">
      <div className="taskbar-head">
        <button className="taskbar-toggle" onClick={() => setExpanded((v) => !v)}>
          {expanded ? '▾' : '▴'}
        </button>
        {(rows.length > 0 || !summaries.length) && (
          <span className="taskbar-title">
            {rows.length ? `传输任务 ${rows.length} 项` : '传输已完成'}
          </span>
        )}
        {rows.length > 0 && (
          <span className="taskbar-progress">
            <span className="taskbar-progress-fill" style={{ width: `${avg}%` }} />
          </span>
        )}
        {rows.length > 0 && <span className="taskbar-pct">{avg}%</span>}
        {rows.length > 0 && (
          <span className="taskbar-elapsed">已用时 {formatElapsed(elapsed)}</span>
        )}
        {summaries.map(({ title, row, runningCount }) => (
          <Fragment key={title}>
            <span className="taskbar-title">{title}{runningCount > 1 ? ` ${runningCount} 项` : ''}</span>
            {isResuming(row) && <span className="taskbar-elapsed">{row.name}</span>}
            <span title={row.message}>{remoteStatus(row)}</span>
            {(row.state === 'running' || row.state === 'done') && (
              <progress aria-label={`${title}：${row.name}`} max={100} value={remotePercent(row)} />
            )}
            {remotePercent(row) !== undefined && <span>{remotePercent(row)}%</span>}
            <span className="taskbar-elapsed">{remoteBytes(row)}</span>
            {remoteSpeed(row) && <span className="taskbar-elapsed" aria-label="传输速率">{remoteSpeed(row)}</span>}
          </Fragment>
        ))}
        {error && (
          <span className="taskbar-error" onClick={() => setError(null)}>
            {error} ✕
          </span>
        )}
        <span className="footer-spacer" />
        {!rows.length && !summaries.length && (
          <button className="ico" onClick={() => setShowDone(false)}>
            关闭
          </button>
        )}
        {rows.some((r) => CANCELABLE_STATES.includes(r.state)) && (
          <button className="ico" disabled={cancelling} onClick={() => void cancelAll()}>
            {cancelling ? '取消中…' : '取消全部任务'}
          </button>
        )}
        <button className="ico" onClick={() => setExpanded((v) => !v)}>
          {expanded ? '收起' : '详情'}
        </button>
      </div>

      {expanded && (rows.length > 0 || remoteRows.length > 0) && (
        <div className="taskbar-list">
          {remoteRows.map((row) => (
            <div className="task-item" key={remoteKey(row)}>
              <span className="task-kind">{row.source === 'dmit'
                ? `DMIT ${isResuming(row) ? '续传' : row.mode ? KIND_TEXT[row.mode] : '下载'}`
                : `香港${KIND_TEXT[row.mode]}`}</span>
              <span className="task-name" title={row.name}>{row.name}</span>
              <span className="task-state" title={row.message}>{remoteStatus(row)}</span>
              {(row.state === 'running' || row.state === 'done') && (
                <progress className="task-bar" aria-label={row.name} max={100} value={remotePercent(row)} />
              )}
              <span className="task-pct">{remotePercent(row) === undefined ? '' : `${remotePercent(row)}%`}</span>
              <span className="task-actions">{[remoteBytes(row), remoteSpeed(row)].filter(Boolean).join(' · ')}</span>
            </div>
          ))}
          {rows.map((row) => (
            <div className="task-item" key={`${row.kind}:${row.id}`}>
              <span className="task-kind">{KIND_TEXT[row.kind]}</span>
              <span className="task-name" title={row.name}>
                {row.name}
              </span>
              <span className="task-state">{STATE_TEXT[row.state] ?? row.status}</span>
              <span className="task-bar">
                <span className="task-bar-fill" style={{ width: `${clamp(row.progress)}%` }} />
              </span>
              <span className="task-pct">{Math.round(clamp(row.progress))}%</span>
              <span className="task-actions">
                {CANCELABLE_STATES.includes(row.state) && (
                  <button className="ico" onClick={() => void cancel(row)}>
                    取消
                  </button>
                )}
                {row.state === TaskState.Failed && (
                  <button className="ico" onClick={() => void retry(row)}>
                    重试
                  </button>
                )}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
