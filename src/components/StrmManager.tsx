import { useEffect, useMemo, useRef, useState } from 'react'
import {
  useAdminStoragesQuery,
  useGenerateStrmMutation,
  useGetStoragesQuery,
  useLazyGetStrmJobQuery,
  useListFilesQuery,
  useScanStrmMutation,
} from '../features/fs/api'
import type { StrmJob, StrmSource } from '../types'
import { basename, joinPath, relativeSegments, storageRootOf } from '../utils/path'

function extractError(e: unknown): string {
  const err = e as { data?: { message?: string }; error?: string; message?: string }
  return err?.data?.message || err?.error || err?.message || '请求失败'
}

function fmtSize(n: number): string {
  if (!n) return '-'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`
}

const isVideoName = (name: string): boolean => {
  const i = name.lastIndexOf('.')
  if (i < 0) return false
  return [
    '.mkv', '.mp4', '.ts', '.avi', '.mov', '.wmv', '.flv', '.m4v',
    '.webm', '.mpg', '.mpeg', '.rmvb', '.rm', '.iso',
  ].includes(name.slice(i).toLowerCase())
}

export default function StrmManager() {
  const { data: storagesData } = useGetStoragesQuery()
  const storages = useMemo(() => storagesData?.storages ?? [], [storagesData])
  const { data: adminStoragesData } = useAdminStoragesQuery()
  const records = useMemo(() => adminStoragesData?.data?.content ?? [], [adminStoragesData])
  const driverOf = (mountPath: string) => records.find((s) => s.mount_path === mountPath)?.driver

  // 源侧：优先列出「123 Open」挂载作为浏览根
  const pan123Mounts = useMemo(
    () => storages.filter((s) => driverOf(s.path) === '123 Open'),
    [storages, records],
  )
  const srcChoices = pan123Mounts.length ? pan123Mounts : storages

  const [srcStorage, setSrcStorage] = useState('')
  const [srcPath, setSrcPath] = useState('')
  const [sources, setSources] = useState<StrmSource[]>([])
  // 目标侧：浏览某挂载的下层目录，选中多个目标目录
  const [dstStorage, setDstStorage] = useState('')
  const [dstPath, setDstPath] = useState('')
  const [targets, setTargets] = useState<string[]>([])

  const [jobId, setJobId] = useState<string | null>(null)
  const [job, setJob] = useState<StrmJob | null>(null)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [scanning, setScanning] = useState(false)
  // 目录源下递归统计到的视频文件数（key = 目录路径）
  const [dirCounts, setDirCounts] = useState<Record<string, number>>({})
  const timerRef = useRef<number | null>(null)

  const [scanStrm] = useScanStrmMutation()
  const [generateStrm, { isLoading: generating }] = useGenerateStrmMutation()
  const [getStrmJob] = useLazyGetStrmJobQuery()

  // 默认选中第一个 123 挂载
  useEffect(() => {
    if (!srcStorage && srcChoices.length) {
      setSrcStorage(srcChoices[0].name)
      setSrcPath(srcChoices[0].path)
    }
  }, [srcChoices, srcStorage])

  // 目标侧默认选中第一个挂载
  useEffect(() => {
    if (!dstStorage && storages.length) {
      setDstStorage(storages[0].name)
      setDstPath(storages[0].path)
    }
  }, [storages, dstStorage])

  const listQuery = useListFilesQuery({ path: srcPath || '/' }, { skip: !srcPath })
  const items = useMemo(() => {
    const content = listQuery.data?.data?.content ?? []
    return [...content]
      .filter((i) => !i.name.startsWith('.'))
      .sort((a, b) => (a.is_dir === b.is_dir ? a.name.localeCompare(b.name, 'zh') : a.is_dir ? -1 : 1))
  }, [listQuery.data])

  const dstListQuery = useListFilesQuery({ path: dstPath || '/' }, { skip: !dstPath })
  const dstItems = useMemo(() => {
    const content = dstListQuery.data?.data?.content ?? []
    return [...content]
      .filter((i) => !i.name.startsWith('.'))
      .sort((a, b) => (a.is_dir === b.is_dir ? a.name.localeCompare(b.name, 'zh') : a.is_dir ? -1 : 1))
  }, [dstListQuery.data])

  // 生成任务完成后级联刷新：先刷新右侧目标面板，再刷新左侧源面板
  const listRefetchRef = useRef(listQuery.refetch)
  listRefetchRef.current = listQuery.refetch
  const dstListRefetchRef = useRef(dstListQuery.refetch)
  dstListRefetchRef.current = dstListQuery.refetch

  const root = storageRootOf(srcStorage)
  const crumbs = relativeSegments(srcPath, srcStorage)
  const canGoUp = srcPath !== root

  const dstRoot = storageRootOf(dstStorage)
  const dstCrumbs = relativeSegments(dstPath, dstStorage)
  const canDstUp = dstPath !== dstRoot

  // ---- 轮询任务 ----
  useEffect(() => {
    if (!jobId) return
    const poll = async () => {
      try {
        const r = await getStrmJob(jobId).unwrap()
        const j = r.data as StrmJob | undefined
        if (!j) return
        setJob(j)
        if (j.state !== 'running') {
          if (timerRef.current) window.clearInterval(timerRef.current)
          timerRef.current = null
          setNotice({ kind: j.state === 'error' ? 'err' : 'ok', text: j.message })
          // 生成完成：先刷新右侧目标面板，其刷新后再刷新左侧源面板
          void (async () => {
            await dstListRefetchRef.current()
            await listRefetchRef.current()
          })()
        }
      } catch {
        /* 忽略单次轮询失败 */
      }
    }
    void poll()
    timerRef.current = window.setInterval(poll, 1000)
    return () => {
      if (timerRef.current) window.clearInterval(timerRef.current)
      timerRef.current = null
    }
  }, [jobId, getStrmJob])

  const switchSource = (name: string) => {
    const s = srcChoices.find((x) => x.name === name)
    setSrcStorage(name)
    setSrcPath(s ? s.path : storageRootOf(name))
  }

  const isSelected = (p: string) => sources.some((s) => s.path === p)

  // 目录源：递归统计其下视频文件数（目录源等价于「目录下所有视频文件」）
  const countDir = async (path: string) => {
    try {
      const r = await scanStrm({ dir: path }).unwrap()
      setDirCounts((prev) => ({ ...prev, [path]: r.data?.total ?? 0 }))
    } catch {
      setDirCounts((prev) => ({ ...prev, [path]: 0 }))
    }
  }

  const toggleSource = (path: string, isDir: boolean) => {
    const exists = sources.some((s) => s.path === path)
    setSources((prev) => (exists ? prev.filter((s) => s.path !== path) : [...prev, { path, isDir }]))
    if (!exists && isDir) {
      void countDir(path)
    } else if (exists) {
      setDirCounts((prev) => {
        const next = { ...prev }
        delete next[path]
        return next
      })
    }
  }

  const switchDst = (name: string) => {
    setDstStorage(name)
    setDstPath(storageRootOf(name))
  }

  const isTarget = (p: string) => targets.includes(p)

  const toggleTarget = (path: string) => {
    setTargets((prev) => (prev.includes(path) ? prev.filter((x) => x !== path) : [...prev, path]))
  }

  // 目标目录即用户选中的多个路径
  const dstDirs = targets

  // 实际写入路径预览：目录源会在目标下新建同名子目录；单文件源直接写入目标目录
  const writePreview = useMemo(() => {
    const dirNames = sources.filter((s) => s.isDir).map((s) => basename(s.path))
    const hasFile = sources.some((s) => !s.isDir)
    const out: string[] = []
    for (const dst of targets) {
      for (const name of dirNames) out.push(joinPath(dst, name))
      if (hasFile) out.push(dst)
    }
    return out
  }, [sources, targets])

  // 预估视频文件总数：目录源用递归统计值，单文件源按 1 计
  const srcVideoCount = useMemo(
    () =>
      sources.reduce(
        (acc, s) => acc + (s.isDir ? dirCounts[s.path] ?? 0 : isVideoName(s.path) ? 1 : 0),
        0,
      ),
    [sources, dirCounts],
  )
  // 目录源还在统计中（尚无结果）
  const countPending = sources.some((s) => s.isDir && dirCounts[s.path] === undefined)

  const doScan = async () => {
    if (!srcPath) return
    setScanning(true)
    setNotice(null)
    try {
      const r = await scanStrm({ dir: srcPath }).unwrap()
      const total = r.data?.total ?? 0
      setNotice({ kind: 'ok', text: `扫描完成：当前目录递归共 ${total} 个视频文件` })
    } catch (e) {
      setNotice({ kind: 'err', text: extractError(e) })
    } finally {
      setScanning(false)
    }
  }

  const doGenerate = async () => {
    if (!sources.length) {
      setNotice({ kind: 'err', text: '请先选择源目录或文件' })
      return
    }
    if (!dstDirs.length) {
      setNotice({ kind: 'err', text: '请至少选择一个目标挂载' })
      return
    }
    setNotice(null)
    setJob(null)
    try {
      const r = await generateStrm({ sources, dstDirs }).unwrap()
      const id = r.data?.jobId
      if (id) setJobId(id)
    } catch (e) {
      setNotice({ kind: 'err', text: extractError(e) })
    }
  }

  const pct = job && job.total ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0

  const phaseLabel: Record<StrmJob['phase'], string> = {
    scan: '扫描中',
    generate: '生成中',
    done: '已完成',
  }

  return (
    <div className="strm-view">
      <div className="strm-header">
        <h2 className="strm-title">123盘 strm 管理系统</h2>
        <span className="strm-hint">
          选择 123 云盘源目录或文件，生成 .strm 后上传到目标挂载（可多选）。STRM 保存按文件 ID 签名的固定播放地址。
        </span>
      </div>

      <div className="strm-cols">
        {/* 源侧 */}
        <section className="pansou-section strm-col">
          <div className="strm-col-head">
            <span>① 源（123 Open 挂载）</span>
            <select
              className="pansou-select"
              value={srcStorage}
              onChange={(e) => switchSource(e.target.value)}
            >
              {srcChoices.map((s) => (
                <option key={s.path} value={s.name}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>

          {!pan123Mounts.length && storages.length > 0 && (
            <div className="pansou-notice">未识别到「123 Open」挂载，已回退列出全部挂载。</div>
          )}

          <div className="strm-crumbs">
            <span className="strm-crumb" onClick={() => setSrcPath(root)}>
              {srcStorage || '根'}
            </span>
            {crumbs.map((c, i) => {
              const p = joinPath(root, crumbs.slice(0, i + 1).join('/'))
              return (
                <span key={p}>
                  <span className="strm-crumb-sep">/</span>
                  <span className="strm-crumb" onClick={() => setSrcPath(p)}>
                    {c}
                  </span>
                </span>
              )
            })}
            <button
              className="strm-mini-btn"
              disabled={!canGoUp}
              onClick={() => setSrcPath(srcPath.replace(/\/[^/]+$/, '') || root)}
            >
              返回上级
            </button>
            <button className="strm-mini-btn" disabled={scanning} onClick={doScan}>
              {scanning ? '扫描…' : '扫描预览'}
            </button>
          </div>

          <div className="pansou-list-scroll strm-browse">
            {listQuery.isFetching && <div className="pansou-empty">加载中…</div>}
            {!listQuery.isFetching && !items.length && <div className="pansou-empty">空目录</div>}
            {items.map((it) => {
              const p = joinPath(srcPath, it.name)
              const checked = isSelected(p)
              const video = !it.is_dir && isVideoName(it.name)
              const disabled = !it.is_dir && !video
              return (
                <div className={`strm-row${checked ? ' strm-row-on' : ''}`} key={p}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled}
                    title={disabled ? '仅视频文件可生成 strm' : ''}
                    onChange={() => toggleSource(p, it.is_dir)}
                  />
                  <span className="strm-row-icon">{it.is_dir ? '📁' : '🎬'}</span>
                  {it.is_dir ? (
                    <span
                      className="strm-row-name strm-row-link"
                      title={it.name}
                      onClick={() => setSrcPath(p)}
                    >
                      {it.name}
                    </span>
                  ) : (
                    <span className="strm-row-name" title={it.name}>
                      {it.name}
                    </span>
                  )}
                  <span className="strm-row-meta">{it.is_dir ? '目录' : fmtSize(it.size)}</span>
                </div>
              )
            })}
          </div>

          <div className="strm-selected">
            <div className="strm-selected-head">
              已选源（{sources.length}）
              {sources.length > 0 && (
                <button
                  className="strm-mini-btn"
                  onClick={() => {
                    setSources([])
                    setDirCounts({})
                  }}
                >
                  清空
                </button>
              )}
            </div>
            <div className="pansou-chips">
              {sources.map((s) => (
                <span className="chip chip-active strm-chip" key={s.path} title={s.path}>
                  {s.isDir ? '📁 ' : '🎬 '}
                  {basename(s.path)}
                  {s.isDir && (
                    <span className="strm-chip-count">
                      {dirCounts[s.path] === undefined ? '统计中…' : `${dirCounts[s.path]} 个视频`}
                    </span>
                  )}
                  <span className="strm-chip-x" onClick={() => toggleSource(s.path, s.isDir)}>
                    ✕
                  </span>
                </span>
              ))}
              {!sources.length && <span className="pansou-hint">在上方勾选目录（递归）或单个视频文件</span>}
            </div>
          </div>
        </section>

        {/* 目标侧 */}
        <section className="pansou-section strm-col">
          <div className="strm-col-head">
            <span>② 目标目录（可多选）</span>
            <select
              className="pansou-select"
              value={dstStorage}
              onChange={(e) => switchDst(e.target.value)}
            >
              {storages.map((s) => (
                <option key={s.path} value={s.name}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>

          <div className="strm-crumbs">
            <span className="strm-crumb" onClick={() => setDstPath(dstRoot)}>
              {dstStorage || '根'}
            </span>
            {dstCrumbs.map((c, i) => {
              const p = joinPath(dstRoot, dstCrumbs.slice(0, i + 1).join('/'))
              return (
                <span key={p}>
                  <span className="strm-crumb-sep">/</span>
                  <span className="strm-crumb" onClick={() => setDstPath(p)}>
                    {c}
                  </span>
                </span>
              )
            })}
            <button
              className="strm-mini-btn"
              disabled={!canDstUp}
              onClick={() => setDstPath(dstPath.replace(/\/[^/]+$/, '') || dstRoot)}
            >
              返回上级
            </button>
            <button className="strm-mini-btn" onClick={() => toggleTarget(dstPath)}>
              {isTarget(dstPath) ? '✕ 取消当前目录' : '＋ 选为当前目录'}
            </button>
          </div>

          <div className="pansou-list-scroll strm-browse">
            {dstListQuery.isFetching && <div className="pansou-empty">加载中…</div>}
            {!dstListQuery.isFetching && !dstItems.length && <div className="pansou-empty">空目录</div>}
            {dstItems.map((it) => {
              const p = joinPath(dstPath, it.name)
              if (!it.is_dir) {
                return (
                  <div className="strm-row" key={p}>
                    <input type="checkbox" disabled title="仅目录可设为上传目标" />
                    <span className="strm-row-icon">{isVideoName(it.name) ? '🎬' : '📄'}</span>
                    <span className="strm-row-name" title={it.name}>
                      {it.name}
                    </span>
                    <span className="strm-row-meta">{fmtSize(it.size)}</span>
                  </div>
                )
              }
              const checked = isTarget(p)
              return (
                <div className={`strm-row${checked ? ' strm-row-on' : ''}`} key={p}>
                  <input type="checkbox" checked={checked} onChange={() => toggleTarget(p)} />
                  <span className="strm-row-icon">📁</span>
                  <span className="strm-row-name strm-row-link" onClick={() => setDstPath(p)}>
                    {it.name}
                  </span>
                  <span className="strm-row-meta">目录</span>
                </div>
              )
            })}
          </div>

          <div className="strm-selected">
            <div className="strm-selected-head">
              已选目标（{targets.length}）
              {targets.length > 0 && (
                <button className="strm-mini-btn" onClick={() => setTargets([])}>
                  清空
                </button>
              )}
            </div>
            <div className="pansou-chips">
              {targets.map((p) => (
                <span className="chip chip-active strm-chip" key={p} title={p}>
                  📁 {p}
                  <span className="strm-chip-x" onClick={() => toggleTarget(p)}>
                    ✕
                  </span>
                </span>
              ))}
              {!targets.length && (
                <span className="pansou-hint">
                  点击目录名进入下层，勾选子目录；或用「选为当前目录」选定所在目录
                </span>
              )}
            </div>
          </div>

          <div className="strm-summary">
            <div>
              源：<b>{sources.length}</b> 项 · 共约 <b>{srcVideoCount}</b> 个视频文件
              {countPending ? '（统计中…）' : ''}
            </div>
            <div>
              目标：<b>{targets.length}</b> 个
            </div>
            <div className="strm-summary-dir">将写入：{writePreview.join('、') || '（未选择）'}</div>
          </div>

          <div className="pansou-actions">
            <button className="btn btn-primary" disabled={generating} onClick={doGenerate}>
              {generating ? '提交中…' : '开始生成 strm'}
            </button>
          </div>

          {notice && (
            <div className={`pansou-msg${notice.kind === 'err' ? '' : ' pansou-msg-ok'}`}>{notice.text}</div>
          )}

          {job && (
            <div className="strm-job">
              <div className="strm-job-head">
                <span>{phaseLabel[job.phase] ?? job.phase}</span>
                <span>
                  {job.done}/{job.total}
                </span>
              </div>
              <div className="strm-bar">
                <div className="strm-bar-fill" style={{ width: `${pct}%` }} />
              </div>
              <div className="strm-job-msg">{job.message}</div>
              {job.state === 'done' && (
                <div className="strm-job-ok">
                  成功 {job.created}/{job.total}
                  {job.errors.length ? `，失败 ${job.errors.length}` : ''}
                </div>
              )}
              {job.errors.length > 0 && (
                <div className="pansou-list-scroll strm-errors">
                  {job.errors.map((e, i) => (
                    <div className="pansou-result-row" key={i}>
                      <span className="pansou-result-name" title={e.name}>
                        {e.name}
                      </span>
                      <span className="pansou-result-msg err">{e.message}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
