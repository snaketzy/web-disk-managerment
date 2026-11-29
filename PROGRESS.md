# 进度清单 — feral SFTP 挂载 + SSH 计算 MD5

> 维护人：AI（Trae）。每写完一份文件立刻更新本清单，再开始下一份。
> 状态标记：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已完成。

## 目标

让本系统能访问 feralhosting 上的目录，并对远端文件**计算 MD5**（用于 123 云盘秒传）。
选定方案：在 OpenList 里以 **SFTP 驱动**挂载 feral；后端用 feral 凭据 **SSH 到 22222 端口执行 `md5sum`**，文件不下载。

## 约定（已定）

- 进度清单路径：仓库根 `PROGRESS.md`（本文件）。
- 后端新接口：`POST /api/sftp/md5`，入参 `{ srcPath }`，返回 `{ code, message, data: { md5, path } }`。
- 前端新 endpoint：`sftpMd5`（`src/features/fs/api.ts`），hook `useSftpMd5Mutation`。
- 前端入口：`Panel.tsx` 工具栏「计算MD5」按钮（仅 SFTP 挂载的单个文件可用）。
- 新增依赖：`ssh2`（dependencies）、`@types/ssh2`（devDependencies）。
- feral 连接参数（来自 `.env`）：host `menoetius.feralhosting.com`，port `22222`，user `jerry`，password 见 `.env`。

## 任务清单

- [x] 1. 创建 `PROGRESS.md`（本文件）
- [x] 2. `package.json` 添加 `ssh2` / `@types/ssh2` 并安装
- [x] 3. `server/index.mjs`：新增 `sftpCredsForPath` + `sshRunMd5` + 路由 `POST /api/sftp/md5`
- [x] 4. 前端 `src/features/fs/api.ts` 加 `sftpMd5`；`src/components/Panel.tsx` 加「计算MD5」入口与结果弹窗
- [x] 5. 整理 OpenList SFTP 挂载步骤说明（见「挂载说明」）

## 验收

- `npx tsc --noEmit` 通过；`node --check server/index.mjs` 通过。
- dev 环境已改为直连线上 OpenList（`.env.development`：URL=`https://openlist.laybackzzz.com`，TOKEN=生产令牌）。

## 线上挂载（已完成）

- 已在线上 OpenList 创建 SFTP 存储：`id=13`，`mount_path=/feral`，`driver=SFTP`，`status=work`。
  - address `menoetius.feralhosting.com:22222`，username `jerry`，password 见 `.env`。
  - `root_folder_path=/media/sdap/jerry/private/transmission/downloaded`（家目录下的电影下载目录；家目录绝对路径 `/media/sdap/jerry` 由 SSH 实测得到）。
  - 进 `/feral` 可列出 8 个电影目录。
- 端到端验证（与 SSH 直算对照一致）：
  - `POST /api/sftp/md5 {"srcPath":"/feral/卡萨布兰卡…/cover.jpg"}`
  - 返回 `8efb51b83d7ed2438cd3bbc88cc26a63`，SSH `md5sum` 直算同为 `8efb51b83d7ed2438cd3bbc88cc26a63`。

## 待办（下一步）

- [ ] 清理 `.env` 第 40/42 行重复的 `FERAL_WATCH_DIR`（实际下载目录为 `private/transmission/downloaded`）。
- [ ] 如需对几 GB 的大文件算 MD5，SSH `md5sum` 耗时数秒~数十秒，属正常。

## 增量改动：MD5 弹窗加容量 + 上传

- `Panel.tsx` MD5 弹窗：
  - `md5Dialog` 状态新增 `size: number`，`doComputeMd5` 写入 `selectedFile.size`。
  - 新增「文件容量：xx」行（用 `fmtSize`）。
  - 「关闭」左侧新增「上传」按钮：直接用弹窗里的 `name / size / md5` 调 `reuseLocal` 做 123 秒传到对侧面板。
  - 「上传」按钮受 `reuseBlocked` 控制（对侧非 123 Open 时禁用，hover 提示原因）。
  - 新增 `doReuseFromDialog`，逻辑同 `doReuseByMd5`，数据源为弹窗。
