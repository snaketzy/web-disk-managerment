# WDM 香港任务实现交接

## 1. 共同契约

- 本轮只实现和验证本地代码，不部署生产，不操作实盘网盘，不获取凭据。
- 目标严格为 `/aliyun-hk` 或其子目录。Vultr 只传任务参数及进度，不传直链、凭据、文件内容；香港控制面入口仅回环，经独立认证的 SSH 端口转发接入。未配置、不可用、失败都禁止回退。
- 控制协议：`POST /jobs` JSON `{id,mode,src_dir,dst_dir,names}`；`GET /jobs/:id`；`POST /jobs/:id/cancel`。请求以 `Authorization: Bearer` 认证，响应成功为 `{code:200,data:{id,state,message,processedBytes,totalBytes,files?,undeleted?,published?,cancelable?,reason?}}`；状态 `running|done|error|canceled`。可重试请求必须使用同一个 `id`，取消在开始源删除后不可接受；主站只展示认可的失败原因，不透传上游诊断。
- 香港在私有暂存区收齐整批，校验每个文件后才发布；默认拒绝覆盖，运行时间、任务数、树深、条目数及分页须有上限。拒绝越界、符号链接及源根移动。删除前验证全批源身份与版本，源驱动不支持安全精确删除则在转移前拒绝移动。部分删除失败保留香港副本并列明未确认移除的项。
- 生产真实 115、其他网盘授权及逐驱动删除能力另行验收。开发测试使用合成目录及模拟 OpenList，不声称完全上线。

## 2. 香港端任务

- 实现 `server/hk-transfer-worker.mjs`、`server/hk-transfer-worker.test.mjs`，不改 WDM 主入口。只监听 `127.0.0.1`，环境变量独立配置。生产方向的适配器只能经香港本地 OpenList 获取元数据、代理下载及经香港配置的凭据访问；不接受任意 URL 或跨机代理。合成注入适配器验证安全移动，实际适配器没有安全删除能力时拒绝移动。
- 测试复制、校验失败不删除、源变化不删除、删除失败保留目标、目录及路径边界、重复任务、取消。交接写明运行测试及生产未完成项。

## 3. WDM 端任务

- 实现 `server/hk-transfer-client.mjs`、`server/hk-transfer-client.test.mjs`，接入 `server/index.mjs` 现有 `/api/fs/transfer` 路由及相应前端状态。保护其他生产改动，尽量小范围编辑。回环控制面地址、独立 token 缺失时必须失败关闭；已转发任务可查进度与取消，禁止接管非香港任务或回退。仅传共同契约字段；不得把认证信息、文件流或直链转给浏览器，成功或部分发布后刷新相关列表。
- 路由测试覆盖根及子目录、相似前缀、非正常路径、复制和移动、缺配置及网络失败不回退。交接写明运行测试及生产未完成项。

## 4. 进度与检查点

- 主执行者维护 `PROGRESS.md` 的「WDM 到香港的复制与移动」一节，逐文件登记，文件写完立即回填。各任务互不依赖对方源码或聊天记录，只按本文件的契约实现。
- 每个任务的书面交接包含改动文件、测试、未完成事项。合成验证通过后审查；实盘仅以用户批准的测试文件验收。未经明确同意不提交。

## 5. 本地交付与上线前提

- 主站：`WDM_HK_TRANSFER_URL` 指向 Vultr 上的回环转发地址；`WDM_HK_TRANSFER_TOKEN` 与香港的 `HK_TRANSFER_TOKEN` 一致，且独立于 OpenList。部署时需单独配置仅允许所需转发的 SSH 身份；现有 SFTP 账号禁止转发，保持不变。
- 香港：执行 `node server/hk-transfer-worker.mjs`。`HK_TRANSFER_PORT` 默认 `3071`，只监听 `127.0.0.1`；配置 `HK_TRANSFER_TARGET_ROOT`、`HK_TRANSFER_STAGING_ROOT`、`HK_TRANSFER_OPENLIST_ORIGIN`（仅本地 `http://127.0.0.1`）、`HK_TRANSFER_OPENLIST_TOKEN`、`HK_TRANSFER_SOURCE_ROOTS`（逗号分隔的白名单）。
- 暂存目录应仅允许执行进程访问（`0700`），与目标目录位于同一文件系统。验收香港 Linux 的无覆盖发布和 SFTP 读取权限；发布文件为 `0640`，应为执行进程和 SFTP 配置合适的读写权限，不公开暂存。不存在的目标子目录不会自动创建。
- 白名单仅加入香港 OpenList 能就地代理下载的挂载；源挂载以及其 HTTP 代理不得配置为经 Vultr。逐驱动核对 `/p/` 下载、授权过期报错及实际出站连接；不跟随返回的直链或重定向。文件始终校验大小，有源端 SHA-256、SHA-1 或 MD5 时另核对对应哈希，没有哈希时只能验证大小。
- 当前实际 OpenList 适配器只支持复制，不调用通用的按路径删除。移动须先实现并验证源端原子按版本删除；合成适配器只验证移动流程和保护机制。任务状态和幂等记录仅存内存，进程重启后不可用旧状态判断是否完成，需人工核对目标与源端。
- 本地验收：`node --test server/hk-transfer-{client,routing,worker}.test.mjs`（26 项）、`npm run build` 均通过。未部署、未运行真实网盘测试、未获取生产凭据。

## 6. 香港 OpenList 二进制安装

旧命令在 `/run` 临时目录被清理后才执行 `chmod`，因此找不到文件。新流程把只读版本目录与运行时授权目录分离。替换旧传输前先取消并确认退出，不能让旧命令和清理并行。

在香港使用 Node.js 22，以运行 OpenList 的专用用户执行。预先建好该用户拥有的 `0700` 版本目录，确认父目录可信且文件系统允许执行；不要改动 `/run` 的挂载选项。SHA-256 必须来自独立可信的发布记录，不能用收到的文件现场计算后当作预期值。

```sh
binary_path=$(node scripts/install-hk-openlist.mjs "$release_dir" "$expected_sha256" < "$uploaded_binary") || exit 1
```

脚本为每次传输分配私有子目录，校验完整文件后才以 `0500` 发布 `openlist-<sha256>`；同版本并行安装会复用已验证文件，不覆盖原件。安装失败、超时或收到终止信号时，只清理该次暂存，不删除版本或授权数据。强制终止留下的 `.install-*` 目录仅在确认没有安装进程使用时处理。

仅在安装成功后使用返回的 `$binary_path` 配置隔离服务，启动后确认回环健康。停止服务后再清理该次授权和暂存；版本文件仅在确认没有任何服务引用时清理。不改现有生产 OpenList 的启动配置。

香港已部署 `/usr/local/lib/wdm-hk-tools/install-hk-openlist.mjs`，同目录的 `runtime/bin/node` 为私有官方 Node.js `v22.24.0`。工具目录为 `root:root`、模式 `0700`，未修改系统 `PATH`；正式为专用用户安装 OpenList 时，须另行配置该用户对脚本和运行时的访问权限。本地与香港均通过 5 项合成安装测试，香港测试目录已清理。未安装实际 OpenList 二进制、未启动服务、未切换 WDM 路由。
