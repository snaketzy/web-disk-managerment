import { useEffect, useMemo, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent } from 'react'
import { useAppDispatch, useAppSelector } from '../app/hooks'
import { navigate, select, setActive, setStorage, toggleHidden } from '../features/panels/panelsSlice'
import {
  api,
  useAdminStoragesQuery,
  useCancelTransferMutation,
  useGetFeralBatchQuery,
  useGenerateDmitShareMutation,
  useGetStoragesQuery,
  useLazyGenerateDirectLinkQuery,
  useLazyGetFileQuery,
  useLazyGetRcloneJobQuery,
  useLazyGetReuseJobQuery,
  useLazyGetTransferJobQuery,
  useListFilesQuery,
  useMkdirMutation,
  useNewFileMutation,
  useRefreshFileListMutation,
  useRemoveMutation,
  useRenameMutation,
  useReuseLocalMutation,
  useSftpMd5Mutation,
  useStartFeralBatchMutation,
  useStartRcloneTransferMutation,
  useStartRemoteReuseMutation,
  useStartTransferMutation,
  useUploadFeralBatchMutation,
} from '../features/fs/api'
import type { FeralBatchJob } from '../features/fs/api'
import type { FsItem, RcloneJob, Side } from '../types'
import { usePrompt } from '../ui/PromptDialog'
import { joinPath, parentPath, relativeSegments, storageRootOf } from '../utils/path'
import { md5File } from '../utils/md5'
import ReuseMd5Dialog from './ReuseMd5Dialog'
import type { ReuseInput } from './ReuseMd5Dialog'

const SIZE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB']

function fmtSize(bytes: number): string {
  if (!bytes || bytes < 0) return ''
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024
    unit++
  }
  return `${value.toFixed(unit === 0 ? 0 : value < 10 ? 1 : 0)} ${SIZE_UNITS[unit]}`
}

function FeralBatchDialog({ job, error, targetMatches, pending, onUpload, onClose, onDiscard }: {
  job?: FeralBatchJob
  error: string | null
  targetMatches: boolean
  pending: boolean
  onUpload: () => void
  onClose: () => void
  onDiscard: () => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const [shown, setShown] = useState(50)
  useEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])

  const state = job?.state
  const labels = { hashing: '正在 Feral 上递归计算 MD5', ready: 'MD5 计算结束', uploading: '正在批量秒传',
    done: '批量秒传结束', error: '任务未完成' }
  return (
    <dialog ref={ref} className="modal rclone-dialog" aria-label="批量计算 MD5 与上传"
      onCancel={(event) => { event.preventDefault(); onClose() }}
    >
      <div className="modal-title">批量计算 MD5 与上传</div>
      <div className="modal-message" role="status">{state ? labels[state] : '正在读取任务…'}</div>
      {job && (
        <>
          <div className="modal-hint">目标：{job.dstDir} · {job.names.length} 个选中目录</div>
          <div className="modal-hint">已计算 {job.hashed} 个文件，已处理 {job.scanned} 个源文件</div>
          {(state === 'uploading' || state === 'done') && (
            <div className="modal-hint">秒传成功 {job.uploaded} 个 · 未命中 {job.missed} 个 · 已处理 {job.processed}/{job.hashed} 个 · 已建目录 {job.createdDirs} 个</div>
          )}
          {job.current && <div className="rclone-file-name" title={job.current}>当前：{job.current}</div>}
          {(state === 'hashing' || state === 'uploading') && (
            <progress aria-label={labels[state]} max={state === 'uploading' && job.hashed ? job.hashed : undefined}
              value={state === 'uploading' && job.hashed ? job.processed : undefined} />
          )}
          {job.error && <div className="rclone-error" role="alert">{job.error}</div>}
          {job.warning && <div className="modal-hint">{job.warning}</div>}
          {job.issues.length > 0 && (
            <details>
              <summary>未完成明细（{job.issues.length} 项）</summary>
              <ul className="rclone-file-list">
                {job.issues.slice(0, shown).map((issue) => (
                  <li key={`${issue.kind}:${issue.path}`} title={`${issue.path}：${issue.message}`}>
                    {issue.path}：{issue.message}
                  </li>
                ))}
              </ul>
              {shown < job.issues.length && (
                <button className="btn" onClick={() => setShown(shown + 50)}>显示更多</button>
              )}
            </details>
          )}
          {state === 'ready' && (
            <div className="modal-hint">
              {targetMatches
                ? '仅使用 MD5 秒传，未命中的文件不会上传。已成功计算的文件及选中目录结构可写入目标。'
                : '对侧目录已切换，请返回上述目标目录再上传。'}
            </div>
          )}
        </>
      )}
      {error && <div className="rclone-error" role="alert">{error}</div>}
      <div className="modal-actions">
        <button className="btn" onClick={onClose}>{state === 'done' || state === 'error' ? '关闭' : '收起'}</button>
        {(state === 'ready' || !job) && !pending && (
          <button className="btn" onClick={onDiscard}>放弃本次</button>
        )}
        {state === 'ready' && (
          <button className="btn btn-primary" disabled={!targetMatches || pending} onClick={onUpload}>批量上传到123云盘</button>
        )}
      </div>
    </dialog>
  )
}

function RcloneProgressDialog({ job, side, onClose }: { job: RcloneJob; side: Side; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])

  const running = job.state === 'running'
  const verb = job.mode === 'copy' ? '复制' : '移动'
  const percent = (bytes: number, total: number) => Math.min(100, Math.floor(bytes / total * 100))
  const size = (bytes: number) => fmtSize(bytes) || '0 B'
  const rate = (bps: number | null | undefined) => bps == null ? '待采样' : `${size(bps)}/s`
  const total = job.totalBytes
  const overall = job.state === 'done' ? 100
    : total && total > 0 ? Math.min(99, percent(job.processedBytes ?? 0, total))
    : total === 0 && job.total > 0 ? Math.min(99, percent(job.done, job.total))
    : undefined
  const titleId = `rclone-progress-title-${side}`

  return (
    <dialog
      ref={ref}
      className="modal rclone-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); onClose() }}
    >
      <div className="modal-title" id={titleId}>rclone {verb}进度</div>
      <div className={job.state === 'error' ? 'rclone-error' : 'modal-message'} role="status">
        {job.state === 'error' ? job.error || job.message : job.message}
      </div>
      <div className="rclone-progress-line">
        <strong>总进度</strong>
        <span>{overall === undefined ? (running ? '统计中' : '未完成') : `${overall}%`}</span>
      </div>
      <progress aria-label="总进度" max={100} value={overall ?? (running ? undefined : 0)} />
      <div className="rclone-progress-line">
        <span>已完成 {job.done} / {job.total} 项</span>
        {total != null && <span>{size(job.processedBytes ?? 0)} / {size(total)}</span>}
      </div>
      {running && <div className="rclone-file-size">总速率：{rate(job.speedBps)}</div>}
      <section className="rclone-file-progress" aria-label="单个文件进度">
        <strong>单个文件进度</strong>
        {job.currentItem && <div className="rclone-file-name" title={job.currentItem}>当前选中项：{job.currentItem}</div>}
        {job.files?.length ? (
          <ul className="rclone-file-list">
            {job.files.map((file) => {
              const value = file.totalBytes ? percent(file.bytes, file.totalBytes) : undefined
              return (
                <li key={file.name}>
                  <div className="rclone-progress-line">
                    <span className="rclone-file-name" title={file.name}>{file.name}</span>
                    <span>{value === undefined ? '传输中' : `${value}%`}</span>
                  </div>
                  <progress aria-label={file.name} max={100} value={value ?? (running ? undefined : 0)} />
                  <div className="rclone-progress-line rclone-file-size">
                    <span>{size(file.bytes)}{file.totalBytes != null && ` / ${size(file.totalBytes)}`}</span>
                    {running && <span>速率：{rate(file.speedBps)}</span>}
                  </div>
                </li>
              )
            })}
          </ul>
        ) : <div className="modal-hint">{running ? '等待文件开始传输…' : '当前没有正在传输的文件'}</div>}
      </section>
      <div className="modal-actions">
        <button className="btn" onClick={onClose}>{running ? '后台继续' : '关闭'}</button>
      </div>
    </dialog>
  )
}

