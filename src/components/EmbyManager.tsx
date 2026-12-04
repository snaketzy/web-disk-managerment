import { useState } from 'react'
import {
  useAddEmbyLibraryPathMutation,
  useCreateEmbyLibraryMutation,
  useDeleteEmbyLibraryMutation,
  useEmbyConfigQuery,
  useEmbyInfoQuery,
  useEmbyLibrariesQuery,
  useEmbySystemStatusQuery,
  useRefreshEmbyMutation,
  useRemoveEmbyLibraryPathMutation,
  useRestartEmbyServiceMutation,
} from '../features/fs/api'
import type { EmbyLibrary } from '../types'

function extractError(e: unknown): string {
  const err = e as { data?: { message?: string }; error?: string; message?: string }
  return err?.data?.message || err?.error || err?.message || '请求失败'
}

const COLLECTION_TYPES: { value: string; label: string }[] = [
  { value: 'movies', label: '电影' },
  { value: 'tvshows', label: '电视节目' },
  { value: 'music', label: '音乐' },
  { value: 'musicvideos', label: '音乐视频' },
  { value: 'homevideos', label: '家庭视频' },
  { value: 'boxsets', label: '合集' },
  { value: 'books', label: '图书' },
  { value: 'photos', label: '照片' },
  { value: 'mixed', label: '混合内容' },
]

const typeLabel = (t: string) => COLLECTION_TYPES.find((x) => x.value === t)?.label || t || '未指定'

