import { createApi, fetchBaseQuery } from '@reduxjs/toolkit/query/react'
import type {
  DriverInfo,
  EmbyInfo,
  EmbyLibrary,
  EmbySystemStatus,
  FsGetResponse,
  FsListResponse,
  FsTransferJob,
  OpResult,
  PansouResource,
  PansouResourceStatus,
  PansouSearchResult,
  PansouSettings,
  PansouSettingsResponse,
  PansouState,
  PansouSubscription,
  Pan123ShareData,
  Pan123TransferItemResult,
  RcloneJob,
  ReuseJob,
  StorageItem,
  StorageRecord,
  StrmJob,
  StrmScanData,
  StrmSource,
  TaskInfo,
  TaskKind,
} from '../../types'

export type PansouHotSource =
  | 'all' | 'pan168' | 'iqiyi' | 'tencent' | 'youku' | 'bilibili' | 'maoyan' | 'baidu'

export interface PansouHotEntry {
  text: string
  rank?: number
  memberships?: { source: string; chartKey: string; chartName: string; stale?: boolean }[]
}

export interface PansouHotChart {
  key?: string
  name: string
  category?: string | null
  type?: string
  titles: string[]
  entries?: PansouHotEntry[]
}

interface PansouHotResponse {
  code: number
  message: string
  data?: {
    source: string
    sourceKey?: PansouHotSource
    collectedAt?: string | number
    stale?: boolean
    unavailableSources?: Exclude<PansouHotSource, 'all'>[]
    charts: PansouHotChart[]
  }
}

export interface FeralBatchJob {
  state: 'hashing' | 'ready' | 'uploading' | 'done' | 'error'
  dstDir: string
  names: string[]
  current: string | null
  error: string | null
  warning: string | null
  scanned: number
  hashed: number
  processed: number
  uploaded: number
  missed: number
  createdDirs: number
  issues: { path: string; kind: 'hash' | 'miss' | 'upload'; message: string }[]
}

interface StoragesResponse {
  code: number
  message: string
  storages: StorageItem[]
}

interface AdminStoragesResponse {
  code: number
  message: string
  data?: { content: StorageRecord[] }
}

interface DriverListResponse {
  code: number
  message: string
  data?: Record<string, unknown> | { name: string; label?: string }[]
}

interface DriverInfoResponse {
  code: number
  message: string
  data?: DriverInfo
}

interface Auth115QrcodeResponse {
  code: number
  message?: string
  data?: { uid: string; time: number; sign: string; source: string; imageUrl: string }
}

interface Auth115StatusResponse {
  code: number
  data?: { status: number; msg: string }
}

interface TaskListResponse {
  code: number
  message: string
  data?: TaskInfo[]
}

// OpenList 的 copy/move 为异步任务：接口立即返回创建的任务列表
interface SimpleResponse {
  code: number
  message: string
  data?: unknown
}

interface DirectLinkResponse {
  code: number
  message: string
  data?: { url: string }
}

interface PansouSimpleResponse {
  code: number
  message: string
  data?: unknown
}

interface PansouSubscriptionsResponse {
  code: number
  message: string
  data?: PansouSubscription[]
}

interface PansouResourcesResponse {
  code: number
  message: string
  data?: { content: PansouResource[]; total: number; page: number; pageSize: number }
}

interface PansouStateResponse {
  code: number
  message: string
  data?: PansouState
}

interface Pan123ShareParseResponse {
  code: number
  message: string
  data?: Pan123ShareData
}

interface Pan123TransferResponse {
  code: number
  message: string
  data?: { results: Pan123TransferItemResult[] }
}

interface Pan123ExistsResponse {
  code: number
  message: string
  data?: { results: { name: string; exists: boolean }[] }
}

interface StrmScanResponse {
  code: number
  message: string
  data?: StrmScanData
}

interface EmbyConfigResponse {
  url: string
  hasKey: boolean
  hasSsh: boolean
}

interface EmbyInfoResponse {
  code: number
  message: string
  data?: EmbyInfo
}