type DeleteProgress = {
  names: string[]
  done: number
  running: boolean
  error?: string
}

function DeleteProgressDialog({ job, side, onClose }: { job: DeleteProgress; side: Side; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const dialog = ref.current
    dialog?.showModal()
    return () => dialog?.close()
  }, [])

  const titleId = `delete-progress-title-${side}`
  const current = job.names[job.done]

  return (
    <dialog
      ref={ref}
      className="modal rclone-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); onClose() }}
    >
      <div className="modal-title" id={titleId}>删除进度</div>
      <div className={job.error ? 'rclone-error' : 'modal-message'} role="status">
        {job.error || (job.running ? '正在删除，请等待后端确认…' : '删除完成')}
      </div>
      <div className="rclone-progress-line">
        <strong>总进度</strong>
        <span>已确认删除 {job.done} / {job.names.length} 项</span>
      </div>
      <progress aria-label="删除总进度" max={job.names.length} value={job.done} />
      {current !== undefined && (
        <section className="rclone-file-progress" aria-label="当前删除项">
          <strong>{job.running ? '当前删除项' : '未确认删除的项目'}</strong>
          <div className="rclone-file-name" title={current}>{current}</div>
          {job.running && <progress aria-label="当前删除项处理中" />}
          <div className="modal-hint">
            {job.running ? '目录内部的删除进度不可用。' : '请刷新目录核对当前项，再决定是否重试。'}
            {!job.running && job.done + 1 < job.names.length && ' 后续项目未发起删除。'}
          </div>
        </section>
      )}
      <div className="modal-actions">
        <button className="btn" onClick={onClose}>{job.running ? '后台继续' : '关闭'}</button>
      </div>
    </dialog>
  )
}

// 速率格式化：字节/秒 -> MB/s
function fmtSpeed(bps: number): string {
  if (!bps || bps < 0) return '0 MB/s'
  const mb = bps / (1024 * 1024)
  return `${mb < 10 ? mb.toFixed(2) : mb.toFixed(1)} MB/s`
}

const fmtTime = (s: string) => (s ? s.replace('T', ' ').slice(0, 16) : '')

// ---- 上传（带真实进度） ---------------------------------------------------

interface UpTask {
  file: File
  dir: string // 远端目标目录
  rel: string // 展示用的相对路径
}

interface UploadState {
  totalBytes: number // 本批次总字节
  sentBytes: number // 本批次已传字节（含当前文件）
  fileIndex: number // 当前第几个（1 起）
  fileCount: number
  currentName: string
  currentLoaded: number
  currentTotal: number
  speed: number // 实时速率（字节/秒）
  finished: boolean
  cancelled: boolean
}

// 用 XHR 上传单个文件（fetch 无法获取上传进度），实时上报已传字节
function xhrUpload(
  task: UpTask,
  onProgress: (loaded: number, total: number) => void,
  holder: { current: XMLHttpRequest | null },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const form = new FormData()
    form.append('dir', task.dir)
    form.append('name', task.file.name)
    form.append('file', task.file)
    const xhr = new XMLHttpRequest()
    holder.current = xhr
    xhr.open('POST', '/api/fs/upload')
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded, e.total)
    }
    xhr.onload = () => {
      holder.current = null
      let json: { code?: number; message?: string } | null = null
      try {
        json = JSON.parse(xhr.responseText)
      } catch {
        /* 非 JSON 响应 */
      }
      if (xhr.status >= 200 && xhr.status < 300 && json?.code === 200) resolve()
      else reject(new Error(json?.message || `HTTP ${xhr.status}`))
    }
    xhr.onerror = () => {
      holder.current = null
      reject(new Error('网络错误'))
    }
    xhr.onabort = () => {
      holder.current = null
      reject(new DOMException('aborted', 'AbortError'))
    }
    xhr.send(form)
  })
}

// 把 RTK Query mutation 的错误对象（HTTP 错误 / 网络错误 / 非 JSON 解析错误）转成可读文案，
// 避免「XX失败」这类无法定位原因的兜底提示（项目规范：优先透出具体错误原因）。
function mutationErrorText(err: unknown): string {
  if (!err || typeof err !== 'object') return '未知错误'
  const e = err as { status?: unknown; originalStatus?: unknown; data?: unknown; error?: unknown }
  if (e.status === 'PARSING_ERROR') return `响应不是合法 JSON（原始状态 ${e.originalStatus}）`
  if (typeof e.status === 'number') {
    const data = e.data as { message?: unknown } | string | undefined
    const msg =
      typeof data === 'string'
        ? data.slice(0, 200)
        : data && typeof data === 'object' && data.message
          ? String(data.message)
          : ''
    // Cloudflare 网关超时：大对象移动/复制超过回源时限（~100s），未完成
    if (e.status === 524) return '网关超时（524）：操作超过网关时限未完成，请稍后重试或分批处理'
    // 上游返回 HTML 错误页（非 JSON）时，避免把整段 HTML 当作错误文案
    if (/<!doctype|<html/i.test(msg)) return `HTTP ${e.status}（上游返回错误页，非 JSON）`
    return `HTTP ${e.status}${msg ? `：${msg}` : ''}`
  }
  if (typeof e.status === 'string') {
    const detail = typeof e.error === 'string' ? e.error : ''
    return `${e.status}${detail ? `：${detail.slice(0, 200)}` : ''}`
  }
  if (typeof e.error === 'string') return e.error
  return String((e as { message?: unknown }).message ?? '未知错误')
}