export default function EmbyManager() {
  const { data: config } = useEmbyConfigQuery()
  const { data: infoData, isFetching: infoFetching } = useEmbyInfoQuery()
  const { data: libData, isFetching: libFetching } = useEmbyLibrariesQuery()
  const { data: sysData, isFetching: sysFetching, refetch: refetchSys } = useEmbySystemStatusQuery()

  const [createLibrary, { isLoading: creating }] = useCreateEmbyLibraryMutation()
  const [deleteLibrary] = useDeleteEmbyLibraryMutation()
  const [addPath] = useAddEmbyLibraryPathMutation()
  const [removePath] = useRemoveEmbyLibraryPathMutation()
  const [refreshEmby, { isLoading: refreshing }] = useRefreshEmbyMutation()
  const [restartService] = useRestartEmbyServiceMutation()

  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)

  // 新建媒体库表单
  const [newName, setNewName] = useState('')
  const [newType, setNewType] = useState('movies')
  const [newPaths, setNewPaths] = useState('')

  // 每个媒体库的「待添加目录」输入（key = 库名）
  const [pathInputs, setPathInputs] = useState<Record<string, string>>({})

  const libraries = libData?.data ?? []
  const sys = sysData?.data
  const info = infoData?.data

  const run = async (fn: () => Promise<{ message?: string }>, okText: string) => {
    setNotice(null)
    try {
      const r = await fn()
      setNotice({ kind: 'ok', text: r?.message || okText })
    } catch (e) {
      setNotice({ kind: 'err', text: extractError(e) })
    }
  }

  const doCreate = () => {
    const name = newName.trim()
    if (!name) {
      setNotice({ kind: 'err', text: '请填写媒体库名称' })
      return
    }
    const paths = newPaths
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean)
    void run(async () => {
      const r = await createLibrary({ name, collectionType: newType, paths }).unwrap()
      setNewName('')
      setNewPaths('')
      return r
    }, '已创建媒体库')
  }

  const doAddPath = (lib: EmbyLibrary) => {
    const p = (pathInputs[lib.name] || '').trim()
    if (!p) {
      setNotice({ kind: 'err', text: '请填写要添加的目录路径' })
      return
    }
    void run(async () => {
      const r = await addPath({ name: lib.name, path: p }).unwrap()
      setPathInputs((prev) => ({ ...prev, [lib.name]: '' }))
      return r
    }, '已添加目录')
  }

  const doRefresh = (itemId?: string) =>
    void run(() => refreshEmby(itemId ? { itemId } : {}).unwrap(), itemId ? '已触发该媒体库刷新' : '已触发全部媒体库刷新')

  const doRestart = (target: string) => {
    if (!window.confirm(`确认重启 ${target} ？`)) return
    void run(() => restartService(target).unwrap(), `已重启 ${target}`)
  }

  return (
    <div className="strm-view">
      <div className="strm-header">
        <h2 className="strm-title">Emby 控制面板</h2>
        <span className="strm-hint">
          管理 VPS 上的 Emby 服务器：列出/查看媒体库、刷新扫描、新建/删除媒体库、增删媒体库目录；下方展示系统层 rclone 挂载与服务状态，支持重启。
        </span>
      </div>

      {/* 服务器信息 */}
      <section className="strm-col emby-section">
        <div className="emby-srv">
          <span className="emby-srv-item">
            <b>服务器</b>
            {infoFetching && !info ? '加载中…' : info?.public?.ServerName || '未知'}
          </span>
          <span className="emby-srv-item">
            <b>版本</b>
            {info?.public?.Version || '-'}
          </span>
          <span className="emby-srv-item">
            <b>地址</b>
            {config?.url || '-'}
          </span>
          <span className="emby-srv-item">
            <b>API Key</b>
            {config ? (config.hasKey ? '已配置' : '未配置') : '-'}
          </span>
          <span className="emby-srv-item">
            <b>SSH</b>
            {config ? (config.hasSsh ? '已配置' : '未配置') : '-'}
          </span>
          <span className="emby-srv-actions">
            <button className="strm-mini-btn" disabled={refreshing} onClick={() => doRefresh()}>
              {refreshing ? '刷新中…' : '刷新全部媒体库'}
            </button>
            <button className="strm-mini-btn" disabled={libFetching} onClick={() => void refetchSys()}>
              刷新状态
            </button>
          </span>
        </div>
      </section>

      {notice && (
        <div className={`pansou-msg${notice.kind === 'err' ? '' : ' pansou-msg-ok'}`}>{notice.text}</div>
      )}

      <div className="strm-cols">
        {/* 媒体库列表 */}
        <section className="strm-col emby-section">
          <div className="strm-col-head">
            <span>媒体库（{libraries.length}）</span>
          </div>

          {libFetching && !libraries.length && <div className="pansou-empty">加载中…</div>}
          {!libFetching && !libraries.length && <div className="pansou-empty">暂无媒体库</div>}

          {libraries.map((lib) => (
            <div className="emby-lib" key={lib.itemId || lib.name}>
              <div className="emby-lib-head">
                <span className="emby-lib-name">{lib.name}</span>
                <span className="emby-lib-type">{typeLabel(lib.collectionType)}</span>
                <span className="emby-lib-id">#{lib.itemId}</span>
                <span className="emby-lib-actions">
                  <button className="strm-mini-btn" disabled={refreshing} onClick={() => doRefresh(lib.itemId)}>
                    刷新
                  </button>
                  <button
                    className="strm-mini-btn emby-danger"
                    onClick={() =>
                      window.confirm(`确认删除媒体库「${lib.name}」？（不会删除磁盘文件）`) &&
                      void run(() => deleteLibrary(lib.name).unwrap(), '已删除媒体库')
                    }
                  >
                    删除
                  </button>
                </span>
              </div>

              <div className="emby-paths">
                {lib.paths.length ? (
                  lib.paths.map((p) => (
                    <span className="chip chip-active strm-chip" key={p} title={p}>
                      📁 {p}
                      <span
                        className="strm-chip-x"
                        title="移除该目录"
                        onClick={() =>
                          window.confirm(`从「${lib.name}」移除目录 ${p} ？`) &&
                          void run(() => removePath({ name: lib.name, path: p }).unwrap(), '已移除目录')
                        }
                      >
                        ✕
                      </span>
                    </span>
                  ))
                ) : (
                  <span className="pansou-hint">（无目录）</span>
                )}
              </div>

              <div className="emby-addpath">
                <input
                  className="pansou-input"
                  placeholder="添加目录，如 /media/cos-emby"
                  value={pathInputs[lib.name] || ''}
                  onChange={(e) => setPathInputs((prev) => ({ ...prev, [lib.name]: e.target.value }))}
                  onKeyDown={(e) => e.key === 'Enter' && doAddPath(lib)}
                />
                <button className="strm-mini-btn" onClick={() => doAddPath(lib)}>
                  ＋ 添加目录
                </button>
              </div>
            </div>
          ))}
        </section>

        {/* 新建媒体库 + 系统层状态 */}
        <section className="strm-col emby-section">
          <div className="strm-col-head">
            <span>新建媒体库</span>
          </div>
          <div className="emby-form">
            <label className="emby-form-row">
              <span>名称</span>
              <input
                className="pansou-input"
                placeholder="如 电影"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
              />
            </label>
            <label className="emby-form-row">
              <span>类型</span>
              <select className="pansou-select" value={newType} onChange={(e) => setNewType(e.target.value)}>
                {COLLECTION_TYPES.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="emby-form-row">
              <span>目录</span>
              <textarea
                className="pansou-input emby-textarea"
                placeholder="每行一个目录，如&#10;/media/cos-emby&#10;/media/emby-cdn"
                value={newPaths}
                onChange={(e) => setNewPaths(e.target.value)}
              />
            </label>
            <div className="pansou-actions">
              <button className="btn btn-primary" disabled={creating} onClick={doCreate}>
                {creating ? '创建中…' : '创建媒体库'}
              </button>
            </div>
          </div>

          <div className="strm-col-head emby-subhead">
            <span>系统层挂载 / 服务</span>
            <button className="strm-mini-btn" disabled={sysFetching} onClick={() => void refetchSys()}>
              {sysFetching ? '读取中…' : '刷新'}
            </button>
          </div>

          {sysFetching && !sys && <div className="pansou-empty">加载中…</div>}
          {sys && (
            <div className="emby-sys">
              <div className="emby-sys-block">
                <div className="emby-sys-label">挂载点</div>
                {sys.mounts.map((m) => (
                  <div className="emby-sys-row" key={m.target}>
                    <span className={`emby-dot${m.mounted ? ' emby-dot-on' : ''}`} />
                    <span className="emby-sys-name">{m.target}</span>
                    <span className="emby-sys-meta">{m.mounted ? m.source : '未挂载'}</span>
                  </div>
                ))}
              </div>

              <div className="emby-sys-block">
                <div className="emby-sys-label">服务</div>
                {sys.services.map((s) => (
                  <div className="emby-sys-row" key={s.name}>
                    <span className={`emby-dot${s.active === 'active' ? ' emby-dot-on' : ''}`} />
                    <span className="emby-sys-name">{s.name}</span>
                    <span className="emby-sys-meta">
                      {s.active}
                      {s.sub ? ` / ${s.sub}` : ''}
                    </span>
                    <button className="strm-mini-btn" onClick={() => doRestart(s.name)}>
                      重启
                    </button>
                  </div>
                ))}
                {sys.containers.map((c) => (
                  <div className="emby-sys-row" key={c.name}>
                    <span className={`emby-dot${c.status === 'running' ? ' emby-dot-on' : ''}`} />
                    <span className="emby-sys-name">docker:{c.name}</span>
                    <span className="emby-sys-meta">{c.status}</span>
                    <button className="strm-mini-btn" onClick={() => doRestart(`docker:${c.name}`)}>
                      重启
                    </button>
                  </div>
                ))}
              </div>

              {sys.stderr ? <div className="pansou-hint">stderr: {sys.stderr}</div> : null}
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