interface EmbyLibrariesResponse {
  code: number
  message: string
  data?: EmbyLibrary[]
}

interface EmbySystemStatusResponse {
  code: number
  message: string
  data?: EmbySystemStatus
}

export const api = createApi({
  reducerPath: 'api',
  baseQuery: fetchBaseQuery({ baseUrl: '/api' }),
  tagTypes: ['List', 'Storages', 'Tasks', 'PansouSettings', 'PansouSubs', 'PansouResources', 'Emby'],
  endpoints: (builder) => ({
    getConfig: builder.query<{ openlistUrl: string; hasToken: boolean }, void>({
      query: () => 'config',
    }),
    getStorages: builder.query<StoragesResponse, void>({
      query: () => 'storages',
      providesTags: ['Storages'],
    }),
    listFiles: builder.query<FsListResponse, { path: string; refresh?: boolean }>({
      query: ({ path, refresh }) => ({
        url: 'fs/list',
        params: { path, refresh: refresh ? 1 : 0 },
      }),
      providesTags: ['List'],
    }),
    refreshFileList: builder.mutation<FsListResponse, string>({
      query: (path) => ({
        url: 'fs/list',
        params: { path, refresh: 1 },
        validateStatus: (response, body) => response.ok && body?.code === 200,
      }),
    }),
    getFile: builder.query<FsGetResponse, string>({
      query: (path) => ({ url: 'fs/get', params: { path } }),
    }),
    mkdir: builder.mutation<OpResult, { path: string }>({
      query: (body) => ({ url: 'fs/mkdir', method: 'POST', body }),
      invalidatesTags: ['List'],
    }),
    rename: builder.mutation<OpResult, { path: string; name: string }>({
      query: (body) => ({ url: 'fs/rename', method: 'POST', body }),
      invalidatesTags: ['List'],
    }),
    remove: builder.mutation<OpResult, { dir: string; names: string[] }>({
      query: (body) => ({ url: 'fs/remove', method: 'POST', body }),
      invalidatesTags: ['List'],
    }),
    // 移动/复制改为后端异步任务：立即返回 jobId，实际调用在后台跑（避免长请求被中间层掐断），
    // 前端轮询 getTransferJob 拿状态。
    startTransfer: builder.mutation<
      { code: number; message: string; data?: { jobId: string; route?: FsTransferJob['route'] } },
      { mode: 'copy' | 'move'; src_dir: string; dst_dir: string; names: string[] }
    >({
      query: (body) => ({ url: 'fs/transfer', method: 'POST', body }),
    }),
    getTransferJob: builder.query<{ code: number; message: string; data?: FsTransferJob }, string>({
      query: (id) => `fs/transfer/${id}`,
    }),
    transferTasks: builder.query<{ data: ({
      id: string
      name: string
      state: 'running' | 'done' | 'error' | 'canceled'
      message: string
      processedBytes?: number
      totalBytes?: number | null
      statusUnavailable: boolean
    } & (
      { source?: undefined; mode: TaskKind; startedAt: number } |
      { source: 'dmit'; sampledAt: number; retrying: boolean; mode?: TaskKind; resuming?: boolean }
    ))[] }, void>({
      query: () => 'fs/transfer/task-feed',
    }),
    cancelTransfer: builder.mutation<{ code: number; message: string; data?: FsTransferJob }, string>({
      query: (id) => ({ url: `fs/transfer/${id}/cancel`, method: 'POST' }),
    }),
    newFile: builder.mutation<OpResult, { path: string }>({
      query: (body) => ({ url: 'fs/newfile', method: 'POST', body }),
      invalidatesTags: ['List'],
    }),
    putFile: builder.mutation<OpResult, { dir: string; file: File }>({
      query: ({ dir, file }) => {
        const form = new FormData()
        form.append('dir', dir)
        form.append('name', file.name)
        form.append('file', file)
        return { url: 'fs/upload', method: 'POST', body: form }
      },
      invalidatesTags: ['List'],
    }),

    // ---- 挂载管理（OpenList 管理端） ----
    adminStorages: builder.query<AdminStoragesResponse, void>({
      query: () => 'admin/storages',
      providesTags: ['Storages'],
    }),
    drivers: builder.query<DriverListResponse, void>({
      query: () => 'admin/drivers',
    }),
    driverInfo: builder.query<DriverInfoResponse, string>({
      query: (driver) => ({ url: 'admin/driver-info', params: { driver } }),
    }),
    createStorage: builder.mutation<OpResult, Record<string, unknown>>({
      query: (body) => ({ url: 'admin/storage/create', method: 'POST', body }),
      invalidatesTags: ['Storages', 'List'],
    }),
    updateStorage: builder.mutation<OpResult, Record<string, unknown>>({
      query: (body) => ({ url: 'admin/storage/update', method: 'POST', body }),
      invalidatesTags: ['Storages', 'List'],
    }),
    deleteStorage: builder.mutation<OpResult, number>({
      query: (id) => ({ url: 'admin/storage/delete', method: 'POST', params: { id } }),
      invalidatesTags: ['Storages', 'List'],
    }),
    toggleStorage: builder.mutation<OpResult, { id: number; enable: boolean }>({
      query: ({ id, enable }) => ({
        url: 'admin/storage/toggle',
        method: 'POST',
        params: { id, enable: enable ? 1 : 0 },
      }),
      invalidatesTags: ['Storages', 'List'],
    }),

    // ---- 网盘扫码授权 ----
    auth115Qrcode: builder.query<Auth115QrcodeResponse, string>({
      query: (source) => ({ url: 'auth/115/qrcode', params: { source } }),
    }),
    auth115Status: builder.query<Auth115StatusResponse, { uid: string; time: number; sign: string }>({
      query: ({ uid, time, sign }) => ({ url: 'auth/115/status', params: { uid, time, sign } }),
    }),

    // ---- 123 云盘「秒传」（按 MD5 复用，绕过 10GB 单文件上限） ----
    // 本地文件：前端算好 md5 直接提交
    reuseLocal: builder.mutation<
      SimpleResponse,
      { dstMount: string; dstDir: string; filename: string; size: number; md5: string }
    >({
      query: (body) => ({ url: 'reuse/local', method: 'POST', body }),
      invalidatesTags: ['List'],
    }),
    // 远程文件：后端读源文件算 md5，返回 jobId 供轮询
    startRemoteReuse: builder.mutation<
      { code: number; message: string; data?: { jobId: string } },
      { srcPath: string; dstMount: string; dstDir: string }
    >({
      query: (body) => ({ url: 'reuse/remote', method: 'POST', body }),
    }),
    getReuseJob: builder.query<{ code: number; message: string; data?: ReuseJob }, string>({
      query: (id) => `reuse/remote/${id}`,
    }),

    // ---- 123 云盘「生成直链」 ----
    // 后端按路径解析出 fileID 后调 123 开放平台取 CDN 直链
    generateDirectLink: builder.query<DirectLinkResponse, string>({
      query: (path) => ({ url: 'pan123/direct-link', params: { path } }),
    }),

    generateDmitShare: builder.mutation<DirectLinkResponse & { data?: { url: string; expiresAt: string } }, string>({
      query: (path) => ({ url: 'fs/dmit-share', method: 'POST', body: { path } }),
    }),

    // ---- SFTP 挂载：SSH 到源服务器跑 md5sum ----
    // 仅对 SFTP 驱动挂载的文件有效；后端用挂载里的凭据 SSH 执行 md5sum，不下载文件
    sftpMd5: builder.mutation<{ code: number; message: string; data?: { md5: string; path: string } }, string>({
      query: (srcPath) => ({ url: 'sftp/md5', method: 'POST', body: { srcPath } }),
    }),

    startFeralBatch: builder.mutation<
      { code: number; message: string; data: { jobId: string } },
      { srcDir: string; dstDir: string; dstMount: string; names: string[] }
    >({
      query: (body) => ({ url: 'feral-pan123/batch', method: 'POST', body }),
    }),
    getFeralBatch: builder.query<{ code: number; message: string; data: FeralBatchJob }, string>({
      query: (id) => `feral-pan123/batch/${id}`,
    }),
    uploadFeralBatch: builder.mutation<SimpleResponse, string>({
      query: (id) => ({ url: `feral-pan123/batch/${id}/upload`, method: 'POST' }),
    }),

    // ---- feral(SFTP) → R2(S3)：在源服务器本机用 rclone 直传 ----
    // 源驱动为 SFTP、目标驱动为 S3 时由后端自动分流；返回 jobId 供轮询进度
    startRcloneTransfer: builder.mutation<
      { code: number; message: string; data?: { jobId: string } },
      { mode: 'copy' | 'move'; src_dir: string; dst_dir: string; dst_mount: string; names: string[] }
    >({
      query: (body) => ({ url: 'rclone/transfer', method: 'POST', body }),
      invalidatesTags: ['List'],
    }),
    getRcloneJob: builder.query<{ code: number; message: string; data?: RcloneJob }, string>({
      query: (id) => `rclone/job/${id}`,
    }),

    // ---- 传输任务 ----
    // 复制/移动在 OpenList 侧是异步任务，进度需轮询任务列表获取
    taskUndone: builder.query<TaskListResponse, TaskKind>({
      query: (kind) => `task/${kind}/undone`,
      providesTags: ['Tasks'],
    }),
    cancelTask: builder.mutation<OpResult, { kind: TaskKind; tid: string }>({
      query: ({ kind, tid }) => ({ url: `task/${kind}/cancel`, method: 'POST', params: { tid } }),
      invalidatesTags: ['Tasks', 'List'],
    }),
    retryTask: builder.mutation<OpResult, { kind: TaskKind; tid: string }>({
      query: ({ kind, tid }) => ({ url: `task/${kind}/retry`, method: 'POST', params: { tid } }),
      invalidatesTags: ['Tasks'],
    }),

    // ---- PanSou 资源追新 ----
    getPansouSettings: builder.query<PansouSettingsResponse, void>({
      query: () => 'pansou/settings',
      providesTags: ['PansouSettings'],
    }),
    getPansouHotCharts: builder.query<PansouHotResponse, PansouHotSource>({
      query: (source) => ({
        url: 'pansou/hot',
        params: { source },
        validateStatus: (response, body) => response.ok && body?.code === 200,
      }),
    }),
    savePansouSettings: builder.mutation<
      { code: number; message: string; data?: PansouSettings },
      PansouSettings & { clearCredentials?: boolean }
    >({
      query: (body) => ({ url: 'pansou/settings', method: 'PUT', body }),
      invalidatesTags: ['PansouSettings'],
    }),
    connectPansou: builder.mutation<PansouSimpleResponse, void>({
      query: () => ({ url: 'pansou/connect', method: 'POST' }),
    }),
    searchPansou: builder.mutation<
      { code: number; message: string; data?: PansouSearchResult },
      { query: string; source?: string; cloudTypes?: string[]; include?: string[]; exclude?: string[] }
    >({
      query: (body) => ({ url: 'pansou/search', method: 'POST', body }),
    }),
    getPansouState: builder.query<PansouStateResponse, void>({
      query: () => 'pansou/state',
    }),

    getPansouSubscriptions: builder.query<PansouSubscriptionsResponse, void>({
      query: () => 'pansou/subscriptions',
      providesTags: ['PansouSubs'],
    }),
    createPansouSubscription: builder.mutation<
      { code: number; message: string; data?: PansouSubscription },
      Partial<PansouSubscription>
    >({
      query: (body) => ({ url: 'pansou/subscriptions', method: 'POST', body }),
      invalidatesTags: ['PansouSubs'],
    }),
    updatePansouSubscription: builder.mutation<
      { code: number; message: string; data?: PansouSubscription },
      Partial<PansouSubscription> & { id: string }
    >({
      query: ({ id, ...body }) => ({ url: `pansou/subscriptions/${id}`, method: 'PUT', body }),
      invalidatesTags: ['PansouSubs'],
    }),
    deletePansouSubscription: builder.mutation<PansouSimpleResponse, string>({
      query: (id) => ({ url: `pansou/subscriptions/${id}`, method: 'DELETE' }),
      invalidatesTags: ['PansouSubs'],
    }),
    runPansouSubscription: builder.mutation<PansouSimpleResponse, string>({
      query: (id) => ({ url: `pansou/subscriptions/${id}/run`, method: 'POST' }),
    }),

    getPansouResources: builder.query<
      PansouResourcesResponse,
      { status?: string; subscription?: string; q?: string; page?: number; pageSize?: number }
    >({
      query: (params) => ({ url: 'pansou/resources', params }),
      providesTags: ['PansouResources'],
    }),
    updatePansouResource: builder.mutation<
      { code: number; message: string; data?: PansouResource },
      { id: string; status: PansouResourceStatus }
    >({
      query: ({ id, status }) => ({ url: `pansou/resources/${id}`, method: 'PUT', body: { status } }),
      invalidatesTags: ['PansouResources'],
    }),
    deletePansouResource: builder.mutation<PansouSimpleResponse, string>({
      query: (id) => ({ url: `pansou/resources/${id}`, method: 'DELETE' }),
      invalidatesTags: ['PansouResources'],
    }),

    // ---- 123 云盘转存（分享 Etag → 秒传） ----
    parsePan123Share: builder.mutation<
      Pan123ShareParseResponse,
      { url: string; password?: string; parentFileId?: number; recursive?: boolean }
    >({
      query: (body) => ({ url: 'pan123/share/parse', method: 'POST', body }),
    }),
    transferPan123Share: builder.mutation<
      Pan123TransferResponse,
      {
        dstMount: string
        dstDir: string
        items: { name: string; size: number; md5: string }[]
        // 目标目录不存在时是否自动创建（用于「转存时新建同名目录」）
        createMissing?: boolean
      }
    >({
      query: (body) => ({ url: 'pan123/transfer', method: 'POST', body }),
      invalidatesTags: ['List'],
    }),
    // 只读校验：判断这些目录名是否已存在于 123 目标目录下（不创建任何文件）
    checkPan123Exists: builder.mutation<
      Pan123ExistsResponse,
      { dstMount: string; dstDir: string; names: string[] }
    >({
      query: (body) => ({ url: 'pan123/exists', method: 'POST', body }),
    }),

    // ---- 123 盘 strm 管理系统 ----
    strmTargets: builder.query<FsListResponse, string>({
      query: (path) => ({ url: 'strm/targets', params: { path } }),
    }),
    // 递归扫描源目录，列出所有视频文件（生成前预览）
    scanStrm: builder.mutation<StrmScanResponse, { dir: string }>({
      query: (body) => ({ url: 'strm/scan', method: 'POST', body }),
    }),
    // 生成 strm（异步任务）：每个源目录/文件 × 每个目标目录，返回 jobId 供轮询
    generateStrm: builder.mutation<
      { code: number; message: string; data?: { jobId: string } },
      { sources: StrmSource[]; dstDirs: string[] }
    >({
      query: (body) => ({ url: 'strm/generate', method: 'POST', body }),
      invalidatesTags: ['List'],
    }),
    getStrmJob: builder.query<{ code: number; message: string; data?: StrmJob }, string>({
      query: (id) => `strm/job/${id}`,
    }),

    // ---- Emby 控制面板 ----
    embyConfig: builder.query<EmbyConfigResponse, void>({
      query: () => 'emby/config',
    }),
    embyInfo: builder.query<EmbyInfoResponse, void>({
      query: () => 'emby/info',
    }),
    embyLibraries: builder.query<EmbyLibrariesResponse, void>({
      query: () => 'emby/libraries',
      providesTags: ['Emby'],
    }),
    createEmbyLibrary: builder.mutation<OpResult, { name: string; collectionType: string; paths: string[] }>({
      query: (body) => ({ url: 'emby/libraries', method: 'POST', body }),
      invalidatesTags: ['Emby'],
    }),
    deleteEmbyLibrary: builder.mutation<OpResult, string>({
      query: (name) => ({ url: 'emby/libraries', method: 'DELETE', params: { name } }),
      invalidatesTags: ['Emby'],
    }),
    addEmbyLibraryPath: builder.mutation<OpResult, { name: string; path: string }>({
      query: (body) => ({ url: 'emby/libraries/paths', method: 'POST', body }),
      invalidatesTags: ['Emby'],
    }),
    removeEmbyLibraryPath: builder.mutation<OpResult, { name: string; path: string }>({
      query: ({ name, path }) => ({ url: 'emby/libraries/paths', method: 'DELETE', params: { name, path } }),
      invalidatesTags: ['Emby'],
    }),
    // 刷新媒体库：传 itemId 刷新单个库，不传刷新全部
    refreshEmby: builder.mutation<OpResult, { itemId?: string; recursive?: boolean }>({
      query: (body) => ({ url: 'emby/refresh', method: 'POST', body }),
    }),
    embySystemStatus: builder.query<EmbySystemStatusResponse, void>({
      query: () => 'emby/system/status',
    }),
    restartEmbyService: builder.mutation<OpResult, string>({
      query: (target) => ({ url: 'emby/system/restart', method: 'POST', body: { target } }),
      invalidatesTags: ['Emby'],
    }),
  }),
})

