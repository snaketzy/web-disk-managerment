export type Side = 'left' | 'right'

export interface FsItem {
  name: string
  size: number
  is_dir: boolean
  modified: string
  sign?: string
  type?: number
}

export interface FsListData {
  content: FsItem[] | null
  total: number
}

export interface FsListResponse {
  code: number
  message: string
  data?: FsListData
}

export interface FsGetResponse {
  code: number
  message: string
  data?: {
    name: string
    raw_url: string
    is_dir: boolean
  }
}

export interface StorageItem {
  name: string
  path: string
}

export interface OpResult {
  code: number
  message: string
}

/** 123 秒传（远程源文件）的后台任务状态 */
export interface ReuseJob {
  state: 'running' | 'done' | 'error'
  /** 当前阶段：准备 / 读取源文件算 MD5 / 提交 123 / 结束 */
  phase?: 'prepare' | 'md5' | 'submit' | 'done'
  progress: number
  message: string
  /** 已读取字节（「读取源文件算 MD5」阶段用） */
  readBytes?: number
  /** 源文件总字节 */
  totalBytes?: number
  result: { reuse: boolean; fileId?: number; message?: string } | null
}

/** feral → R2 用 rclone 直传的后台任务状态 */
export interface RcloneJob {
  state: 'running' | 'done' | 'error'
  mode: 'copy' | 'move'
  progress: number
  done: number
  total: number
  message: string
  error: string
  /** 已处理字节，包括由 rclone 确认为无须重传的文件。 */
  processedBytes?: number
  totalBytes?: number | null
  currentItem?: string | null
  /** 当前并行文件的合计速率，单位为字节/秒。 */
  speedBps?: number | null
  files?: { name: string; bytes: number; totalBytes: number | null; speedBps?: number | null }[]
}

/** 移动/复制的后端异步任务状态 */
export interface FsTransferJob {
  state: 'running' | 'done' | 'error' | 'canceled'
  mode: 'copy' | 'move'
  message: string
  route?: 'hk' | 'dmit'
  processedBytes?: number
  totalBytes?: number | null
  published?: boolean
  cancelable?: boolean
  undeleted?: string[]
  /** OpenList 侧创建的异步任务数量（0 表示同步完成） */
  taskCount: number
  result: { code?: number; message?: string; data?: { message?: string; tasks?: TaskInfo[] } } | null
}

export interface StorageRecord {
  id: number
  mount_path: string
  order: number
  driver: string
  cache_expiration: number
  status: string
  addition: string
  remark: string
  [key: string]: unknown
}

export interface DriverField {
  name: string
  type: string
  default?: unknown
  options?: string
  required?: boolean
  help?: string
  group?: string
  label?: string
}

export interface DriverInfo {
  common: DriverField[]
  additional: DriverField[]
}

/** OpenList 异步任务（复制 / 移动 / 上传等），state 取值见 TaskState */
export interface TaskInfo {
  id: string
  name: string
  creator: string
  creator_role: number
  state: number
  status: string
  progress: number
  start_time: string | null
  end_time: string | null
  total_bytes: number
  error: string
}

export type TaskKind = 'copy' | 'move'

/** 与 OpenList 内部 tache.State 一一对应 */
export const TaskState = {
  Pending: 0,
  Running: 1,
  Succeeded: 2,
  Canceling: 3,
  Canceled: 4,
  Errored: 5,
  Failing: 6,
  Failed: 7,
  WaitingRetry: 8,
  BeforeRetry: 9,
} as const

/** 可取消的状态：尚未结束、且不是正在结束中 */
export const CANCELABLE_STATES: number[] = [
  TaskState.Pending,
  TaskState.Running,
  TaskState.Errored,
  TaskState.WaitingRetry,
  TaskState.BeforeRetry,
]

// ---- PanSou 资源追新 --------------------------------------------------------

/** 盘搜（PanSou）服务连接配置 */
export interface PansouSettings {
  url: string
  token: string
  username: string
  password: string
  enabled: boolean
}

export interface PansouState {
  running: boolean
  current: string | null
  lastResult: { added?: number; total?: number; error?: string } | null
}