- 验收：`npx tsc --noEmit` 通过，Panel.tsx 无诊断错误。

## 增量改动：后台定期扫描 + MD5 缓存

- 范围：每个 SFTP 挂载的 `root_folder_path` 下，直接子目录里的 `.mkv`/`.mp4`（find maxdepth 2）。
- 缓存：源文件旁支 `xxx.mkv.md5`（纯 md5 文本），仅当 `.md5` 不存在或旧于源文件时重算。
- 调度：后端启动后 10 秒首跑，之后每 30 分钟增量扫描；`POST /api/sftp/md5/scan` 可手动触发。
- 状态：`GET /api/sftp/md5/scan` 返回 `{ running, total, done, current, errors, recent, lastStart, lastFinish }`。
- 并发：单线程串行（同一 SSH 连接跑完全部，省握手开销）。
- `sshRunMd5` 增强：先查旁支 `.md5` 缓存，命中直接返回，否则 `md5sum | tee .md5` 写回。
- 验收：
  - 手动触发扫描 → 找到 5 个待算视频，串行计算，首个完成 `乱世春秋...mkv => 07f890cd...`。
  - 再调 `POST /api/sftp/md5` 同一文件 → 命中缓存返回同一 md5，耗时 4.5s（原 30+s）。
  - `node --check server/index.mjs` 通过。
- 待优化（可选）：SSH 连接池可把缓存命中的 4.5s 再降到 <1s（去掉 2.5s 握手）。

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。
- 建议的检查点：本清单 5 项全部完成后，由用户确认再提交。

## 挂载说明（OpenList 中新建 feral SFTP 存储）

OpenList 后台 → 「存储」→「添加存储」：

| 字段 | 值 |
|---|---|
| 驱动 | `SFTP` |
| 挂载路径 | `/feral`（可自定义） |
| address | `menoetius.feralhosting.com:22222` |
| username | `jerry` |
| password | `.env` 中的 `Password`（`KHTk8Thha0b5vA2o`） |
| private_key | 留空（用密码登录） |
| root_folder_path | `private/transmission/data/downloaded`（或留空用家目录） |

保存后根目录应出现 `/feral`，可浏览文件。随后在面板选中文件点「计算MD5」即可。

> 注意：`.env` 中 `FERAL_WATCH_DIR` 在第 40、42 行重复定义，42 行覆盖 40 行，建议清理（仅留 download 目录那行）。

---

# 进度清单 — 落库「Emby + strm + 123 直链 + COS」讨论为项目资产

> 维护人：AI（Trae）。每写完一份文件立刻更新本清单，再开始下一份。
> 状态标记：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已完成。

## 目标

将「Emby + strm + 123 云盘直链 + COS」多轮讨论结论，整理为一份可长期查阅的**项目资产文档**，供后续实现与踩坑参考。

## 约定（已定）

- 进度清单路径：仓库根 `PROGRESS.md`（本文件）。
- 资产文档路径：`docs/emby-strm-123-direct-link.md`（仓库内新建 `docs/` 目录）。

## 任务清单

- [x] 1. 新建 `docs/emby-strm-123-direct-link.md`（strm 本质 / 可行性 / 防护链路 / 接口间接层 / 代码衔接 / 待办）
- [x] 2. 更新本进度清单，登记该资产
- [x] 3. 在 `AGENTS.md` 增加资产文档指针

## 验收

- `docs/emby-strm-123-direct-link.md` 存在且内容完整；`PROGRESS.md` 与 `AGENTS.md` 均已更新。

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。
- 建议的检查点：本清单 3 项全部完成后，由用户确认再提交。