export const {
  useGetConfigQuery,
  useGetStoragesQuery,
  useListFilesQuery,
  useRefreshFileListMutation,
  useGetFileQuery,
  useLazyGetFileQuery,
  useMkdirMutation,
  useRenameMutation,
  useRemoveMutation,
  useStartTransferMutation,
  useLazyGetTransferJobQuery,
  useTransferTasksQuery,
  useCancelTransferMutation,
  useNewFileMutation,
  usePutFileMutation,
  useAdminStoragesQuery,
  useDriversQuery,
  useDriverInfoQuery,
  useCreateStorageMutation,
  useUpdateStorageMutation,
  useDeleteStorageMutation,
  useToggleStorageMutation,
  useAuth115QrcodeQuery,
  useLazyAuth115StatusQuery,
  useReuseLocalMutation,
  useStartRemoteReuseMutation,
  useGetReuseJobQuery,
  useLazyGetReuseJobQuery,
  useLazyGenerateDirectLinkQuery,
  useGenerateDmitShareMutation,
  useSftpMd5Mutation,
  useStartFeralBatchMutation,
  useGetFeralBatchQuery,
  useUploadFeralBatchMutation,
  useStartRcloneTransferMutation,
  useLazyGetRcloneJobQuery,
  useTaskUndoneQuery,
  useCancelTaskMutation,
  useRetryTaskMutation,
  useGetPansouSettingsQuery,
  useGetPansouHotChartsQuery,
  useSavePansouSettingsMutation,
  useConnectPansouMutation,
  useSearchPansouMutation,
  useGetPansouStateQuery,
  useGetPansouSubscriptionsQuery,
  useCreatePansouSubscriptionMutation,
  useUpdatePansouSubscriptionMutation,
  useDeletePansouSubscriptionMutation,
  useRunPansouSubscriptionMutation,
  useGetPansouResourcesQuery,
  useUpdatePansouResourceMutation,
  useDeletePansouResourceMutation,
  useParsePan123ShareMutation,
  useTransferPan123ShareMutation,
  useCheckPan123ExistsMutation,
  useScanStrmMutation,
  useStrmTargetsQuery,
  useGenerateStrmMutation,
  useLazyGetStrmJobQuery,
  useEmbyConfigQuery,
  useEmbyInfoQuery,
  useEmbyLibrariesQuery,
  useCreateEmbyLibraryMutation,
  useDeleteEmbyLibraryMutation,
  useAddEmbyLibraryPathMutation,
  useRemoveEmbyLibraryPathMutation,
  useRefreshEmbyMutation,
  useEmbySystemStatusQuery,
  useRestartEmbyServiceMutation,
} = api