export interface PansouSettingsResponse {
  code: number
  message: string
  data?: {
    settings: PansouSettings
    /** 云端类型映射：cloud code -> 中文名 */
    cloudTypes: Record<string, string>
    /** 搜索来源映射：source code -> 中文名 */
    sources: Record<string, string>
    state: { running: boolean; current: string | null }
  }
}

/** 搜索结果 / 资源索引里的单条网盘资源 */
export interface PansouResourceItem {
  cloud: string
  title: string
  url: string
  password: string
  source: string
  published: string
}

export interface PansouSearchResult {
  total: number
  resources: PansouResourceItem[]
}

/** 订阅作品 */
export interface PansouSubscription {
  id: string
  title: string
  query: string
  source: string
  cloudTypes: string[]
  include: string[]
  exclude: string[]
  enabled: boolean
  intervalMinutes: number
  lastRun: string
  lastStatus: string
  lastCount: number
}

/** 订阅资源状态：未读 / 已读 / 已忽略 */
export type PansouResourceStatus = 'new' | 'seen' | 'ignored'

/** 资源索引中的一条记录 */
export interface PansouResource {
  id: string
  subscriptionId: string
  subscriptionTitle: string
  cloud: string
  title: string
  url: string
  password: string
  source: string
  published: string
  status: PansouResourceStatus
  firstSeen: number
  updated: number
}

// ---- 123 云盘转存（分享 → 秒传） --------------------------------------------

/** 123 分享内的一个条目（文件或目录） */
export interface Pan123ShareFile {
  fileId: number
  name: string
  isDir: boolean
  size: number
  /** Etag，即 MD5；目录为空 */
  md5: string
  parentFileId?: number
}

/** 123 分享解析结果 */
export interface Pan123ShareData {
  shareKey: string
  shareName: string
  parentFileId: number
  files: Pan123ShareFile[]
}

/** 单个文件的转存结果 */
export interface Pan123TransferItemResult {
  name: string
  ok: boolean
  message: string
  fileId?: number
}

// ---- 123 盘 strm 管理系统 ---------------------------------------------------

/** 生成 strm 的源：可以是目录（递归镜像）或单个文件 */
export interface StrmSource {
  path: string
  isDir: boolean
}

/** 扫描预览里的一个视频文件 */
export interface StrmScanFile {
  path: string
  name: string
  size: number
}

export interface StrmScanData {
  total: number
  files: StrmScanFile[]
}

/** strm 生成任务状态 */
export interface StrmJob {
  state: 'running' | 'done' | 'error'
  /** 当前阶段：扫描 / 生成 / 结束 */
  phase: 'scan' | 'generate' | 'done'
  done: number
  total: number
  /** 成功写入的 strm 数量 */
  created: number
  message: string
  errors: { name: string; message: string }[]
}

// ---- Emby 控制面板 ---------------------------------------------------------

/** Emby 媒体库 */
export interface EmbyLibrary {
  name: string
  itemId: string
  collectionType: string
  /** 该媒体库包含的目录路径 */
  paths: string[]
}

/** Emby 服务器信息 */
export interface EmbyInfo {
  public: {
    ServerName?: string
    Version?: string
    Id?: string
    OperatingSystem?: string
    [key: string]: unknown
  }
  detail: Record<string, unknown> | null
}

/** 系统层某个服务（rclone / systemd）的状态 */
export interface EmbyServiceStatus {
  name: string
  active: string
  sub: string
  since: string
}

/** 系统层某个挂载点的状态 */
export interface EmbyMountStatus {
  target: string
  source: string
  mounted: boolean
}

/** Emby 容器状态 */
export interface EmbyContainerStatus {
  name: string
  status: string
  startedAt: string
}

/** Emby 系统层整体状态 */
export interface EmbySystemStatus {
  services: EmbyServiceStatus[]
  containers: EmbyContainerStatus[]
  /** 主容器（运行中优先），兼容旧字段 */
  container: EmbyContainerStatus | null
  mounts: EmbyMountStatus[]
  sshExit?: number
  stderr?: string
}