export default function Panel({ side }: { side: Side }) {
  const dispatch = useAppDispatch()
  const panel = useAppSelector((s) => s.panels[side])
  const isActive = useAppSelector((s) => s.panels.active === side)
  const otherSide: Side = side === 'left' ? 'right' : 'left'
  const otherPanel = useAppSelector((s) => s.panels[otherSide])
  // 跨面板操作的箭头方向：左侧面板指向右侧（→），右侧面板指向左侧（←）
  const otherArrow = side === 'right' ? '←' : '→'
  const { prompt, confirm } = usePrompt()

  const { data: storagesData } = useGetStoragesQuery()
  const storages = useMemo(() => storagesData?.storages ?? [], [storagesData])

  // 秒传只对「123 开放平台」驱动有效：取各挂载的驱动，判断对侧是否可秒传
  const { data: adminStoragesData } = useAdminStoragesQuery()
  const otherMount = storageRootOf(otherPanel.storage)
  const otherDriver = useMemo(() => {
    const records = adminStoragesData?.data?.content ?? []
    if (!records.length) return undefined // 拿不到驱动信息（如未配 token）时不限制
    return records.find((s) => s.mount_path === otherMount)?.driver
  }, [adminStoragesData, otherMount])
  const reuseBlocked = !!otherPanel.storage && !!otherDriver && otherDriver !== '123 Open'
  const reuseTitle = reuseBlocked
    ? `对侧挂载「${otherPanel.storage}」不是 123 开放平台（${otherDriver}），无法秒传`
    : null

  // 直链只对「123 开放平台」驱动有效：判断当前面板所在挂载
  const selfMount = storageRootOf(panel.storage)
  const selfDriver = useMemo(() => {
    const records = adminStoragesData?.data?.content ?? []
    if (!records.length) return undefined // 拿不到驱动信息（如未配 token）时不限制
    return records.find((s) => s.mount_path === selfMount)?.driver
  }, [adminStoragesData, selfMount])
  const linkBlocked = !!panel.storage && !!selfDriver && selfDriver !== '123 Open'
  const linkTitle = linkBlocked
    ? `当前挂载「${panel.storage}」不是 123 开放平台（${selfDriver}），无法生成直链`
    : null

  // 计算 MD5 只对「SFTP」驱动有效：后端 SSH 到源服务器跑 md5sum，文件不下载
  const md5Blocked = !!panel.storage && !!selfDriver && selfDriver !== 'SFTP'
  const md5Title = md5Blocked
    ? `当前挂载「${panel.storage}」不是 SFTP（${selfDriver}），无法 SSH 计算 MD5`
    : null

  const listQuery = useListFilesQuery({ path: panel.path || '/' }, { skip: !panel.storage })
  const [refreshFileList, { isLoading: refreshingFileList }] = useRefreshFileListMutation()
  const refreshPending = useRef(false)
  const items = useMemo(() => {
    const content = listQuery.data?.data?.content ?? []
    return [...content]
      .filter((i) => panel.showHidden || !i.name.startsWith('.'))
      .sort((a, b) => (a.is_dir === b.is_dir ? a.name.localeCompare(b.name, 'zh') : a.is_dir ? -1 : 1))
  }, [listQuery.data, panel.showHidden])

  const [mkdir] = useMkdirMutation()
  const [rename] = useRenameMutation()
  const [remove] = useRemoveMutation()
  const [startTransfer] = useStartTransferMutation()
  const [getTransferJob] = useLazyGetTransferJobQuery()
  const [cancelTransfer, cancelTransferState] = useCancelTransferMutation()
  const [newFile] = useNewFileMutation()
  const [fetchFile] = useLazyGetFileQuery()
  const [reuseLocal] = useReuseLocalMutation()
  const [startRemoteReuse] = useStartRemoteReuseMutation()
  const [getReuseJob] = useLazyGetReuseJobQuery()
  const [fetchDirectLink] = useLazyGenerateDirectLinkQuery()
  const [generateDmitShare, { isLoading: sharingDmitFile }] = useGenerateDmitShareMutation()
  const [sftpMd5] = useSftpMd5Mutation()
  const [startRclone] = useStartRcloneTransferMutation()
  const [getRcloneJob] = useLazyGetRcloneJobQuery()

  const fileInputRef = useRef<HTMLInputElement>(null)
  const dirInputRef = useRef<HTMLInputElement>(null)
  const reuseLocalRef = useRef<HTMLInputElement>(null)
  const [uploadState, setUploadState] = useState<UploadState | null>(null)
  const cancelRef = useRef(false)
  const xhrRef = useRef<XMLHttpRequest | null>(null)
  const lastPaintRef = useRef(0)
  const speedRef = useRef({ t: 0, bytes: 0, bps: 0 })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [reuseMsg, setReuseMsg] = useState<string | null>(null)
  const [transferMsg, setTransferMsg] = useState<string | null>(null)
  const [hkCancelId, setHkCancelId] = useState<string | null>(null)
  const transferRunning = useRef(false)
  const [rcloneJob, setRcloneJob] = useState<RcloneJob | null>(null)
  const [rcloneOpen, setRcloneOpen] = useState(false)
  const rcloneRunning = useRef(false)
  const [deleteJob, setDeleteJob] = useState<DeleteProgress | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const deletePending = useRef(false)
  const [reuseMdOpen, setReuseMdOpen] = useState(false)
  const [linkDialog, setLinkDialog] = useState<{ url: string; copied: boolean; expiresAt?: string; shareTitle?: string } | null>(null)
  const [md5Dialog, setMd5Dialog] = useState<{ name: string; md5: string; copied: boolean; size: number } | null>(null)
  const [batchId, setBatchId] = useState('')
  const [batchOpen, setBatchOpen] = useState(false)
  const [batchPolling, setBatchPolling] = useState(false)
  const [batchError, setBatchError] = useState<string | null>(null)
  const [startFeralBatch, batchStart] = useStartFeralBatchMutation()
  const [uploadFeralBatch, batchUpload] = useUploadFeralBatchMutation()
  const batchQuery = useGetFeralBatchQuery(batchId, { skip: !batchId, pollingInterval: batchPolling ? 1500 : 0 })
  const batchJob = batchQuery.currentData?.data
  const batchAvailable = selfMount === '/feral' && selfDriver === 'SFTP' && otherDriver === '123 Open'
  const batchTargetMatches = batchAvailable && batchJob?.dstDir === otherPanel.path

  const selectedSet = useMemo(() => new Set(panel.selected), [panel.selected])
  const selectedNames = panel.selected
  const batchFoldersSelected = selectedNames.length > 0 && selectedNames.length <= 100 &&
    selectedNames.every((name) => items.some((item) => item.name === name && item.is_dir))
  const root = storageRootOf(panel.storage)
  const crumbs = relativeSegments(panel.path, panel.storage)
  const canGoUp = panel.path !== root

  useEffect(() => {
    if (!panel.storage && storages.length) {
      dispatch(setStorage({ side, storage: storages[0].name }))
    }
  }, [storages, panel.storage, side, dispatch])

  useEffect(() => {
    if (batchJob?.state === 'hashing' || batchJob?.state === 'uploading') {
      setBatchPolling(true)
    } else if (batchJob) {
      setBatchPolling(false)
      if (batchJob.state === 'done' && (batchJob.createdDirs || batchJob.warning)) {
        dispatch(api.util.invalidateTags(['List']))
      }
    }
  }, [batchJob, dispatch])

  const batchMissing = batchQuery.error && 'status' in batchQuery.error && batchQuery.error.status === 404
  useEffect(() => {
    if (batchMissing) setBatchPolling(false)
  }, [batchMissing])

  const openFeralBatch = async () => {
    if (batchId) {
      setBatchOpen(true)
      void batchQuery.refetch()
      return
    }
    if (!batchAvailable || !batchFoldersSelected || batchStart.isLoading) return
    setError(null)
    setBatchError(null)
    try {
      const response = await startFeralBatch({
        srcDir: panel.path, dstDir: otherPanel.path, dstMount: otherMount, names: [...selectedNames],
      }).unwrap()
      setBatchId(response.data.jobId)
      setBatchPolling(true)
      setBatchOpen(true)
    } catch (e) {
      setError(mutationErrorText(e))
    }
  }

  const submitFeralBatch = async () => {
    if (!batchId || !batchTargetMatches || batchJob?.state !== 'ready' || batchUpload.isLoading) return
    setBatchError(null)
    try {
      await uploadFeralBatch(batchId).unwrap()
      setBatchPolling(true)
    } catch (e) {
      setBatchError(mutationErrorText(e))
    } finally {
      void batchQuery.refetch()
    }
  }

  const discardFeralBatch = () => {
    setBatchOpen(false)
    setBatchPolling(false)
    setBatchError(null)
    setBatchId('')
  }

  const openItem = (item: FsItem) => {
    if (item.is_dir) {
      dispatch(navigate({ side, path: joinPath(panel.path, item.name) }))
      return
    }
    fetchFile(joinPath(panel.path, item.name))
      .unwrap()
      .then((res) => {
        if (res.data?.raw_url) window.open(res.data.raw_url, '_blank')
      })
      .catch(() => setError('无法获取下载地址'))
  }

  const goUp = () => {
    if (canGoUp) dispatch(navigate({ side, path: parentPath(panel.path) }))
  }

  // 生成直链：仅对选中的单个文件有效
  const selectedFile = selectedNames.length === 1 ? items.find((i) => i.name === selectedNames[0]) : undefined
  const canGenLink = !!selectedFile && !selectedFile.is_dir
  const isHkPanel = panel.path === '/aliyun-hk' || panel.path.startsWith('/aliyun-hk/')
  const isDmitPanel = panel.path === '/dmit' || panel.path.startsWith('/dmit/')

  const copyLink = async (url: string) => {
    try {
      await navigator.clipboard.writeText(url)
      setLinkDialog((d) => (d?.url === url ? { ...d, copied: true } : d))
    } catch {
      setLinkDialog((d) => (d?.url === url ? { ...d, copied: false } : d))
    }
  }

  const copyMd5 = async (md5: string) => {
    try {
      await navigator.clipboard.writeText(md5)
      setMd5Dialog((d) => (d ? { ...d, copied: true } : d))
    } catch {
      setMd5Dialog((d) => (d ? { ...d, copied: false } : d))
    }
  }

  const doGenerateLink = async () => {
    if (!selectedFile || selectedFile.is_dir) return
    setError(null)
    try {
      const res = await fetchDirectLink(joinPath(panel.path, selectedFile.name)).unwrap()
      const url = typeof res === 'object' ? res?.data?.url : undefined
      if (!url) {
        setError('后端未返回直链，请先重启后端使新接口生效')
        return
      }
      setLinkDialog({ url, copied: false })
      void copyLink(url)
    } catch (e) {
      setError((e as { data?: { message?: string } })?.data?.message || '生成直链失败')
    }
  }

  const doGenerateDmitShare = async () => {
    if (!isDmitPanel || !selectedFile || selectedFile.is_dir || sharingDmitFile) return
    setError(null)
    try {
      const res = await generateDmitShare(joinPath(panel.path, selectedFile.name)).unwrap()
      if (!res.data?.url || !res.data.expiresAt) {
        setError(res.message || '后端未返回分享链接')
        return
      }
      setLinkDialog({ ...res.data, copied: false, shareTitle: 'DMIT文件公开链接' })
    } catch (e) {
      setError((e as { data?: { message?: string } })?.data?.message || '生成公开链接失败')
    }
  }

  // 计算 MD5：仅对「SFTP」挂载的单个文件有效，后端 SSH 到源服务器跑 md5sum（不下载文件）
  const doComputeMd5 = async () => {
    if (!selectedFile || selectedFile.is_dir) return
    setBusy(true)
    setError(null)
    setReuseMsg(`计算 MD5：${selectedFile.name}…`)
    try {
      const res = await sftpMd5(joinPath(panel.path, selectedFile.name)).unwrap()
      const md5 = res?.data?.md5
      if (!md5) {
        setError('后端未返回 MD5，请先重启后端使新接口生效')
        return
      }
      setMd5Dialog({ name: selectedFile.name, md5, copied: false, size: selectedFile.size })
      try {
        await navigator.clipboard.writeText(md5)
        setMd5Dialog((d) => (d ? { ...d, copied: true } : d))
      } catch {
        /* 剪贴板不可用时忽略 */
      }
    } catch (e) {
      setError((e as { data?: { message?: string } })?.data?.message || '计算 MD5 失败')
    } finally {
      setBusy(false)
      setReuseMsg(null)
    }
  }

  // 远程秒传：把选中的远端文件秒传到对侧 123。
  // 后端优先用源盘自带的 SHA1 / MD5（零下载），都没有才经 OpenList 流式下载算 MD5。
  const doRemoteReuse = async () => {
    if (!selectedFile || selectedFile.is_dir) return
    if (!otherPanel.storage) {
      setError('对侧面板未选择存储')
      return
    }
    if (reuseBlocked) {
      setError(reuseTitle || '对侧挂载不是 123 开放平台，无法秒传')
      return
    }
    setError(null)
    setReuseMsg('秒传：准备中…')
    try {
      const start = await startRemoteReuse({
        srcPath: joinPath(panel.path, selectedFile.name),
        dstMount: '/' + otherPanel.storage,
        dstDir: otherPanel.path,
      })
      const jobId = start.data?.data?.jobId
      if ('error' in start || !jobId) {
        const msg =
          (start as { error?: { data?: { message?: string } } })?.error?.data?.message ||
          start.data?.message ||
          '远程秒传启动失败'
        setError(msg)
        return
      }
      for (;;) {
        await new Promise((r) => setTimeout(r, 800))
        const q = await getReuseJob(jobId)
        if (q.error) {
          setError('远程秒传状态查询失败')
          break
        }
        const job = q.data?.data
        if (!job) continue
        if (job.state === 'running') {
          setReuseMsg(`秒传：${job.message}`)
          continue
        }
        if (job.state === 'error') {
          setError(job.message || '远程秒传失败')
          break
        }
        dispatch(api.util.invalidateTags(['List']))
        flashReuse(`秒传完成：${selectedFile.name}`)
        break
      }
    } catch (e) {
      setError((e as Error).message || '远程秒传失败')
    } finally {
      setReuseMsg(null)
    }
  }

  const doMkdir = async () => {
    const name = await prompt({ title: '新建文件夹', label: '文件夹名称' })
    if (!name) return
    const res = await mkdir({ path: joinPath(panel.path, name) })
    if ('error' in res) setError('新建文件夹失败')
  }

  const doNewFile = async () => {
    const name = await prompt({ title: '新建文件', label: '文件名', placeholder: '例如 note.txt' })
    if (!name) return
    const res = await newFile({ path: joinPath(panel.path, name) })
    if ('error' in res) setError('新建文件失败')
  }

  const doRename = async () => {
    if (selectedNames.length !== 1) return
    const current = selectedNames[0]
    const input = await prompt({ title: '重命名', label: '新名称', defaultValue: current, wide: true })
    if (!input || input === current) return
    const res = await rename({ path: joinPath(panel.path, current), name: input })
    if ('error' in res) setError('重命名失败')
  }

  const doDelete = async () => {
    if (deletePending.current) {
      if (deleteJob?.running) setDeleteOpen(true)
      return
    }
    if (!selectedNames.length) return
    const names = [...selectedNames]
    const dir = panel.path
    deletePending.current = true
    let done = 0
    try {
      const ok = await confirm({
        title: '删除确认',
        message: `确定删除选中的 ${names.length} 项？此操作不可恢复。`,
        okText: '删除',
        danger: true,
      })
      if (!ok) return
      setError(null)
      setDeleteJob({ names, done, running: true })
      setDeleteOpen(true)
      for (const name of names) {
        const result = await remove({ dir, names: [name] }).unwrap()
        if (result.code !== 200) throw new Error(result.message || `OpenList 返回 ${result.code}`)
        done++
        setDeleteJob({ names, done, running: done < names.length })
      }
    } catch (e) {
      setDeleteJob({ names, done, running: false, error: `删除已停止：${mutationErrorText(e)}` })
    } finally {
      deletePending.current = false
    }
  }

  // feral(SFTP) → R2(S3)：走 rclone 在源服务器本机直传（数据不经 VPS）
  const runRcloneTransfer = async (mode: 'copy' | 'move') => {
    if (rcloneRunning.current) {
      setRcloneOpen(true)
      return
    }
    rcloneRunning.current = true
    setError(null)
    setRcloneJob({
      state: 'running', mode, progress: 0, done: 0, total: selectedNames.length, message: '准备中…', error: '',
    })
    setRcloneOpen(true)
    const showFailure = (message: string) => {
      setRcloneJob((job) => job && { ...job, state: 'error', message, error: message })
    }
    try {
      const start = await startRclone({
        mode,
        src_dir: panel.path,
        dst_dir: otherPanel.path,
        dst_mount: otherMount,
        names: selectedNames,
      })
      const jobId = start.data?.data?.jobId
      if ('error' in start || !jobId) {
        const msg =
          (start as { error?: { data?: { message?: string } } })?.error?.data?.message ||
          start.data?.message ||
          'rclone 传输启动失败'
        showFailure(msg)
        return
      }
      // 轮询后台任务直到结束（大文件可能持续较久）
      let missed = 0
      for (;;) {
        await new Promise((r) => setTimeout(r, 1000))
        const q = await getRcloneJob(jobId)
        const job = q.data?.data
        if (q.error || !job) {
          if (++missed >= 3) {
            showFailure('无法查询 rclone 任务状态，传输可能仍在后台运行')
            break
          }
          continue
        }
        missed = 0
        setRcloneJob(job)
        if (job.state === 'running') continue
        if (job.state === 'done') dispatch(api.util.invalidateTags(['List']))
        break
      }
    } catch (e) {
      showFailure((e as Error).message || 'rclone 传输失败')
    } finally {
      rcloneRunning.current = false
    }
  }

  // 移动/复制：改为「后端异步任务 + 轮询」。大目录、大对象的同挂载操作在 OpenList 侧是同步执行的
  // （COS 同挂载实为 copy+delete），实测可达 2 分钟以上；若让浏览器一直挂着这个请求，会被中间层
  // 掐断（Cloudflare 524 / 网络空闲 ETIMEDOUT）。改由后端持有长请求，前端只轮询状态。
  const transfer = async (mode: 'copy' | 'move') => {
    if (!selectedNames.length || transferRunning.current) return
    if (!otherPanel.storage) {
      setError('对侧面板未选择存储')
      return
    }
    if (otherPanel.path === panel.path) {
      setError('源目录与目标目录相同')
      return
    }
    // 源为 SFTP、目标为 S3：自动改走 rclone（在源服务器本机直传）
    const hkTarget = otherPanel.path === '/aliyun-hk' || otherPanel.path.startsWith('/aliyun-hk/')
    const dmitTarget = otherPanel.path === '/dmit' || otherPanel.path.startsWith('/dmit/')
    if (!hkTarget && !dmitTarget && selfDriver === 'SFTP' && otherDriver === 'S3') {
      await runRcloneTransfer(mode)
      return
    }
    const verb = mode === 'copy' ? '复制' : '移动'
    transferRunning.current = true
    setError(null)
    setTransferMsg(`${verb}中：${dmitTarget ? '正在向 DMIT 提交直拉任务' : hkTarget ? '正在检查香港直传状态' : '正在向 OpenList 提交任务'}…`)
    try {
      const start = await startTransfer({
        mode,
        src_dir: panel.path,
        dst_dir: otherPanel.path,
        names: selectedNames,
      })
      if ('error' in start) {
        setError(`${verb}失败：${mutationErrorText(start.error)}`)
        return
      }
      const jobId = start.data?.data?.jobId
      if (!jobId) {
        setError(`${verb}失败：后端未返回任务号，请先重启后端使新接口生效`)
        return
      }
      const route = start.data?.data?.route
      const direct = route === 'hk' || route === 'dmit'
      const label = route === 'dmit' ? 'DMIT' : '香港'
      if (direct) setHkCancelId(jobId)
      const startedAt = Date.now()
      let retryStatus = false
      for (;;) {
        await new Promise((r) => setTimeout(r, retryStatus ? 5000 : 1000))
        const q = await getTransferJob(jobId)
        if (q.error) {
          const message = mutationErrorText(q.error)
          if (direct && 'status' in q.error && q.error.status !== 404 && q.error.status !== 401) {
            setTransferMsg(`${label}任务暂时无法确认状态：${message}（正在重试，任务号 ${jobId}）`)
            retryStatus = true
            continue
          }
          setError(`${verb}状态查询失败：${message}`)
          break
        }
        retryStatus = false
        const job = q.data?.data
        if (!job) continue
        if (job.state === 'running') {
          const secs = Math.round((Date.now() - startedAt) / 1000)
          const bytes = direct && job.processedBytes != null
            ? `，${fmtSize(job.processedBytes)}${job.totalBytes ? ` / ${fmtSize(job.totalBytes)}` : ''}` : ''
          if (direct && job.cancelable === false) setHkCancelId(null)
          setTransferMsg(`${verb}中：${job.message}（已 ${secs}s${bytes}）`)
          continue
        }
        if (direct && (job.published || job.undeleted?.length)) dispatch(api.util.invalidateTags(['List']))
        if (job.state === 'canceled') {
          flashReuse(`已取消${verb}`)
          break
        }
        if (job.state === 'error') {
          const undeleted = job.undeleted?.length ? `；未确认移除：${job.undeleted.join('、')}` : ''
          setError(`${verb}失败：${job.message}${undeleted}`)
          break
        }
        if (job.taskCount > 0) flashReuse(`已提交${verb}任务（${job.taskCount} 项），进度见底部任务栏`)
        else flashReuse(`${verb}完成`)
        // 兜底：极快的任务可能在轮询间隙内就完成，延迟刷新源/目标列表保证最终一致
        dispatch(api.util.invalidateTags(['List']))
        window.setTimeout(() => dispatch(api.util.invalidateTags(['List'])), 2000)
        window.setTimeout(() => dispatch(api.util.invalidateTags(['List'])), 5000)
        break
      }
    } catch (e) {
      setError((e as Error).message || `${verb}失败`)
    } finally {
      transferRunning.current = false
      setHkCancelId(null)
      setTransferMsg(null)
    }
  }

  const requestHkCancel = async (jobId: string) => {
    const result = await cancelTransfer(jobId)
    if ('error' in result) setError(`取消直传任务失败：${mutationErrorText(result.error)}`)
    else setHkCancelId((current) => current === jobId ? null : current)
  }

  // 统一上传执行：串行上传、实时上报进度、支持取消
  const runUpload = async (tasks: UpTask[]) => {
    if (!tasks.length) return
    cancelRef.current = false
    setError(null)
    setBusy(true)
    const totalBytes = tasks.reduce((a, t) => a + t.file.size, 0)
    let doneBytes = 0
    lastPaintRef.current = 0
    speedRef.current = { t: 0, bytes: 0, bps: 0 }
    setUploadState({
      totalBytes,
      sentBytes: 0,
      fileIndex: 0,
      fileCount: tasks.length,
      currentName: '',
      currentLoaded: 0,
      currentTotal: 0,
      speed: 0,
      finished: false,
      cancelled: false,
    })
    for (let i = 0; i < tasks.length; i++) {
      if (cancelRef.current) break
      const t = tasks[i]
      setUploadState((p) =>
        p && {
          ...p,
          fileIndex: i + 1,
          currentName: t.rel,
          currentLoaded: 0,
          currentTotal: t.file.size,
        },
      )
      try {
        await xhrUpload(
          t,
          (loaded) => {
            const now = Date.now()
            if (loaded < t.file.size && now - lastPaintRef.current < 80) return
            lastPaintRef.current = now
            const sent = doneBytes + loaded
            // 速率：基于相邻采样的 EMA 平滑，避免瞬时抖动
            const sp = speedRef.current
            if (sp.t) {
              const dt = (now - sp.t) / 1000
              const delta = sent - sp.bytes
              if (dt > 0 && delta >= 0) {
                const inst = delta / dt
                sp.bps = sp.bps ? sp.bps * 0.7 + inst * 0.3 : inst
              }
            }
            sp.t = now
            sp.bytes = sent
            setUploadState((p) => p && { ...p, currentLoaded: loaded, sentBytes: sent, speed: sp.bps })
          },
          xhrRef,
        )
      } catch (e) {
        if (cancelRef.current) break
        setError(`上传失败：${t.rel} — ${(e as Error).message}`)
        break
      }
      doneBytes += t.file.size
      setUploadState((p) => p && { ...p, sentBytes: doneBytes, currentLoaded: t.file.size })
    }
    dispatch(api.util.invalidateTags(['List']))
    setBusy(false)
    setUploadState((p) => p && { ...p, finished: true, cancelled: cancelRef.current })
  }

  const cancelUpload = () => {
    cancelRef.current = true
    xhrRef.current?.abort()
  }

  const doUpload = async (files: FileList | File[]) => {
    const arr = Array.from(files)
    if (!arr.length || !panel.storage) return
    await runUpload(arr.map((f) => ({ file: f, dir: panel.path, rel: f.name })))
  }

  // 上传整个目录：webkitdirectory 选择的文件带 webkitRelativePath，据此还原目录树
  const doUploadDir = async (files: FileList) => {
    const arr = Array.from(files)
    if (!arr.length || !panel.storage) return
    setError(null)
    const relOf = (f: File) =>
      (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name
    // 收集所有需要创建的目录，按层级从浅到深排序后逐个建（已存在的忽略）
    const relDirs = new Set<string>()
    for (const f of arr) {
      const segs = relOf(f).split('/')
      segs.pop()
      let acc = ''
      for (const s of segs) {
        acc = acc ? `${acc}/${s}` : s
        relDirs.add(acc)
      }
    }
    const ordered = [...relDirs].sort(
      (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b, 'zh'),
    )
    setBusy(true)
    try {
      for (const rel of ordered) await mkdir({ path: joinPath(panel.path, rel) })
    } finally {
      setBusy(false)
    }
    await runUpload(
      arr.map((f) => {
        const rel = relOf(f)
        const dirRel = rel.split('/').slice(0, -1).join('/')
        return { file: f, dir: dirRel ? joinPath(panel.path, dirRel) : panel.path, rel }
      }),
    )
  }

  const flashReuse = (msg: string) => {
    setReuseMsg(msg)
    setTimeout(() => setReuseMsg(null), 4000)
  }

  // 本地文件秒传：浏览器算 MD5，只把 hash 发给后端调 123
  const doReuseLocal = async (files: FileList) => {
    const file = files[0]
    if (!file) return
    if (!otherPanel.storage) {
      setError('对侧面板未选择存储')
      return
    }
    setBusy(true)
    setError(null)
    setReuseMsg('计算 MD5… 0%')
    try {
      const md5 = await md5File(file, (r) => setReuseMsg(`计算 MD5… ${Math.round(r * 100)}%`))
      setReuseMsg('提交秒传…')
      const res = await reuseLocal({
        dstMount: '/' + otherPanel.storage,
        dstDir: otherPanel.path,
        filename: file.name,
        size: file.size,
        md5,
      })
      if ('error' in res)
        setError((res.error as { data?: { message?: string } })?.data?.message || '秒传请求失败')
      else if (res.data?.code === 200) flashReuse(`秒传成功：${file.name}`)
      else setError(res.data?.message || '秒传失败')
    } catch {
      setError('计算 MD5 失败')
    } finally {
      setBusy(false)
      setReuseMsg(null)
    }
  }

  // 粘贴/载入 MD5 秒传：文件名 + 大小 + MD5 由弹窗给出
  const doReuseByMd5 = async (v: ReuseInput) => {
    setReuseMdOpen(false)
    if (!otherPanel.storage) {
      setError('对侧面板未选择存储')
      return
    }
    setError(null)
    setReuseMsg(`秒传 ${v.filename}…`)
    try {
      const res = await reuseLocal({
        dstMount: '/' + otherPanel.storage,
        dstDir: otherPanel.path,
        filename: v.filename,
        size: v.size,
        md5: v.md5,
      })
      if ('error' in res)
        setError((res.error as { data?: { message?: string } })?.data?.message || '秒传请求失败')
      else if (res.data?.code === 200) flashReuse(`秒传成功：${v.filename}`)
      else setError(res.data?.message || '秒传失败')
    } finally {
      setReuseMsg(null)
    }
  }

  // MD5 弹窗内「上传」：直接用已算出的 MD5 + 文件名 + 大小做 123 秒传到对侧面板
  const doReuseFromDialog = async () => {
    if (!md5Dialog) return
    if (!otherPanel.storage) {
      setError('对侧面板未选择存储')
      return
    }
    if (reuseBlocked) {
      setError(reuseTitle || '对侧挂载不是 123 开放平台，无法秒传')
      return
    }
    setMd5Dialog(null)
    setError(null)
    setReuseMsg(`秒传 ${md5Dialog.name}…`)
    try {
      const res = await reuseLocal({
        dstMount: '/' + otherPanel.storage,
        dstDir: otherPanel.path,
        filename: md5Dialog.name,
        size: md5Dialog.size,
        md5: md5Dialog.md5,
      })
      if ('error' in res)
        setError((res.error as { data?: { message?: string } })?.data?.message || '秒传请求失败')
      else if (res.data?.code === 200) flashReuse(`秒传成功：${md5Dialog.name}`)
      else setError(res.data?.message || '秒传失败')
    } finally {
      setReuseMsg(null)
    }
  }

  const handleRowMouseDown = (e: ReactMouseEvent<HTMLDivElement>, item: FsItem) => {
    dispatch(setActive(side))
    const index = items.findIndex((i) => i.name === item.name)
    if (e.shiftKey && panel.anchor) {
      const anchorIndex = items.findIndex((i) => i.name === panel.anchor)
      if (anchorIndex >= 0) {
        const [lo, hi] = anchorIndex < index ? [anchorIndex, index] : [index, anchorIndex]
        dispatch(select({ side, names: items.slice(lo, hi + 1).map((i) => i.name) }))
        return
      }
    }
    if (e.metaKey || e.ctrlKey) {
      const next = new Set(panel.selected)
      if (next.has(item.name)) next.delete(item.name)
      else next.add(item.name)
      dispatch(select({ side, names: [...next], anchor: item.name }))
      return
    }
    dispatch(select({ side, names: [item.name], anchor: item.name }))
  }

  const refreshDirectory = async () => {
    if (!panel.storage || refreshPending.current) return
    const path = panel.path || '/'
    if (path !== '/115' && !path.startsWith('/115/')) {
      void listQuery.refetch()
      return
    }

    refreshPending.current = true
    setError(null)
    try {
      const latest = await refreshFileList(path).unwrap()
      // Do not let an already-running cached read overwrite the fresh listing.
      await dispatch(api.util.getRunningQueryThunk('listFiles', { path }))
      dispatch(api.util.updateQueryData('listFiles', { path }, () => latest))
    } catch (e) {
      setError(`刷新 115 目录失败：${mutationErrorText(e)}`)
    } finally {
      refreshPending.current = false
    }
  }

  const actionsRef = useRef({
    goUp,
    refresh: refreshDirectory,
    doMkdir,
    doNewFile,
    doRename,
    doDelete,
    transfer,
    openItem,
    items,
    selectedNames,
  })
  actionsRef.current = {
    goUp,
    refresh: refreshDirectory,
    doMkdir,
    doNewFile,
    doRename,
    doDelete,
    transfer,
    openItem,
    items,
    selectedNames,
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isActive || document.querySelector('dialog[open]')) return
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA') return
      const a = actionsRef.current
      switch (e.key) {
        case 'F2':
          e.preventDefault()
          void a.doRename()
          break
        case 'F3':
          e.preventDefault()
          void a.refresh()
          break
        case 'F5':
          e.preventDefault()
          void a.transfer('copy')
          break
        case 'F6':
          e.preventDefault()
          void a.transfer('move')
          break
        case 'F7':
          e.preventDefault()
          void a.doMkdir()
          break
        case 'F8':
          e.preventDefault()
          void a.doDelete()
          break
        case 'Backspace':
          e.preventDefault()
          a.goUp()
          break
        case 'Tab':
          e.preventDefault()
          dispatch(setActive(otherSide))
          break
        case 'Enter': {
          const target = a.items.find((i) => i.name === a.selectedNames[0])
          if (target) a.openItem(target)
          break
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isActive, otherSide, dispatch])

  return (
    <section
      className={`panel${isActive ? ' panel-active' : ''}`}
      onMouseDown={() => dispatch(setActive(side))}
      onDragOver={(e) => e.preventDefault()}
      onDrop={(e) => {
        e.preventDefault()
        if (e.dataTransfer.files?.length) void doUpload(e.dataTransfer.files)
      }}
    >
      <div className="panel-toolbar">
        <select
          className="storage-select"
          value={panel.storage}
          onChange={(e) => dispatch(setStorage({ side, storage: e.target.value }))}
        >
          {!storages.length && <option value="">（无可用存储）</option>}
          {storages.map((s) => (
            <option key={s.path} value={s.name}>
              {s.name}
            </option>
          ))}
        </select>
        <button className="ico" title="上级目录 (Backspace)" disabled={!canGoUp} onClick={goUp}>
          上级
        </button>
        <button className="ico" title="刷新 (F3)" disabled={!panel.storage || refreshingFileList} onClick={() => void refreshDirectory()}>
          刷新
        </button>
        <button className="ico" title="新建文件夹 (F7)" onClick={() => void doMkdir()}>
          新建目录
        </button>
        <button className="ico" title="新建文件" onClick={() => void doNewFile()}>
          新建文件
        </button>
        <button className="ico" title="上传文件" onClick={() => fileInputRef.current?.click()}>
          上传
        </button>
        <button className="ico" title="上传整个目录（含子目录）" onClick={() => dirInputRef.current?.click()}>
          上传目录
        </button>
        <button
          className="ico"
          title={reuseTitle || '秒传本地文件到对侧 123（按 MD5 复用，不受 10GB 限制）'}
          disabled={!otherPanel.storage || reuseBlocked}
          onClick={() => reuseLocalRef.current?.click()}
        >
          秒传文件
        </button>
        {!isHkPanel && <button
          className="ico"
          title={linkTitle || '获取选中文件的 123 直链（需账号已开通直链空间）'}
          disabled={!canGenLink || linkBlocked}
          onClick={() => void doGenerateLink()}
        >
          生成直链
        </button>}
        {isDmitPanel && (
          <button
            className="ico"
            title="选中单个 DMIT 文件，生成 24 小时有效的公开下载链接"
            disabled={!canGenLink || sharingDmitFile}
            onClick={() => void doGenerateDmitShare()}
          >
            {sharingDmitFile ? '生成中…' : '生成公开链接'}
          </button>
        )}
        <button
          className="ico"
          title={md5Title || 'SSH 到源服务器执行 md5sum 计算选中文件的 MD5（不下载文件，仅 SFTP 挂载可用）'}
          disabled={!canGenLink || md5Blocked}
          onClick={() => void doComputeMd5()}
        >
          计算MD5
        </button>
        {batchAvailable && (
          <button className="ico" title="选择 1–100 个文件夹，在 Feral 上递归计算 MD5"
            disabled={batchStart.isLoading || (!batchId && !batchFoldersSelected)}
            onClick={() => void openFeralBatch()}
          >
            {batchStart.isLoading ? '启动中…' : '批量计算MD5'}
          </button>
        )}
        <button
          className="ico"
          title={reuseTitle || '把选中的远端文件秒传到对侧 123（优先用源盘 SHA1/MD5，缺失才下载算 MD5）'}
          disabled={!canGenLink || !otherPanel.storage || reuseBlocked}
          onClick={() => void doRemoteReuse()}
        >
          远程秒传
        </button>
        <button className="ico" title="重命名 (F2)" disabled={selectedNames.length !== 1} onClick={() => void doRename()}>
          重命名
        </button>
        <button className="ico" title="删除 (F8)" disabled={!selectedNames.length || deleteJob?.running} onClick={() => void doDelete()}>
          删除
        </button>
        <button
          className="ico"
          title="显示 / 隐藏隐藏文件"
          onClick={() => dispatch(toggleHidden(side))}
        >
          {panel.showHidden ? '隐藏已显' : '显示隐藏'}
        </button>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          style={{ display: 'none' }}
          onChange={(e) => {
            if (e.target.files) void doUpload(e.target.files)
            e.target.value = ''
          }}
        />
        <input
          ref={dirInputRef}
          type="file"
          multiple
          {...{ webkitdirectory: '', directory: '' }}
          style={{ display: 'none' }}
          onChange={(e) => {
            if (e.target.files) void doUploadDir(e.target.files)
            e.target.value = ''
          }}
        />
        <input
          ref={reuseLocalRef}
          type="file"
          style={{ display: 'none' }}
          onChange={(e) => {
            if (e.target.files) void doReuseLocal(e.target.files)
            e.target.value = ''
          }}
        />
      </div>

      <div className="pathbar">
        <span className="crumb" onClick={() => dispatch(navigate({ side, path: root }))}>
          {panel.storage || '根'}
        </span>
        {crumbs.map((seg, i) => {
          const target = `${root}/${crumbs.slice(0, i + 1).join('/')}`
          return (
            <span key={target} className="crumb-group">
              <span className="crumb-sep">/</span>
              <span className="crumb" onClick={() => dispatch(navigate({ side, path: target }))}>
                {seg}
              </span>
            </span>
          )
        })}
      </div>

      <div className="filelist">
        <div className="row row-header">
          <span className="col-name">名称</span>
          <span className="col-size">大小</span>
          <span className="col-time">修改时间</span>
        </div>
        <div className="rows">
          {listQuery.isFetching && <div className="list-hint">加载中…</div>}
          {!listQuery.isFetching && !items.length && (
            <div className="list-hint">{panel.storage ? '空目录' : '请选择存储'}</div>
          )}
          {items.map((item) => (
            <div
              key={item.name}
              className={`row${selectedSet.has(item.name) ? ' row-selected' : ''}`}
              onMouseDown={(e) => handleRowMouseDown(e, item)}
              onDoubleClick={() => openItem(item)}
            >
              <span className="col-name" title={item.name}>
                <span className="file-icon" data-kind={item.is_dir ? 'dir' : 'file'} />
                <span className="file-name">{item.name}</span>
              </span>
              <span className="col-size">{item.is_dir ? '' : fmtSize(item.size)}</span>
              <span className="col-time">{fmtTime(item.modified)}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="panel-footer">
        <span>{items.length} 项</span>
        {selectedNames.length > 0 && <span className="footer-sel">已选 {selectedNames.length}</span>}
        <span className="footer-spacer" />
        <button
          className="ico"
          disabled={!otherPanel.storage || reuseBlocked}
          title={reuseTitle || '粘贴 MD5 / 载入本地文件算 MD5 后秒传到对侧 123'}
          onClick={() => setReuseMdOpen(true)}
        >
          粘贴MD5上传
        </button>
        <button
          className="ico"
          disabled={!!transferMsg || !selectedNames.length || !otherPanel.storage}
          title="复制到对侧面板 (F5)"
          onClick={() => void transfer('copy')}
        >
          复制 {otherArrow}
        </button>
        <button
          className="ico"
          disabled={!!transferMsg || !selectedNames.length || !otherPanel.storage}
          title="移动到对侧面板 (F6)"
          onClick={() => void transfer('move')}
        >
          移动 {otherArrow}
        </button>
      </div>

      {busy && <div className="panel-busy">处理中…</div>}
      {transferMsg && <div className="panel-busy" role="status">
        {transferMsg}
        {hkCancelId && <button type="button" className="ico" disabled={cancelTransferState.isLoading}
          onClick={() => void requestHkCancel(hkCancelId)}>取消直传任务</button>}
      </div>}
      {reuseMsg && <div className="panel-busy">{reuseMsg}</div>}
      {batchId && batchOpen && (
        <FeralBatchDialog key={batchId} job={batchMissing ? undefined : batchJob}
          error={batchError || (batchQuery.error ? mutationErrorText(batchQuery.error) : null)}
          targetMatches={batchTargetMatches && !batchQuery.isError}
          pending={batchUpload.isLoading || batchPolling && batchJob?.state === 'ready'}
          onUpload={() => void submitFeralBatch()}
          onClose={() => {
            if (batchJob?.state === 'done' || batchJob?.state === 'error' || batchMissing) discardFeralBatch()
            else setBatchOpen(false)
          }}
          onDiscard={discardFeralBatch}
        />
      )}
      {batchId && !batchOpen && (
        <button className="panel-busy rclone-reopen" onClick={() => void openFeralBatch()}>
          批量 MD5：查看进度或结果
        </button>
      )}
      {rcloneJob && rcloneOpen && (
        <RcloneProgressDialog job={rcloneJob} side={side} onClose={() => {
          setRcloneOpen(false)
          if (rcloneJob.state !== 'running') setRcloneJob(null)
        }} />
      )}
      {rcloneJob && !rcloneOpen && (
        <button className="panel-busy rclone-reopen" onClick={() => setRcloneOpen(true)}>
          rclone：{rcloneJob.state === 'running' ? '查看传输进度' : rcloneJob.state === 'done' ? '查看完成结果' : '查看失败详情'}
        </button>
      )}
      {deleteJob && deleteOpen && (
        <DeleteProgressDialog job={deleteJob} side={side} onClose={() => {
          setDeleteOpen(false)
          if (!deleteJob.running) setDeleteJob(null)
        }} />
      )}
      {deleteJob && !deleteOpen && (
        <button className="panel-busy rclone-reopen" onClick={() => setDeleteOpen(true)}>
          删除：{deleteJob.running ? '查看删除进度' : deleteJob.error ? '查看失败详情' : '查看完成结果'}
          （{deleteJob.done}/{deleteJob.names.length}）
        </button>
      )}
      {reuseMdOpen && (
        <ReuseMd5Dialog onClose={() => setReuseMdOpen(false)} onConfirm={(v) => void doReuseByMd5(v)} />
      )}
      {linkDialog && (
        <div className="modal-overlay" onMouseDown={() => setLinkDialog(null)}>
          <div className="modal modal-wide" onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-title">{linkDialog.shareTitle ?? '文件直链'}</div>
            <label className="modal-label">
              {linkDialog.copied ? '已复制到剪贴板' : '直链如下（点击「复制」或选中后手动复制）'}
            </label>
            <div className="modal-input-row">
              <input
                className="modal-input"
                readOnly
                value={linkDialog.url}
                onFocus={(e) => e.currentTarget.select()}
              />
              <button className="btn btn-primary" onClick={() => void copyLink(linkDialog.url)}>
                复制
              </button>
            </div>
            <div className="modal-hint">
              {linkDialog.expiresAt
                ? `持有链接即可免登录下载，有效期 24 小时，到期时间：${new Date(linkDialog.expiresAt).toLocaleString()}。`
                : '直链默认为公开资源，请勿用于图床 / 软件分发等场景；有效期由 123 侧控制。'}
            </div>
            <div className="modal-actions">
              <button className="btn" onClick={() => window.open(linkDialog.url, '_blank', 'noopener,noreferrer')}>
                打开
              </button>
              <button className="btn btn-primary" onClick={() => setLinkDialog(null)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
      {md5Dialog && (
        <div className="modal-overlay" onMouseDown={() => setMd5Dialog(null)}>
          <div className="modal modal-wide" onMouseDown={(e) => e.stopPropagation()}>
            <div className="modal-title">文件 MD5</div>
            <label className="modal-label">
              {md5Dialog.name}
              {md5Dialog.copied ? '（已复制到剪贴板）' : ''}
            </label>
            <div className="modal-input-row">
              <input
                className="modal-input"
                readOnly
                value={md5Dialog.md5}
                onFocus={(e) => e.currentTarget.select()}
              />
              <button className="btn btn-primary" onClick={() => void copyMd5(md5Dialog.md5)}>
                复制
              </button>
            </div>
            <div className="modal-hint">文件容量：{fmtSize(md5Dialog.size)}</div>
            <div className="modal-hint">
              该 MD5 由源服务器上的 md5sum 计算得到，可直接用于 123 秒传（对侧选中 123 挂载后点「上传」）。
            </div>
            <div className="modal-actions">
              <button
                className="btn btn-primary"
                disabled={!otherPanel.storage || reuseBlocked}
                title={reuseTitle || (otherPanel.storage ? '' : '对侧面板未选择存储')}
                onClick={() => void doReuseFromDialog()}
              >
                上传
              </button>
              <button className="btn btn-primary" onClick={() => setMd5Dialog(null)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
      {uploadState && (
        <div className="upload-panel">
          <div className="upload-head">
            <span className="upload-head-left">
              <span className="upload-title">
                {uploadState.finished
                  ? uploadState.cancelled
                    ? '已取消上传'
                    : '上传完成'
                  : uploadState.fileCount > 1
                    ? `上传中 ${uploadState.fileIndex}/${uploadState.fileCount}`
                    : '上传中'}
              </span>
              {!uploadState.finished && (
                <span className="upload-speed">{fmtSpeed(uploadState.speed)}</span>
              )}
            </span>
            {!uploadState.finished ? (
              <button className="btn upload-cancel" onClick={cancelUpload}>
                取消
              </button>
            ) : (
              <button className="btn" onClick={() => setUploadState(null)}>
                关闭
              </button>
            )}
          </div>

          <div className="upload-line">
            <span className="upload-line-label">本批次</span>
            <div className="upload-bar">
              <i
                style={{
                  width: `${
                    uploadState.totalBytes
                      ? (uploadState.sentBytes / uploadState.totalBytes) * 100
                      : 0
                  }%`,
                }}
              />
            </div>
            <span className="upload-line-meta">
              {fmtSize(uploadState.sentBytes)} / {fmtSize(uploadState.totalBytes)}
            </span>
          </div>

          <div className="upload-line">
            <span className="upload-line-label">当前文件</span>
            <div className="upload-bar">
              <i
                style={{
                  width: `${
                    uploadState.currentTotal
                      ? (uploadState.currentLoaded / uploadState.currentTotal) * 100
                      : 0
                  }%`,
                }}
              />
            </div>
            <span className="upload-line-meta">
              {fmtSize(uploadState.currentLoaded)} / {fmtSize(uploadState.currentTotal)}
            </span>
          </div>

          <div className="upload-name" title={uploadState.currentName}>
            {uploadState.currentName}
          </div>
        </div>
      )}
      {error && (
        <div className="panel-error" onClick={() => setError(null)}>
          {error}
          <span className="err-close">✕</span>
        </div>
      )}
    </section>
  )
}
