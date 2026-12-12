# 进度清单 — feral SFTP 挂载 + SSH 计算 MD5

> 维护人：AI（Trae）。每写完一份文件立刻更新本清单，再开始下一份。
> 状态标记：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已完成。

## rclone 实时速率

- [x] `server/index.mjs`：解析各文件当前速率并汇总。
- [x] `src/types.ts`：补充可选的速率字段。
- [x] `src/components/Panel.tsx`：显示总速率及每个文件速率。
- [x] 构建、速率计算和浏览器并行速率显示验证通过；已重启本地后端。

## rclone 本机间歇断线

- [x] `server/index.mjs`：复制前只读请求限时重试，SSH 握手使用新建跳板通道，区分失败阶段。
- [x] `.env`：本机启用 Vultr 和阿里云跳板，生产保持直连。
- [x] 已重启 6177；注入 HTTP 断线验证只读重试，模拟握手断线验证备用跳板；实际 Feral → `/r2/Bluray` 复制约 56 秒完成，两端样本已清理，旧固定隧道已关闭。

## rclone 传输进度弹窗

- [x] `server/index.mjs`：统计整批字节，解析 rclone JSON 的单文件进度。
- [x] `src/types.ts`：补充可兼容旧后端的进度字段。
- [x] `src/components/Panel.tsx`：复制和移动时打开进度弹窗，展示完成及失败状态。
- [x] `src/styles.css`：总进度和并行文件进度布局。
- [x] 构建及解析测试通过；真实 rclone 本地隔离实测两文件并行、总字节和完成项数；浏览器模拟验证复制、移动完成、收起和恢复。本地后端已重启。真实 Feral → R2 本轮在 SSH 握手超时，未完成复验。

## Feral → R2 传输断线排查

- [x] `debug-feral-rclone-drop.md`：复现四次握手前掉线；Vultr 转发能完成握手。
- [x] `server/index.mjs`：仅开发环境的 Feral rclone 支持显式本地 SSH 转发。
- [x] `.env.development`：不启用共享默认值，避免影响其他开发机。
- [x] `.env`：仅本机启用转发；31 B 实际复制通过，源文件保留，两端测试对象已清理。
- [x] 20 MiB 分片测试：rclone 运行 141 秒，R2 大小校验通过，测试对象已删除；已移除临时埋点并重启本地后端（6177）。

本机直连 Feral 的原网络路径在收到 SSH 标识前关闭连接，Vultr 路径可用。此前仅控制连接使用本机转发端口 62222；该方案已由上文的按次跳板连接替代，不再需要手动开启隧道。文件数据仍从 Feral 直写 R2。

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
- 后续配置：将 `/feral` 的 SFTP 根目录切换到 `/media/sdap/jerry/private/transmission/data`，OpenList 挂载路径与存储 ID 保持不变。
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

---

# 修复记录 — Emby 远端封面批量本地化（815/816 共 5 张，阿里云直连 Vultr）

> 维护人：AI（Trae）。生产 Emby = 阿里云 `139.196.121.33`（容器 `emby`，端口 5177→8096）。
> 脚本：`scripts/emby-fix-covers.sh`。

## 现象
- 电影库条目封面/背景图 500 出不来。

## 根因
1. **阿里云无法访问 `artworks.thetvdb.com`**（DNS 被污染、直连真 IP 亦超时、容器内同样超时）→ Image.Path 仍指向远端 http 时，Emby 代理取图即 500。
2. **Emby 图片上传接口要求 body 为 Base64**：直接 raw `--data-binary @file` 会 500 且报 `The input is not a valid Base-64 string...`（首轮 5 张 POST 全 500 即此因；DELETE 204 后未写入，导致一度出现缺图）。

## 修复
- 新增 `scripts/emby-fix-covers.sh`（在阿里云上运行，**阿里云↔Vultr 免密直连，不经家宽**）：
  1. 审计 804/805 中 `Image.Path` 以 `http` 开头的图 → `broken.tsv`；
  2. Vultr（可达 thetvdb）下载远端图 → `/tmp/emby-cov`；
  3. 阿里云直连 Vultr `scp` 拉回；
  4. `DELETE` 远端条目 → **`base64 -w0` 后 POST** 本地文件 → `GET` 校验 200；
  5. 清理 Vultr 临时文件 + 复核。
- 关键修正：POST 前 `base64 -w0 "$f" > "$f.b64"`，再 `--data-binary @"$f.b64"`（Content-Type 按扩展名）。

## 结果（实测）
- 待修 5 张全部完成，`DELETE=204 POST=204 VERIFY=200`：
  - `815 猎杀U-571`：Primary、Backdrop
  - `816 Top Gun: Maverick`：Primary、Logo、Backdrop
- 复核：**剩余远端封面数 = 0**；804/805 全部条目所有图均 `local=200`（含此前已修 `817 走向共和`）。

## 关键结论（写入知识库/规则）
- 元数据目录哈希 **≠ md5(Path)**，不可反推；必须用 `GET /Items/{id}/Images` 返回的 `Path`（`http...`=远端，`/config/metadata/library/...`=本地）。
- Emby 图片上传：`POST /Items/{id}/Images/{Type}/{index}?api_key=…`，body 必须为 **Base64**。

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。
- 建议的检查点：本清单 5 项全部完成后，由用户确认再提交。

---

# 修复记录 — Emby 元数据/图片外网链路：`artworks.thetvdb.com` 纳入 Vultr 隧道（方案1）

> 维护人：AI（Trae）。变更在**远端（阿里云 `139.196.121.33`）配置**，不涉及本仓库源码。

## 背景
- 现象：客户端（直连 `139.196.121.33:5177`）打开「剧集」延迟 >5s。
- 根因：Emby 取海报时请求 `https://artworks.thetvdb.com/...`，阿里云 DNS 被污染 → `Connection ... timed out`（22s）→ 每张未缓存海报服务端等满 20s 超时后返回 500。
- 父会话已用「封面本地化」（见上一条记录）修好**存量**封面；但**新增条目 / 元数据重扫**仍会去 TVDB 抓图 → 仍会超时。

## 变更（阿里云，2026-12-02）
备份目录：`/root/emby-tmdb-opt1.bak.20261202-023633/`。
1. `/etc/systemd/system/tmdb-tunnel.service`：新增一路 `-L 127.0.0.1:15446:artworks.thetvdb.com:443`。
2. `/etc/systemd/system/tmdb-bridge.service`：新增 `ExecStartPre=-/sbin/ip addr add 172.17.99.103/16 dev docker0`，中转参数新增 `172.17.99.103:443:127.0.0.1:15446`。
3. `/usr/local/bin/emby-hosts-patch.sh`：改为**逐行缺失即补**（原以 `api.themoviedb.org` 是否存在的单一 guard，会使新增域名无法写入已打补丁的容器），新增 `172.17.99.103 artworks.thetvdb.com`。
4. `systemctl daemon-reload && systemctl restart tmdb-tunnel tmdb-bridge`，并手动执行一次 hosts-patch 给运行中的容器补上第 4 行。

## 验证（实测）
- 容器 `/etc/hosts` 四条映射齐全：`172.17.99.100/101/102/103` → `api.themoviedb.org / image.tmdb.org / api4.thetvdb.com / artworks.thetvdb.com`。
- 监听齐全：`172.17.99.103:443`（bridge）、`127.0.0.1:15446`（隧道）均在。
- 容器内**实际取图**：`https://artworks.thetvdb.com/banners/posters/250740-1.jpg` → **200 / 1.64s / 423587B**（修复前该 URL 22s 超时）。
- `emby-tmdb-hosts.timer` active，周期执行更新后的脚本 → 容器重启后自动补齐，配置持久。

## 提交检查点
- 未经用户明确同意，不执行 `git commit` / `git push`。

---

# 进度清单 — 远程秒传到 123（源盘 SHA1/MD5 复用）+ 前端入口

> 维护人：AI（Trae）。每写完一份文件立刻更新本清单，再开始下一份。
> 状态标记：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已完成。

## 目标

让「左/右栏里任意源盘的文件」能**零下载秒传到对侧 123 挂载**：
- 源盘直接给出 SHA1（115 / 阿里云盘 / 夸克）→ 走 123 `sha1_reuse`；
- 源盘给出 MD5（123 自身等）→ 走既有 `create`(etag=md5)；
- 两者都没有 → 退化为经 OpenList 流式下载算 MD5（不落盘）。
前端补一个「远程秒传」入口，接线既有后端 job 轮询。

用户裁决：**跳过 189 实测，先做改动**（天翼云盘 Cookie 待以后提供再实测）。

## 约定（已定）

- 后端新增 `reuseWithSha1()` → `POST /upload/v2/file/sha1_reuse`，body `{ parentFileID, filename, sha1(小写), size, duplicate:2 }`，响应 `data.{reuse,fileID}`（注意 parent 键大写字 `parentFileID`，与 create 的 `parentFileId` 不同）。
- `reuseToPan123()` 增加可选 `sha1` 参数，有则走 sha1、否则走 md5；成功后仍统一 refresh OpenList 缓存。
- `runRemoteReuse()` 哈希优先序：`hash_info.sha1` → `hash_info.md5` → 下载算 md5。
- 前端入口：`Panel.tsx` 工具栏「远程秒传」按钮（单文件 + 对侧为 123 Open 可用），复用 `startRemoteReuse` / `getReuseJob`（api.ts 早已定义，此前无人调用）。

## 任务清单

- [x] 1. 在 PROGRESS.md 登记本次任务（本段）
- [x] 2. 后端 `server/index.mjs`：新增 `reuseWithSha1()`；`reuseToPan123()` 支持 sha1；`runRemoteReuse()` 哈希优先序
- [x] 3. 前端 `src/components/Panel.tsx`：新增「远程秒传」按钮 + job 轮询
- [x] 4. 验证：`node --check server/index.mjs` + `npx tsc --noEmit`

## 验证记录

- `node --check server/index.mjs` 通过；`npx tsc --noEmit` 退出码 0。
- 直连 123 `POST /upload/v2/file/sha1_reuse` 冒烟（bogus sha1，仅验证契约）：
  返回 `HTTP 200 {"code":0,"data":{"fileID":0,"reuse":false}}` —— URL 与字段名（`parentFileID/sha1/size/duplicate`）均正确，未创建任何文件。
- 真实秒传（115 → 123）实测：源 `/115/Movies/K-19…/K-19….mkv`（33,417,620,336 B，只给 SHA1 `E5C9…3812`）。
  - 用新代码独立实例（6188）POST `/api/reuse/remote` → `{srcPath,dstMount:"/123pan",dstDir:"/movie"}`。
  - job：`submit`「用源盘 SHA1 提交 123 秒传…」→ `done`「123 上不存在该文件，无法秒传」约 2 秒完成，**全程零下载**（证明 SHA1 分支生效，未落 31GB MD5 下载）。
  - 123 返回 `reuse:false`（该账户无同 SHA1 文件），故该文件当前不能秒传；需 123 里先存在同内容文件才行。未产生任何残留文件。
- 「K-19 在 123 是否有」证实（用户要求）：
  - 123 原始接口 `POST /upload/v2/file/sha1_reuse`（K-19 真实 SHA1+size）：`{"code":0,"data":{"fileID":0,"reuse":false}}` —— 123 服务端自己判定无匹配。
  - 全盘扫描 `/123pan`：48,259 文件 / 42 目录，K-19 命中 **0**。
  - 正向对照（证明接口能返回 true、不是恒 false）：用账户内 `Crash.1996` 的 md5 `db8212…6827` + size 调 `create`(etag=md5) → `reuse:true`，创建探针文件后已 `/api/fs/remove` 删除成功。
  - 结论：K-19（冷门 4K 原盘）确实不在该 123 账户；秒传按其内容哈希匹配，命中不了。
- 目标确认：用户目标是「秒传白拿 123 已有的热门资源」——本 SHA1 分支正好服务此目标（115 热门资源若 123 全局池已有，可零下载秒传拿到）。

## 探测记录（115 文件 → 123 `sha1_reuse` 命中率）

- 盘点 115 实际内容：`/115/Movies` 仅 5 部电影正片（多为冷门经典 4K/1080p 原盘），`/115/HLS` 为 13 个 `init.mp4` 碎片（833B，无意义）。故全部 5 部正片参与探测。
- 方法：临时脚本（`/tmp/probe_reuse.mjs`）用 `.env` 的 123 开放平台凭据取 token，在 123 根建临时目录 `_reuse_probe`，逐个调用 `POST /upload/v2/file/sha1_reuse`（`parentFileID/sha1/size/duplicate:2`），记录 `reuse`，完成后清理。
- 结果（5 部）：

  | 片名 | 大小 | 结果 |
  |---|---|---|
  | True.Lies.1994（4K）| 52.2GB | HIT（~221ms）|
  | Dances.With.Wolves.1990（1080p）| 13.3GB | HIT（~180ms）|
  | U-571.2000（4K）| 38.6GB | MISS |
  | Unforgiven.1992（4K）| 18.0GB | MISS |
  | K-19.2002（4K）| 33.4GB | MISS |

  命中 **2 / 5 = 40%**。
- 关键结论：
  1. **`sha1_reuse` 是 123 全局内容去重**，不是只看本账户——True Lies / Dances 在 `/123pan/movie` 里**并不存在**，却返回 `reuse:true`（说明 123 全平台池已有同哈希文件，可零下载白拿）。
  2. **命中靠内容哈希，与文件名无关**——`/123pan/movie` 里明明有同名 `U-571…mkv`，但 115 那份字节不同（SHA1 不一致），仍 MISS。
  3. 因此「白拿」的前提是「123 全平台已存在**完全相同字节**的文件」，冷门原盘（Unforgiven / K-19）通常没有。
- 清理：已用 `POST /api/v1/file/trash` 删除 `_reuse_probe` 目录及其内 2 个秒传文件；并清除 root 历史遗留探针文件 `wdm_reuse_probe_1796064237987.mkv`。`/123pan` 根已恢复为 `movie / HLS / tv`。
- 说明：115 目前仅这 5 部，无更多「热门」可测；若要更高命中率，需拿更大众的片源（同版本字节）来探测。
- 落地：用户确认「好」后，已将命中的 `True.Lies.1994`（fileID 39699131）与 `Dances.With.Wolves.1990`（fileID 39699132）正式秒传到 `/123pan/movie`。刷新 OpenList 缓存后目录由 20 项变 22 项，两部均在列。

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。
- 建议的检查点：本清单 4 项全部完成后，由用户确认再提交。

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
| root_folder_path | `/media/sdap/jerry/private/transmission/data` |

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

---

# 进度清单 — 资源管理 Tab 落地 PanSou 资源追新（核心四件套）

> 维护人：AI（Trae）。每写完一份文件立刻更新本清单，再开始下一份。
> 状态标记：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已完成。

## 目标

参考 ai-emby 项目的「资源追新（tracking / pansou）」模块，在「资源管理」Tab 上落地 PanSou 资源追新能力。
用户裁决范围 = **核心四件套**：①盘搜设置 ②搜索资源 ③我的订阅 ④资源索引（含订阅定时搜索、资源已读/忽略、分页筛选）。
**不做**自动转存/入库，资源卡片仅提供「复制链接 / 打开网盘」由用户手动转存。

## 约定（已定）

- 进度清单路径：仓库根 `PROGRESS.md`（本文件）。
- 后端配置文件：`data/pansou.json`（仓库根 `data/` 目录，无数据库，JSON 持久化）。结构：`{ settings, subscriptions, resources }`。
- 后端接口前缀：`/api/pansou/*`（settings 读写 / connect / search / subscriptions CRUD+run / resources 列表+状态更新）。
- 前端入口：`src/components/ResourceManager.tsx`（三视图：搜索资源 / 我的订阅 / 资源索引 + 盘搜设置弹窗）。
- 云端类型映射（cloudTypes）：`mobile:移动云盘 / 115:115 / quark:夸克 / guangya:光鸭 / aliyun:阿里云盘 / baidu:百度网盘 / tianyi:天翼云盘 / uc:UC / 123:123 云盘 / pikpak:PikPak / xunlei:迅雷`。
- 搜索来源：`all` 全部 / `plugin` 搜索插件 / `tg` Telegram 频道。
- 资源状态：`new 未读 / seen 已读 / ignored 已忽略`。
- 定时搜索：后端 `setInterval` 调度（每分钟检查到期订阅）；设置 `enabled=false` 时不调度。

## 任务清单

- [x] 1. 在 `PROGRESS.md` 登记本次「资源追新（PanSou）」任务清单与约定
- [x] 2. 后端 `server/index.mjs`：PanSou 配置持久化（`data/pansou.json`）+ 代理接口 + 订阅定时搜索
- [x] 3. 前端 `src/types.ts`：新增 PanSou 相关类型
- [x] 4. 前端 `src/features/fs/api.ts`：新增 PanSou RTK Query endpoints
- [x] 5. 前端 `src/components/ResourceManager.tsx`：三视图 UI + 盘搜设置弹窗
- [x] 6. `src/App.tsx` 资源管理 Tab 接入 `ResourceManager`
- [x] 7. `src/styles.css`：新增 PanSou 样式
- [x] 8. 验证：`node --check server/index.mjs` + `npx tsc --noEmit`

# 修复记录 — 跨面板「移动/复制」看似不生效

- 现象：右侧面板选中文件点「移动 →」，文件未出现在左侧面板目标目录，看起来没移动。
- 根因：OpenList 的 `fs/copy`、`fs/move` 是**异步任务**（接口立即返回 `{data:{tasks:[...]}}`，后台传输）；
  而前端 `transfer()` 仅检查请求是否报错，且 mutation 带 `invalidatesTags:['List']` 会在**任务未完成时立即刷新列表**，
  故源目录里文件仍在 → 造成「没移动」的错觉；真实失败/进度只显示在默认隐藏的底部 TaskBar。
- 修复（已按用户裁决：提交即提示 + 完成自动刷新；并一并修掉「快速任务导致列表不刷新」）：
  - `src/features/fs/api.ts`：新增 `FsMoveCopyResponse`（含 `data.tasks`），`copy`/`move` 的返回类型由 `OpResult` 改为它。
  - `src/components/Panel.tsx` `transfer()`：提交成功后校验 `data.tasks`，
    - 显式判断 `res.data.code !== 200`（**OpenList 业务错误也以 HTTP 200 返回**，body 里 `code!==200`，如 `"move in place"`），透出 `message`；
    - 未创建任务时显式报错（源/目标路径无效或目标已存在同名）；
    - 成功则 `flashReuse('已提交{移动|复制}任务（N 项），进度见底部任务栏')`；
    - 追加 2s / 5s 两次 `invalidateTags(['List'])` 兜底刷新，覆盖「在轮询间隙内即完成的快速任务」。
- 验证：`npx tsc --noEmit` 通过（TSC OK）；curl 实测本地 `POST /api/fs/move`（/r2→/cos）返回 HTTP 200 + `data.tasks[1]`，
  而业务错误（同目录 move）同样返回 HTTP 200 但 `code:500`（此即老代码「无反馈」的根因）。
- 相关观察（未改）：`mkdir/rename/remove/newFile` 等仍只判断 `'error' in res`，遇到 OpenList 业务错误同样会静默失败，后续可按需统一处理。
- 说明：后端无改动，无需重启；长任务完成的最终刷新仍由 `TaskBar`（任务集合变化时 invalidate List）负责。
- 备注：若浏览器仍无反馈，多是本地页面为 HMR 前的旧 bundle，硬刷新（Cmd+Shift+R）即可。

# 修复记录 — 「移动失败」无原因 + 右侧面板操作箭头方向反了

- 现象1：点击「移动」弹出红色「移动失败」，无任何原因信息。
- 现象2：右侧面板底部的「复制 →」「移动 →」箭头方向反了，应指向左侧（←，因为右侧面板的对侧在左）。
- 定位（现象1）：`transfer()` 里 `'error' in res` 分支即「XX失败」的来源；RTK Query mutation 的 `res.error` 只在
  **HTTP 层错误 / 网络错误 / 响应非 JSON** 时出现（OpenList 的业务错误是 HTTP 200 + body `code!==200`，
  走的是另一分支，会显示 `message`）。curl 逐项实测（本地后端 6177 → 线上 OpenList）：
  - `POST /api/fs/move`（/123pan、/cos 等 → /115、/cos、/quark、/r2）全部 **HTTP 200 + 创建任务**；
  - 目标 `/`（未挂载的根）返回 HTTP 200 + `code:500 "failed get dst storage: storage not found"`；
  - 同目录返回 HTTP 200 + `code:403 "file [x] exists"`；
  - 均不会触发「移动失败」兜底文案。
  结论：本地 curl 无法复现该 HTTP/网络级失败；最可能是**浏览器→后端链路**问题，例如：
  经 `wdm.laybackzzz.com`（Cloudflare Flexible）访问时，跨挂载移动大目录的 `fs/move` 请求耗时超过
  Cloudflare 100s 上限被返回 524（HTML）→ 前端解析失败 → 兜底「移动失败」；或后端/代理瞬时断连。
- 修复：
  - 现象2：`src/components/Panel.tsx` 新增 `otherArrow = side === 'right' ? '←' : '→'`，
    底部按钮改为 `复制 {otherArrow}` / `移动 {otherArrow}`。
  - 现象1：新增 `mutationErrorText(err)`，`transfer()` 失败分支改为
    `setError(\`${verb}失败：${mutationErrorText(res.error)}\`)`，透出
    `HTTP <status>：<message>` / `FETCH_ERROR：<原因>` / `响应不是合法 JSON（原始状态 <n>）`，
    符合项目规范「优先透出具体错误原因，避免模糊兜底文案」。
- 验证：`npx tsc --noEmit` 通过（TSC_OK）。**待用户在浏览器复现该失败并回报新文案**，即可确认链路原因。
- 清理：测试用的 `_wdm_probe_dir` 已从 /115、/123pan 删除（`_wdm_nope_zzz` 仅创建后台任务、无实体）。
- 未改项：`mkdir/rename/remove/newFile` 仍用 `'error' in res` 兜底，未透出原因。
- 追加（用户反馈「无任何响应」，本地 localhost:5177，既无红条也无成功提示）：
  `transfer()` 在 `await move/copy` 期间无任何 UI 反馈，请求稍慢即表现为「点了没反应」。
  已新增 `transferMsg` 状态：提交前显示「{移动|复制}中：正在向 OpenList 提交任务…」，`finally` 中清除；
  渲染于 `.panel-busy`。`npx tsc --noEmit` 通过（TSC_OK）。
  实测各挂载单层 list 延迟均 <1s（/123pan 0.88s、/123pan/movie 0.58s、/115/HLS 2.3s），
  需用户复现观察：pending 文案是否出现/消失，以区分「请求卡住」还是「点击未触发/按钮禁用」。

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。
- 建议的检查点：本清单 8 项全部完成后，由用户确认再提交。

---

# 修复记录 — 「移动中…」提示长时间不消失（大目录同挂载移动 / Cloudflare 524）

## 现象
- 本地 localhost:5177，源 `/cos/Emby` → 目标 `/cos/Emby/电影` 点「移动」，
  底部「移动中：正在向 OpenList 提交任务…」一直转，等很久既不成功也不报错。

## 根因（已实测）
- COS(S3) 无原生 rename，**同挂载移动 = copy + delete**；超过 5GB 触发 S3 multipart copy。
- 实测 23GB 目录（`/cos/Emby/壮志凌云2…`）同挂载移动 **125.24s 后才被 Cloudflare 以 HTTP 524 掐断**
  （Cloudflare 对回源请求约 100s 超时，超时返回 524 + HTML 错误页）；移动未执行、数据完整。
- 对照：2.2GB 单文件同挂载移动 **2.47s** 返回 `data.message="Move operations completed immediately"`（同步完成，无 tasks）。
- 前端 `await move()` 一直挂到 524 才返回，期间 pending 文案不变 → 表现为「一直转」。
- 附带问题：`/api/fs/move` 请求走 `OPENLIST_URL=https://openlist.laybackzzz.com`（经 Cloudflare），
  所以服务器→OpenList 的这条调用本身也被 100s 回源超时限制。

## 修复
- 前端 `src/components/Panel.tsx`：
  - `mutationErrorText()` 新增 524 识别（「网关超时（524）…请稍后重试或分批处理」）与 HTML 错误页识别（不再把整页 HTML 当文案）。
  - `transfer()`：识别两种成功形态——有 `data.tasks`（异步任务）/ 无 tasks 但 `data.message` 含
    `completed immediately|success`（同步完成，提示「移动完成」）；否则显式报错。
  - 15s 未返回时把 pending 文案升级为「目标较大，OpenList 正在执行，请耐心等待（可能 1–2 分钟）…」。
  - 成功后立即 + 2s + 5s 三次 `invalidateTags(['List'])` 兜底刷新。
- 后端 `server/index.mjs`（可选的源站直连，绕过 Cloudflare 100s 回源超时）：
  - 新增 `OPENLIST_ORIGIN` / `OPENLIST_HOST` 两个可选 env。
  - 新增 `olFetch()`：配置了 `OPENLIST_ORIGIN` 时用原生 `node:http/https` 直连源站并覆盖 `Host` 头
    （**Node 全局 fetch 不允许改写 Host**，实测设 IP+Host 仍 404，改用 http 模块后 200）；
    `olJson` / `olPut` / `olGetJson` / `olPostQuery` 全部改走 `olFetch`。
  - `OPENLIST_URL` 仍为对外公开地址，用于生成浏览器可直接打开的 `raw_url`。
  - 启动日志追加「直连源站 … (Host: …)」。
- 配置：`.env.development` 增加 `OPENLIST_ORIGIN=http://45.32.56.92` + `OPENLIST_HOST=openlist.laybackzzz.com`；
  `.env.example` 同步文档化。

## 验证
- `npx tsc --noEmit` 通过（TSC_OK）；`node --check server/index.mjs` 通过。
- 直连源站冒烟：带真实 token `POST http://45.32.56.92/api/fs/list`（Host 头路由）→ `status=200 code=200 count=13`。
- 后端改动**无热重载**，须重启 dev 后端（`npm run dev` 的 server 进程）才生效。

## 生产改动（已完成，2026-12-01）
- Vultr `45.32.56.92` 上的 Web 管理器在 `/opt/web-disk-manager`（pm2 名 `web-disk-manager`，非 git 仓库，靠 scp 部署）。
- 部署步骤（本次实操）：
  1. 备份 `server/index.mjs` + `.env` + `dist` → `/root/backups/wdm-pre-direct-20261201-140916.tgz`。
  2. `scp` 本地 `server/index.mjs` → 生产；`rsync -az --delete dist/` → 生产 `dist/`。
  3. 生产 `.env` 追加 `OPENLIST_ORIGIN=http://127.0.0.1:5244`（同机，不需要 `OPENLIST_HOST`）。
  4. `pm2 restart web-disk-manager`；日志已打印 `| 直连源站 http://127.0.0.1:5244`。
  5. 验证：`http://127.0.0.1:3001/api/fs/list?path=/cos` 与 `https://wdm.laybackzzz.com/api/fs/list?path=/cos` 均 `code:200`。
- **新发现**：生产 `.env` 的 `OPENLIST_URL` 本就是 `http://127.0.0.1:5244`（不走 Cloudflare），
  所以生产「服务器→OpenList」这段从来不受 524 影响；生产若出现 524，来源是**浏览器→Cloudflare→Nginx→Node** 这 100s 上限。
  即：生产点击大目录移动仍可能先收到 524，但后端会继续执行至完成（刷新可见结果）。
  彻底消除需把前端改为「后端异步 job + 轮询」形态（未做，待用户决定）。

## 遗留
- 已清理 `/cos/Emby/电影` 下的 `_wdm_probe`、`_wdm_probe2` 及验证副本 `test2.mp4`；仅剩 `test6.mp4`（2.25GB，2026-11-13 创建），由用户决定删除或挪回 `/cos`。

## 重启与验证记录
- 已 kill 旧 dev 后端（PID 63628）并用 `npm run dev:server` 重启（新进程，日志已打印
  `| 直连源站 http://45.32.56.92 (Host: openlist.laybackzzz.com)`）；Vite(5177) 未受影响。
- 直连写入冒烟：`POST /api/fs/copy`（/cos/test2.mp4 → /cos/Emby/电影）→
  `{"code":200,"message":"success","data":{"message":"Copy operations completed immediately"}}`，1.07s；随后已删除该副本。

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。

---

# 修复记录 — 新建文件夹/重命名弹窗无法完整输入

## 现象
- 「新建文件夹」弹窗输入框输入中文/英文时，只能留下 1 个字符（每输入一个就替换掉上一个），无法完整输入。

## 根因
- `src/ui/PromptDialog.tsx` 中「打开时聚焦并全选」的 `useEffect` 依赖数组为 `[dialog]`；而每次按键都会 `setDialog({...dialog, value})` 改变 `dialog`，导致该 effect 每字都重跑，执行 `inputRef.current.select()` 全选刚输入的文本，下一字符即替换整段。

## 修复
- 依赖数组由 `[dialog]` 改为 `[dialog?.kind]`：仅在弹窗「打开/关闭」时（kind 变化）触发一次聚焦全选，输入过程中不再重跑。
- 文件：`src/ui/PromptDialog.tsx`；影响所有 prompt 弹窗（新建文件夹、重命名等）。`npx tsc --noEmit` 通过。

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。

---

# 进度清单 — 123 云盘转存（资源追新 → 一键转存到 123）

> 维护人：AI（Trae）。每写完一份文件立刻更新本清单，再开始下一份。
> 状态标记：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已完成。

## 目标

在「资源管理」Tab 的 PanSou 资源卡片上提供「转存到 123」能力：
- 阶段一（本任务重点）：**123 分享链接 → 自己的 123 盘**，用分享列表 Etag(MD5) 走既有 123 秒传链路。
- 阶段二（后续）：**夸克 / 115 → 123**（跨盘转存，需先经 OpenList 下载源文件，再上传/秒传到 123）。

## 约定（已定，方案已收敛）

> 方案调整：采用「**分享列表 Etag(=MD5) → 既有秒传链路（跨账号 123 秒传）**」，
> 复用 `.env` 里已有的 123 开放平台凭据，**无需保存 123 账号密码**（原「账号+密码」方案改为 Phase 2 备选）。
> 夸克/115→123 跨盘转存需下载再上传，留作 Phase 2。

- 进度清单路径：仓库根 `PROGRESS.md`（本文件）。
- 后端接口前缀：`/api/pan123/*`：
  - `POST /api/pan123/share/parse`：`{ url, password?, parentFileId? }` → 返回分享内的文件列表（含 `md5`(Etag)/`size`/`isDir`）。
  - `POST /api/pan123/transfer`：`{ dstMount, dstDir, items:[{name,size,md5}] }` → 逐个走 `reuseToPan123` 秒传，返回每项结果。
- 分享列表来源：123 网页端 `/b/api/share/get`（带「随机参数名=时间戳-随机数-随机数」防缓存签名）。
- 前端入口：`src/components/ResourceManager.tsx`——资源卡片「转存到123」按钮（仅 `cloud=123` 显示）；转存目标在弹窗内选择（从 OpenList 的 `123 Open` 挂载里挑）。
- 失败原因需透出后端具体信息。

## 任务清单

- [x] 1. 在 PROGRESS.md 登记本次任务（本段）
- [x] 2. 后端 `server/index.mjs`：`/api/pan123/share/parse` + `/api/pan123/transfer`（复用 `reuseToPan123`）— `node --check` 通过
- [x] 3. 前端 `src/types.ts` + `src/features/fs/api.ts`：新增 123 转存类型与 endpoints（`parsePan123Share` / `transferPan123Share`）
- [x] 4. 前端 `src/components/ResourceManager.tsx`：资源卡片「转存到123」+ 转存弹窗（分享文件列表/子目录导航 + 目标选择 + 结果）
- [x] 5. 验证：`node --check server/index.mjs` + `npx tsc --noEmit` 均通过

## 验收

- 资源索引 / 搜索结果中 `cloud=123` 的卡片出现「转存到123」按钮；非 123 卡片不显示。
- 转存流程：解析分享 → 展示文件列表（可进入子目录）→ 勾选 → 选目标 123 挂载目录 → 转存 → 返回每项成功/具体失败原因。
- `node --check` 与 `npx tsc --noEmit` 通过。

## 修复记录（点击「转存到123」报错 → 返回 404 页面）

- 现象：点击「转存到123」弹出错误，内容竟是 123 的一整页 404 HTML。
- 根因：分享接口主域名应为 `www.123pan.cn`；原实现用了 `www.123pan.com`（域名已迁移，现返回 404 HTML）。
  `parseJson` 对非 JSON 响应会返回 `{ code: status, message: 原始文本 }`，于是整页 HTML 被当成错误信息透出。
- 修复：`PAN123_WEB_BASE` 与 `Referer` 改为 `https://www.123pan.cn/`；
  同时移除此前猜测的「随机防缓存签名」与 `event/operateType` 冗余参数（实测非必需，与 OpenList `123_share` 驱动一致）。
- 验证：`node --check server/index.mjs` 通过；临时起后端实例实测 `/api/pan123/share/parse`：
  - 无效 key → `{"code":502,"message":"ShareKey格式异常"}`（纯 JSON，不再是 HTML）。
  - 失效 key → `{"code":502,"message":"此分享不存在"}`。
- 注意：后端改动需重启 dev 后端（`npm run dev` 的 server 进程）才生效。

## 修复记录（转存弹窗无法滚动、上下被遮挡）

- 根因：`.modal-overlay` 为 flex 居中且无溢出滚动，弹窗内容（长文件列表）超出视口时上下被裁掉且无法滚动。
- 修复（`src/styles.css`）：
  - `.modal-overlay` 去掉 `align-items/justify-content`，改为 `overflow-y:auto` + `padding`；`.modal` 加 `margin:auto`（标准写法：短内容居中、长内容可滚动）。
  - 新增 `.pansou-list-scroll { max-height:46vh; overflow-y:auto }`，转存弹窗的文件列表独立限高滚动，标题与底部按钮常驻可见。
- 前端 `ResourceManager.tsx`：转存弹窗文件列表加 `pansou-list-scroll`。
- 验证：`npx tsc --noEmit` 通过；Vite HMR 自动生效（无需重启）。

## 增量改动（转存弹窗新增「全选 / 取消全选」）

- 需求：分享目录动辄几十项，逐项勾选太慢，需一键全选。
- 实现（`src/components/ResourceManager.tsx`，`Transfer123Dialog`）：
  - 新增 `selectableFiles = files.filter((f) => !f.isDir && f.md5)`——仅「非目录且 MD5 非空」的文件可秒传（目录无 MD5，不能转存）。
  - 新增 `allSelected`（当前目录全部可转存文件均已勾选）与 `toggleSelectAll()`（全选时逐项写入，反之逐项移除）。
  - 列表头 `pansou-list-head` 右侧加按钮，文案在「全选（N）」与「取消全选」间切换；无可转存文件时不显示。
- 样式（`src/styles.css`）：`.pansou-list-head` 改为 `display:flex; justify-content:space-between`，按钮与「共 N 项」同行分列两侧。
- 验证：`npx tsc --noEmit` 通过；仅前端改动，Vite HMR 自动生效。

## 增量改动（转存时在目标下新建「同名目录」）

- 需求：转存时希望在 123 目标目录下新建一个与分享同名的目录，把文件都放进该目录，避免散落在目标根。
- 可行性：123 开放平台提供建目录接口 `POST https://open-api.123pan.com/upload/v1/file/mkdir`（body `{ name, parentFileId, type:1 }`，返回 `data.dirID`）；OpenList 的 `123_open` 驱动亦使用该接口，故可复用既有凭据实现。
- 实现：
  - 后端 `server/index.mjs`：新增 `pan123Mkdir()`；`pan123ResolveParent()` 增加 `{ create }`，缺失目录时先建再解析（建失败则重列确认，兼容「已存在」）；`reuseToPan123()` 透传 `createMissing`；`/api/pan123/transfer` 接收 `createMissing` 并转发。
  - 前端 `src/features/fs/api.ts`：`transferPan123Share` 入参加 `createMissing?: boolean`。
  - 前端 `src/components/ResourceManager.tsx`：新增 `sanitizeDirName()`（去路径分隔符/控制字符、收敛空白、限长 80）与 `wrapName = sanitizeDirName(shareName || item.title)`；`wrapInDir` 复选框（默认勾选）；`doTransfer` 组装 `dstDir = dstMount/[子目录]/同名目录` 并置 `createMissing = useWrap`。
  - 样式：新增 `.pansou-check`。
- 验证：`node --check server/index.mjs`、`npx tsc --noEmit` 均通过；重启 6177 后端（新 PID），`POST /api/pan123/transfer` 空 items 返回 `{"code":400,"message":"请选择要转存的文件"}`，路由生效。
- 注意（已被下一段「目录名复选框」取代）：该版复选框默认勾选，取消勾选则退回「文件直接放到目标目录」。

## 增量改动（目录名复选框移到名字前）

- 需求：把「新建同名目录」的开关从弹窗底部移到**目录名前面**；语义改为——勾选则以该目录名新建同名目录，未勾选则以默认名新建同名目录（即无论如何都建目录，只是目录名不同）。
- 背景：分享名（`ShareName`）为空时，弹窗顶部仅显示「共 N 项」、面包屑回退为「根目录」，资源名（`南来北往 (2024) 4K WEB-DL EDR […]`）实为分享根下的一项**目录**；其左侧原本是禁用的选择框（目录不可秒传），正好作为该开关的位置。
- 实现（`src/components/ResourceManager.tsx`，`Transfer123Dialog`）：
  - 移除 `wrapInDir` 与底部 `.pansou-check` 复选框；新增 `chosenDirName`（当前被勾选用于命名的目录名）。
  - 派生：`defaultDirName = sanitizeDirName(shareName || item.title)`；`effectiveDirName = sanitizeDirName(chosenDirName) || defaultDirName`。
  - 列表项：目录项的选择框改为「目录命名开关」（勾选即用该目录名，再次点击取消）；文件项选择框保持原「转存勾选」语义。
  - **默认勾选**：进入分享后自动勾选「第一个目录」作为命名来源（`useEffect` 依赖 `share`）；用 `dirTouched` ref 记录用户是否手动操作过，一旦手动点击就不再自动覆盖。
  - `doTransfer`：`dstDir = dstMount/[子目录]/effectiveDirName`，恒 `createMissing = !!effectiveDirName`（即始终建目录）。
  - 底部提示改为「将在目标下新建目录「{effectiveDirName}」…；勾选上方某个目录名可改用该名。」
  - 目录名反色加粗：提示中的目录名用 `<span className="pansou-dirname">` 包裹；`.pansou-dirname` 采用 `background: var(--text)`（浅底）+ `color: var(--bg-row)`（深字）+ `font-weight:700` + 圆角，随主题自动适配。
- 验证：`npx tsc --noEmit` 通过；仅前端改动，Vite HMR 自动生效。

## 增量改动（根目录「全选」复选框，递归选中目录下所有文件）

- 需求：未点击「进入」时（停留在分享根目录、根下是目录而非文件），在「根目录」右侧加一个「全选」复选框，勾选后选中该目录下的所有文件（递归），便于一次性转存整剧集。
- 实现：
  - 后端 `server/index.mjs`：新增 `pan123ListShareAll({ shareKey, pwd })`——BFS 递归遍历根下所有目录，扁平化返回全部文件（仅文件、不含目录；`guard` 上限 500 次防死循环）。`/api/pan123/share/parse` 新增 `recursive` 入参，为真时返回扁平化的 `files`。
  - 前端 `src/features/fs/api.ts`：`parsePan123Share` 入参加 `recursive?: boolean`。
  - 前端 `src/components/ResourceManager.tsx`：新增 `rootAllFiles` / `rootAllSelected` / `rootAllLoading` 状态与 `toggleRootSelectAll()`——勾选时以 `recursive:true` 拉取全部分享文件（过滤有 MD5 的），全部写入 `selected`；取消时仅移除这批文件。勾选框仅在 `trail.length===0 && files.some(isDir)`（根目录且存在子目录）时显示，位于「根目录」chip 右侧。
  - 样式 `src/styles.css`：新增 `.pansou-root-all`（行内 flex、12px、`--text-dim`、hover 变白）。
  - **默认全选**：新增 `rootAllInitRef`，进入分享后（根目录且根下存在子目录）自动触发一次 `toggleRootSelectAll()`，即默认勾选「全选」；用 ref 保证只执行一次，已手动导航/取消后不重复覆盖。
- 验证：`npx tsc --noEmit`、`node --check server/index.mjs` 通过；重启 6177 后端后 `POST /api/pan123/share/parse {"recursive":true}` 返回 `{"code":502,"message":"请提供 123 分享链接"}`，证明新分支生效。

## 修复记录（转存全部失败：123 上找不到目录）

- 现象：点击「转存」后全部 39 集均失败，错误信息为「123 上找不到目录：南来北往 (2024) 4K WEB-DL EDR […]」。
- 根因：建目录接口 `POST /upload/v1/file/mkdir` 的父目录字段名是 **`parentId`**，而 `pan123Mkdir` 误写成 `parentFileId`，123 返回 `{"code":1,"message":"父级ID不能为空"}`；该异常又被 `pan123ResolveParent` 的 `try{}catch{}` 吞掉，重列仍找不到 → 抛出「找不到目录」。
- 修复：`server/index.mjs` 的 `pan123Mkdir` 请求体改为 `{ name, parentId, type: 1 }`。
- 验证：直连 123 开放平台复测——`{name, parentId:0, type:1}` → `{"code":0,"data":{"dirID":39607623}}`；重列根目录可查到该目录；随后 `POST /api/v1/file/trash {fileIds:[dirID]}` 清理成功（`code:0`）。修复后重启 6177 后端。
- 注意：此前定位时在 123 根目录残留了一个测试目录 `南来北往 (2024) 4K WEB-DL EDR [全39集][高码率][杜比全景声][国语][简中硬字幕][213.38G]`（dirID 39723544）；它就是转存的正确目标目录，保留即可，无需删除。

## 优化（转存慢 ~1 分钟 + 结果列表过高）

- 转存慢根因：`/api/pan123/transfer` 逐文件调用 `reuseToPan123`，每个文件都重复「查 storage/list → 取 123 令牌 → 逐级解析父目录 → 秒传 → refresh OpenList 缓存」，39 集串行叠加导致近 1 分钟。
- 后端优化（`server/index.mjs`）：
  - 拆出 `prepareReuseContext()`（只解析一次挂载/令牌/父目录 fileID）与 `reuseWithContext()`（仅发单次秒传），`reuseToPan123()` 作为单文件包装保留（供 `/api/reuse/local`、`runRemoteReuse` 使用）。
  - `/api/pan123/transfer` 改为：上下文只准备一次；文件按并发上限 6 的 worker 池处理；全部完成后统一 `refresh` 一次 OpenList 缓存（不再逐文件刷新）。准备失败则整批标记失败并透出原因。
- 结果列表过高（前端）：
  - `ResourceManager.tsx`：结果项从大卡片（`.pansou-card`，标题+meta 两行、长文件名换行很高）改为紧凑单行 `.pansou-result-row`（徽章 + 文件名单行省略 + 消息），并放入 `.pansou-list-scroll`（限高滚动）。
  - `styles.css`：新增 `.pansou-result-row` / `.pansou-result-name`（flex:1 + ellipsis）/ `.pansou-result-msg`（失败用 `--danger` 红字）。
- 验证：`node --check server/index.mjs`、`npx tsc --noEmit` 通过；已重启 6177 后端。

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。
- 建议的检查点：本清单 5 项全部完成后，由用户确认再提交。

---

# 进度清单 — feral → R2 用 rclone 直传

> 维护人：AI（Trae）。每写完一份文件立刻更新本清单，再开始下一份。
> 状态标记：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已完成。

## 目标

让「feral(SFTP) → R2(S3)」的复制/移动**改用 rclone**，数据在 feral 本机直推 R2，
不经 OpenList 所在 VPS 中转、不经浏览器。

## 约定（已定）

- rclone 运行位置：**feral 本机**（用户裁决）。装到 `~/bin/rclone`，无需 root。
- 触发方式：**自动切换**（用户裁决）——复制/移动时若 `源驱动=SFTP` 且 `对侧驱动=S3`，
  前端改走 rclone 接口；其余照旧走 OpenList `fs/copy`、`fs/move`。
- 进度清单路径：仓库根 `PROGRESS.md`（本文件）。
- rclone remote：由 OpenList 里目标 S3 挂载的 `addition`（endpoint/bucket/access_key_id/
  secret_access_key/region/root_folder）派生，remote 名 `wdm_r2`。
- 配置隔离：只写 `~/.config/rclone/wdm.conf`（仅含本工具的 remote），调用时用
  `--config` 指定，避免污染 feral 上用户已有的 rclone 配置。
- 后端接口：
  - `POST /api/rclone/transfer`，入参 `{ mode, src_dir, dst_dir, dst_mount, names }`，返回 `{ jobId }`。
  - `GET /api/rclone/job/:id` → `{ state, mode, progress, done, total, message, error }`。
  - `POST /api/rclone/setup`，入参 `{ src_dir, dst_mount }`：在 feral 上装 rclone 并写配置（便于一次性准备/验证）。
- 前端：`src/features/fs/api.ts` 加 `startRcloneTransfer` / `getRcloneJob`；`Panel.tsx` 的
  `transfer()` 内自动分流，并用轻量进度提示。

## 任务清单

- [x] 1. 在 `PROGRESS.md` 登记本次任务（本段）
- [x] 2. 后端 `server/index.mjs`：rclone 直传（`s3CredsForMount` / `sshExec` / `ensureRcloneBinary` / `writeRcloneConfig` / `runRcloneTransfer` + 三条路由）— `node --check` 通过
- [x] 3. 前端 `src/types.ts` + `src/features/fs/api.ts`：新增 `RcloneJob` 类型与 `startRcloneTransfer` / `getRcloneJob` endpoints
- [x] 4. 前端 `src/components/Panel.tsx`：`transfer()` 自动分流（SFTP→S3 走 rclone）+ 进度提示（复用 `panel-busy` 角标）
- [x] 5. 验证：`node --check server/index.mjs` 通过 + `npx tsc --noEmit` 通过

## 验收（含前置阻塞）

- 代码：`node --check server/index.mjs` / `npx tsc --noEmit` 通过。
- **前置 1（已完成）**：R2 挂载 endpoint 已为 `https://9884d936ff597cce54b3258ebf66f558.r2.cloudflarestorage.com`
  （ACCOUNT_ID `9884d936ff597cce54b3258ebf66f558`）；实测 `/r2` 可列出 13 项，S3 协议正常，rclone 可用。
- **前置 2**：feral 上需能下载安装 rclone（`curl` + `unzip`/`python3`）；由 `POST /api/rclone/setup` 或首次传输时自动完成。
- **端到端（已通过）**：在 `/feral` 写入 17B 测试文件 → `POST /api/rclone/transfer` → 10 秒内 job 变 `done`，
  `GET /r2` 实测出现该文件（17B）；随后已清理 `/feral`、`/r2` 的测试文件。
- 验证方式：本地 `curl` 线上 `wdm.laybackzzz.com` 接口 + 线上 OpenList API 交叉核对（本机无法直连 feral，但数据链路已真实验证）。

## 关键结论（feral SSH 限制，已踩坑）

- **feral 每一条 SSH 连接只允许一次 `exec`**：在一条连接上连续发第二条 `exec` 会**静默挂起**（不报错、不超时）。
- 因此实现改为：一次传输只建**一条**连接、用**一条** `exec` 跑完整条链路
  （脚本内串起：确保/安装 rclone → heredoc 写配置 → 逐项 `rclone copyto/moveto` → `@done`），
  用 `@install/@config/@transfer/@file/@done` 标记回传阶段进度。
- 其余健壮性：远端命令加 `set -e`、`exec </dev/null`、`curl --connect-timeout/--max-time`；SSH 连接 `readyTimeout` 25s。
- rclone 安装：feral 无 rclone 时自动装到 `~/bin/rclone`（无需 root）；zip 内可执行文件在带版本号目录里，故用通配 `*/rclone` 解压。
- 配置隔离：只写 `~/.config/rclone/wdm.conf`（remote 名 `wdm_r2`），调用时 `--config` 指定，不污染 feral 已有 rclone 配置。

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。
- 建议的检查点：本清单 5 项全部完成后，由用户确认再提交。

---

# 增量改动：百度网盘 → 123 零下载秒传（md5 分支）

## 背景
- 115 挂载直接给 `sha1`，已支持零下载秒传；123 自身给 `md5`。
- **百度挂载**（`/baidu`，BaiduNetdisk）经 OpenList 返回的 `hash_info`/`hashinfo` 全为 `null`，无 hash。
- 但百度官方 `list` 接口（`pan.baidu.com/api/list`）**返回文件 `md5`**，故可零下载走 123 `create`(etag=md5) 复用。
- **夸克** `/quark` 实测：`file/sort`、`file/info`、`fs/get` 均无 sha1/md5，`file/download` 大文件限流（23018）→ 夸克无法零下载，只能「下载算 MD5」兜底。

## 任务清单
- [x] 1. 登记任务（本段）
- [x] 2. 后端 `server/index.mjs` 新增 `baiduMd5ForPath(srcPath)`：按挂载前缀定位 BaiduNetdisk 存储，读取 `AccessToken`，调百度 `list` 分页查同名文件取 md5，校验为合法 32 位十六进制，否则返回空串
- [x] 3. `runRemoteReuse()` 接入：`sha1`/`md5` 都为空时先尝试 `baiduMd5ForPath`，拿到即走 `reuseToPan123({md5})`；取不到再回退「下载算 MD5」
- [x] 4. 验证

## 验证记录
- `node --check server/index.mjs` 通过。
- 临时实例 6188 实测（源 `/baidu/4K/[捷克风光]UHD_PQ_The_Quiet_Czech.ts`，1.31GB，md5 `eefac2581cf3cf0243838413f3427683`）：
  - job 直接进入 `submit`「用源盘 MD5 提交 123 秒传…」——**未下载**；
  - `reuse:true`，fileID `39723577`，总耗时 3.6s，即 123 全局池已有该文件，秒传成功。
- 测试文件已 `/api/v1/file/trash` 删除，刷新后 `/123pan/movie` 恢复 22 项、无残留。
- 百度 md5 存在异常值：部分文件 md5 第 10 位为非 hex 字符（如 `389750668r…`），此类判定非法 → 回退下载兜底。

## 结论
- 百度：**已支持零下载**（有合法 md5 时），命中前提同样是 123 全局池存在同 md5+size 内容。
- 夸克：**做不到零下载**，仅 `file/sort` 之外无 hash 来源；保留「下载算 MD5」兜底。

---

# 实测 — 经阿里云把夸克资源拉到 Feral（中转链路选型）

> 维护人：AI（Trae）。本节记录一次「夸克 → Feral」实测与链路对比结论。

## 环境事实（实测探明）

- **阿里云 139.196.121.33**：本身以 systemd 跑着 **OpenList**（`/opt/openlist`，监听 5244，admin 密码见 `openlist.service.d/override.conf` 的 `OPENLIST_ADMIN_PASSWORD`），并挂了 `/quark`（Quark）与 `/baidu`；装了 `rclone`（`/usr/local/bin`）、`node`、`docker`、`python3`。夸克可达（200），`feral:22222` 从阿里云可达。盘 40G / 剩 32G。
- **生产 OpenList**（`openlist.laybackzzz.com`，Cloudflare 后）7 个挂载：`/baidu /quark /115 /123pan /cos(S3) /feral(SFTP) /r2(S3)`。`/r2` bucket=`isee-videos`。
- **Feral**：`~/bin/rclone` + `~/.config/rclone/wdm.conf`（remote `wdm_r2` → 同一 R2 桶）。家目录在 `/media/sdap/jerry`。**本机 Mac 无法直连 Feral，需经阿里云跳板**（`ssh -J`）。

## 链路与速度（样件：`/quark/夸克网盘功能介绍.mp4`，55,832,546 B，md5 `390f883c…`）

| 段 | 方式 | 结果 |
|---|---|---|
| 夸克 → 阿里云 | 阿里云拉 OpenList 代理直链 `/p/quark/…` | **19.5 MB/s**（2.86s） |
| 阿里云 → Feral | rclone SFTP（22222）直传 | **0.71 MB/s**（75.7s）← **瓶颈** |
| 阿里云 → R2 | rclone S3 上传 | **10.6 MiB/s**（5.6s） |
| R2 → Feral | Feral 侧 rclone `wdm_r2` 拉取 | **~18 MiB/s**（3.0s） |

- 端到端均验证成功：直传文件与 R2 中转文件都落到 Feral，字节数一致（55,832,546）。
- 测试残留已清理：阿里云 `/tmp`、Feral `~/wdm_realtest`、R2 `_wdm_speedtest/`。

## 结论

- **「夸克 → Feral」可行**：把夸克拉取放在**大陆节点（阿里云）**即得 ~19 MB/s；瓶颈完全在「出境最后一跳」。
- **阿里云 → Feral 直传极慢（~0.7 MB/s）**，是阿里云默认国际出口所致。
- **走 R2 中转最快**：夸克 → 阿里云（快）→ R2（10.6 MiB/s）→ Feral（18 MiB/s）。最后一跳由 Cloudflare peering 承载，比直传快 ~15x。
- 推荐链路：**夸克 →（阿里云/大陆节点下载）→ Cloudflare R2 → Feral 侧 rclone 拉**。

## 待办（下一步，可选）

- [ ] 若要做成一键流程：在阿里云放一个「拉夸克代理直链 → 传 R2」的脚本，Feral 侧定时/触发 `rclone copy wdm_r2:…`。
- [ ] 若要大文件：确认 R2 单对象上限与分段（multipart）参数；夸克大文件代理直链的稳定性另测。
- [ ] 阿里云上临时 rclone 配置 `~/.config/rclone/{wdm_aliyun,r2test}.conf` 可复用或清理。

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。

---

# 实测 — 夸克 → blackhost → Feral（对比阿里云中转方案）

> 维护人：AI（Trae）。本节记录以 blackhost 作中转节点拉夸克、再直传 Feral 的实测与对比结论。
> 样件同上一节：`/quark/夸克网盘功能介绍.mp4`，55,832,546 B，md5 `390f883c…`。

## 环境事实

- **blackhost**（`45.12.60.41`，`.env` 的 `BLACKHOST_*`）：Debian 12，root，2 核，根分区 38G 剩 35G。
  工具仅 `curl/wget/python3/ssh/scp/sftp`，**无 rclone/aria2c/node/docker**。
  地理实测为**东京（Japan, Tokyo, AS12989 Black HOST Ltd）**，非欧洲。
- **被墙**：`45.12.60.41:22` 从中国大陆（阿里云 / 本机）不可达（check-host.net 海外 8 节点全部可达）。
  本次全程靠「Mac→阿里云→Feral(端口转发 `-L 127.0.0.1:2222:45.12.60.41:22`)→blackhost」隧道操作，生产上不可用此路径。

## 链路与速度

| 段 | 方式 | 结果 |
|---|---|---|
| 夸克 → blackhost | blackhost 拉 OpenList 签名直链 `/p/quark/…`（现取现用） | 55,832,546 B / 0.196s / **285 MB/s**，但为 **Cloudflare NRT 缓存命中**，非真实夸克源速度 |
| blackhost → Feral | blackhost 侧 `scp -P 22222` 直传（东京→英国） | 55,832,546 B / 13.44s / **3.96 MiB/s** ← 真实瓶颈 |
| 落盘校验 | size 55,832,546 + md5 `390f883c…` 一致 | 完整性 OK |

## 结论

- **「夸克 → blackhost → Feral」不如「夸克 → 阿里云 → R2 → Feral」**：
  1. blackhost 在东京，对夸克仍是海外 IP，首拉会限速；测出的 285MB/s 只是 CF 缓存假象，不代表真实回源速度。
  2. 最后一跳 **东京 → 英国 Feral 仅 3.96 MiB/s**，跨境 RTT 长、单流带宽低，成为硬瓶颈。
  3. 对比已测最优（上一节）：阿里云拉夸克 ~19.5 MB/s、R2 上传 10.6 MiB/s、R2→Feral ~18 MiB/s，高出一个数量级。
- blackhost 到国内被墙，无法作为生产中转；**推荐链路仍为：夸克 →（大陆节点）→ R2 → Feral 侧 rclone 拉**。

## 清理

- 已清理：blackhost `/tmp/quark_bh.mp4`、`/tmp/qb.part`、`/tmp/fap.sh`；Feral `~/wdm_bh_realtest.mp4`；本地隧道与临时脚本。

---

# 修复记录 — feral 复制到 R2 报错 `Connection lost before handshake`

## 现象
- 面板中 feral(SFTP) → R2(S3) 复制/移动，弹窗报红：`Connection lost before handshake`。

## 根因
- 该字符串来自 `ssh2`（`node_modules/ssh2/lib/client.js:753`）：TCP 已连上，但**对端在发送 SSH banner 之前就断开**，即握手前掉线。
- 全链路中唯一的 SSH 连接是「VPS → feral（22222）」，故是 feral 侧在握手前断开了连接。
- 触发条件：feral 对短时间内的多次/并发 SSH 建连做限流（sshd `MaxStartups` 在认证前按概率丢弃连接）。后台 MD5 扫描（`sshListTodoVideos` / `sshHashMany`）与复制传输（`sshSession`）各自独立建连，接近同时发生时先到的被丢。
- 原有 `sshSession` 一次性建连、无重试，被丢即整单失败。

## 修复
- `server/index.mjs` 拆分 `sshSessionOnce()`（单次建连）+ `sshSession()`（带退避重试）。
- 仅对**握手前掉线**（`Connection lost before handshake` / `ECONNRESET` / `Timed out while waiting for handshake`）重试：默认 4 次、间隔 5s。此时尚未执行任何命令，重连不会产生重复传输。
- 其它错误（如认证失败）不重试，直接透出。

## 验证
- `node --check server/index.mjs` 通过。
- 本机 Mac 无法直连 feral，端到端需部署后实测（重启后端 Node 进程生效）。
- 若后续 `计算MD5`（`sshRunMd5`）或后台扫描也偶发同类报错，可按同样方式给对应建连加重试。

---

# 进度清单 — 123 盘 strm 管理系统（新 Tab）

> 维护人：AI（Trae）。每写完一份文件立刻更新本清单，再开始下一份。
> 状态标记：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已完成。

## 目标

在「挂载管理」右侧新增一个「123盘strm管理系统」Tab，提供完整系统：
**选 123 源目录/单文件 → 递归扫描 → 生成 `.strm` → 上传到目标挂载（可多个）→ 任务进度与失败明细**。
strm 内容放**自建接口** `/api/stream/resolve`（接口间接层，形态 A：302 跳转到最新直链，strm 无需随鉴权变化重刷，本服务不承担播放流量）。

## 约定（已定）

- 前端入口：`src/components/StrmManager.tsx`；Tab 注册在 `src/App.tsx`（`View` 增加 `'strm'`）。
- 源侧：以 `123 Open` 挂载为浏览根；支持**按目录选择（递归）**和**按目录下单文件选择**；源侧含「电视剧」「纪录片」等分类由目录结构体现。
- 目标侧：从 OpenList 挂载列表里选，**可多选**；可再填一个可选「目标子目录」（对所有目标生效）。
- strm 内容：`<STRM_PUBLIC_BASE>/api/stream/resolve?path=<源文件路径>&sign=<HMAC>`。
- 签名密钥：env `STRM_SIGN_SECRET`，缺省回退 `OPENLIST_TOKEN`，再回退字面量 `wdm-strm`。
- 对外基址：env `STRM_PUBLIC_BASE`，缺省 `https://wdm.laybackzzz.com`。
  - **2026-12-02 统一裁决**：本地 dev / Vultr 生产 / 阿里云 三处均显式设为 `https://139.196.121.33`（阿里云 443 → 3001），
    避免各实例各写各的基址（此前「大明风华=旧域名、走向共和=IP」即由此产生）。
    落地位置：本地 `.env`+`.env.development`；阿里云 `/opt/web-disk-manager/.env`（原 `http://` → `https://`，已重启 systemd）；
    Vultr `/opt/web-disk-manager/.env`（新增，已 `pm2 restart`）。
  - 存量 strm 已于同日重刷：COS 中 62 个旧域名 strm（`/剧集/大明风华.../`）就地替换基址为 IP（sign 不变，仍有效）；全库复扫 0 个旧域名残留。
- 生成规则：只对视频扩展名（mkv/mp4/ts/avi/mov/wmv/flv/m4v/webm/mpg/mpeg/rmvb/iso）生成；`xxx.mkv` → `xxx.strm`。
  - 目录源：镜像相对目录结构到每个目标。单文件源：直接放目标根（不镜像）。
- 后端接口：
  - `POST /api/strm/scan` `{ dir }` → `{ total, files:[{path,name,size}] }`（递归、仅视频）。
  - `POST /api/strm/generate` `{ sources:[{path,isDir}], dstDirs:[string] }` → `{ jobId }`。
  - `GET /api/strm/job/:id` → `{ state, phase, done, total, created, message, errors:[{name,message}] }`。
  - `GET /api/stream/resolve?path=&sign=` → 校验 `sign` 后取 `pan123DirectLink(path)`，返回 **302 跳转**到最新直链（形态 A）。
- 关键约束：接口必须返回 302 或媒体流（不能返回 JSON）；根目录(ID=0)不支持直链，源须为已启用直链空间的子目录。

## 任务清单

- [x] 1. 在 PROGRESS.md 登记本次任务（本段）
- [x] 2. 后端 `server/index.mjs`：strm 扫描/生成/任务轮询 + `/api/stream/resolve` 代理流
- [x] 3. 前端 `src/types.ts`：新增 strm 类型
- [x] 4. 前端 `src/features/fs/api.ts`：新增 strm endpoints 与 hooks
- [x] 5. 前端 `src/components/StrmManager.tsx`：源浏览/多目标选择/进度与失败明细
- [x] 6. 前端 `src/App.tsx`：在「挂载管理」右侧接入新 Tab
- [x] 7. 前端 `src/styles.css`：新增 strm 页面样式
- [x] 8. 验证：`node --check server/index.mjs` + `npx tsc --noEmit`

## 完成记录

- 前端 Tab：「挂载管理」右侧新增「123盘strm管理系统」；`View` 增加 `'strm'`，路由渲染 `StrmManager`。
- `StrmManager.tsx`：源侧以 123 Open 挂载为浏览根（无则回退全部挂载），支持勾选目录（递归）与单个视频文件；
  目标侧多选挂载 + 可选统一子目录；任务进度条、成功/失败计数与失败明细列表。
- 验证：`node --check server/index.mjs` 通过；`npx tsc --noEmit` 退出码 0。
- 部署注意：新增 env（可选）`STRM_PUBLIC_BASE`（缺省 `https://wdm.laybackzzz.com`）、`STRM_SIGN_SECRET`（缺省回退 `OPENLIST_TOKEN`）；
  后端改动需重启 Node 进程生效；strm 内指向接口地址，需保证该域名可被 Emby 客户端访问。

### 追加修改（源统计＝目录下所有视频）

- 目录源在后端本就递归展开（`listDirRecursive`）；此前「源」行文案把目录计为 1 项，易误解。
- 现选中目录时前端调用 `/api/strm/scan` 递归统计其下视频数，chip 显示「N 个视频」，汇总行显示「共约 N 个视频文件（统计中…）」。
- 文件：`src/components/StrmManager.tsx`（`dirCounts`、`countDir`、`toggleSource`、汇总文案）、`src/styles.css`（`.strm-chip-count`）。`npx tsc --noEmit` 通过。

### 追加修改（目标侧改为可逐层进入的目录浏览器）

- 需求：目标挂载那里，目标对象要能像源侧一样点击进入下层目录，而不是只列挂载根。
- 状态改动：原 `dstMounts: string[]` / `dstSub: string` 改为 `dstStorage` / `dstPath` / `targets: string[]`。
- 新增：`dstListQuery`（列当前目标目录，仅目录）、`dstRoot/dstCrumbs/canDstUp`、`switchDst`（切换挂载并重置到根）、`isTarget`、`toggleTarget`；`dstDirs = targets` 直接作为多目标目录传给后端。
- 目标侧 JSX：挂载 `<select>` + breadcrumbs（「返回上级」+「＋ 选为当前目录 / ✕ 取消当前目录」）+ `.strm-browse` 仅目录列表（点击目录名进入下层、勾选框选中该目录）+ `.strm-selected` 目标 chips（可删）。
- 汇总行目标数改为 `targets.length`。
- 文件：`src/components/StrmManager.tsx`；`src/styles.css` 复用既有 `.strm-crumbs/.strm-mini-btn/.strm-browse/.strm-row/.strm-selected` 等类（`.strm-dsts/.strm-dst/.strm-dst-path/.strm-input` 已弃用，暂留）。
- 验证：`npx tsc --noEmit` 通过（TSC OK）；待浏览器验证。

### 追加修改（目标侧下层目录同时显示子目录与文件）

- 需求：目标侧进入下层目录后，要显示子目录和所有文件（此前仅显示目录）。
- `dstItems` 过滤逻辑改为含文件，并按「目录优先、再按名」排序（与源侧一致）。
- JSX：目录行保持「勾选框 + 点击进入下层 + 目录」；文件行显示「禁用勾选框（title=仅目录可设为上传目标）+ 🎬/📄 图标 + 文件名 + 大小」，不可选中为目标。
- 空态文案由「无子目录」改为「空目录」。
- 文件：`src/components/StrmManager.tsx`；`npx tsc --noEmit` 通过。

### 追加修改（源目录 → 目标下新建同名子目录）

- 需求：选择**源目录**生成 strm 时，应在目标目录下新建一个与源目录**同名**的子目录，把该源生成的 strm 全部放进这个新子目录（原实现是直接平铺写入目标目录根）。
- 后端 `server/index.mjs`（`runStrmJob`）：
  - 目录源分支的 `relDir` 由「源目录内相对路径」改为「**源目录名 + 源内相对子目录**」：
    `const dirName = baseName(base); const sub = parentDir(f.path).slice(base.length).replace(/^\/+/, ''); const relDir = sub ? joinPath(dirName, sub) : dirName`。
  - 效果：`/123pan/tv/走向共和 (2003) {tmdb-66498}` → 写入 `/cos/Emby/剧集/走向共和 (2003) {tmdb-66498}/xxx.strm`；源内嵌套子目录结构保留（如 `…/Season 1/xx.strm`）。
  - 单文件源不变（仍直接写入目标目录根）。
- 前端 `src/components/StrmManager.tsx`：新增 `writePreview`（目录源＝`joinPath(dst, basename(源))`，文件源＝`dst`），汇总行「将写入」改为展示 `writePreview.join('、')`，与实际落点一致。
- 验证：`node --check server/index.mjs`、`npx tsc --noEmit`、`npm run build` 均通过。
- 注意：后端改动无热重载，本地/生产须重启 Node 进程生效。

### 追加修改（resolve 由形态 B 代理改为形态 A 302）

- 裁决（用户）：`/api/stream/resolve` 改为 **302 跳转到真实直链**（形态 A），而非反向代理流。
  - 动机：strm 只认固定接口地址，123 鉴权/签名变化时**无需重刷 strm**；且客户端 302 后直连 123，**本服务不承担播放流量**。
- 代码：`server/index.mjs` 的 `GET /api/stream/resolve` 去掉 `fetch(realUrl)` + `Readable.fromWeb(...).pipe(res)`，改为 `res.redirect(302, realUrl)`；随之删除 `import { Readable } from 'node:stream'`（已无其它引用）。
- 实测结论（2026-12-01，本地 `PORT=6178` 跑真实 123 挂载 `/123pan`）：
  - 样本：`/123pan/tv/大明风华…/…S01E42….mp4`（6.98 GB）。
  - `GET /api/stream/resolve?path=&sign=` → **302 Found**，`Location` 为真实 123 直链（`*.cdn.123clouddisk.com`）。
  - 跟随 302 且带 `Range: bytes=0-1023` → 最终 **206 Partial Content**（`Content-Range` 正确，说明 seek 可用）。
  - 直链**不带** `Referer` 与**带** `Referer: https://www.123pan.com/` 均返回 206 → 当前 123 侧**未启用 Referer 防盗链**，302 方案无 403 风险。
    - ⚠️ 此结论仅适用于**未开 URL 鉴权**时；用户随后开启了鉴权，见下方「123 直链 URL 鉴权」小节。
  - 错误签名 → **403**（自签名校验生效）。
  - 结论：形态 A（302）端到端可用，VPS 不承担播放流量，strm 无需随鉴权变化重刷。
- 部署（2026-12-01，`bash scripts/deploy-to-vps.sh`）：生产 `/opt/web-disk-manager` 已更新，远端 `server/index.mjs` md5=`a060186cebfed0eb06413e4955dd858d`（与本地一致），pm2 `web-disk-manager` online，站点 HTTP 200；远端校验 `res.redirect(302` 存在、`Readable.fromWeb` 已移除、坏签名返回 403。备份 `…bak.20261201-155131`。
  - 注意：首次部署因**阿里云跳板短时 SSH 限流**（`Connection closed by UNKNOWN port 65535`）在 4/4 失败，未生效；等待约 45s 后重跑成功。后续连续 SSH 操作需留意此限流。

### 追加修改（123 直链 URL 鉴权：调用方签名）

- 背景：用户在 123「直链 → 基础功能配置 → URL鉴权」**开启了鉴权**（密钥 `snaketzy123`）。
  - 现象：开放平台 API `/api/v1/direct-link/url` 返回的直链**不带 `auth_key`**；裸链请求 CDN → **403**（`{"code":1026,"message":"鉴权失败,未发现 auth_key"}`）。
  - 结论：123 的 URL 鉴权需**调用方自行签名**并追加 `auth_key`（API 只给基础 URL）。
- 算法（实测确认）：`auth_key = <expire>-<rand>-<uid>-<md5(解码后的URL路径-expire-rand-uid-鉴权密钥)>`；`uid` 取直链路径首段（= 账号 UID）。
  - 路径必须用 **URL 解码后** 的：用 percent-encoded 路径签名会 403；去掉 uid 前缀也会 403。
- 代码：`server/index.mjs` 新增 `pan123SignDirectLink()`，在 `pan123DirectLink()` 返回前签名；常量 `PAN123_AUTH_KEY`（缺省则不签名，向后兼容）、`PAN123_AUTH_TTL`（默认 21600s）。
- 配置：`.env` 新增 `PAN123_AUTH_KEY=snaketzy123`（可选 `PAN123_AUTH_TTL`）。
- 实测（2026-12-01，本地 `PORT=6199`）：`/api/pan123/direct-link` 返回带 `auth_key`；签名直链 Range → **206**；`/api/stream/resolve` 302 跟随 → **206**；过期签名（expire=过去）→ **403**、有效 → **206**（有效期确实生效）。
- 生产部署（已完成，2026-12-01）：`bash scripts/deploy-to-vps.sh` 推送含签名的 `server/index.mjs`（远端 md5 `caf3ec63d4e87468f8c7f03a5be51e0d`，pm2 online，站点 HTTP 200）；VPS `/opt/web-disk-manager/.env` 追加 `PAN123_AUTH_KEY=snaketzy123`（deploy 脚本不含 `.env`，需手动补）并 `pm2 restart web-disk-manager --update-env`。
  - 生产实测（`https://wdm.laybackzzz.com`，样本 `/123pan/movie/Crash.1996.UHD.BluRay.2160p.10bit.HDR.DTS-HD.MA.5.1.x265-beAst.mkv`）：`/api/pan123/direct-link` 返回带 `auth_key`；签名直链 `Range` → **206**；`/api/stream/resolve` → **302**（Location 带 `auth_key`）→ 跟随 `Range` → **206**；坏签名 → **403**。

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。
- 建议的检查点：本清单 8 项全部完成后，由用户确认再提交。

---

# 修复记录 — 大目录同挂载移动「HTTP 502: read ETIMEDOUT」（后端异步 job + 前端轮询）

## 现象
- 本地 localhost:5177，源 `/cos/Emby` → 目标 `/cos/Emby/电影` 点「移动」，弹红条 **「移动失败：HTTP 502: read ETIMEDOUT」**。
  （此前同一操作表现为「移动中…长时间不消失」并被 Cloudflare 以 524 掐断。）

## 根因（本会话实测）
- COS(S3) 无原生 rename，同挂载移动 = copy + delete，大目录耗时可达 2 分钟以上。
- 查看线上 OpenList 日志：`/api/fs/move` 请求**恰好 2m0s（120s）后被取消**
  （`RequestCanceled: request context canceled / caused by: context canceled`），返回 200 但移动未执行；前端拿到 **HTTP 502 read ETIMEDOUT**。
- grep 全仓库确认**我们代码里没有任何 120s 超时**（无相关 AbortController / timeout）；
  Nginx 侧 `proxy_read_timeout` 也是 3600s。故 120s 来自**中间网络层**（NAT/防火墙/Cloudflare 空闲连接掐断）——
  只要浏览器/中间层挂着一个 100s+ 的请求就必然被掐。
- 结论：**彻底解法 = 后端持有长请求 + 前端轮询**，不让浏览器一直挂着长连接。

## 修复
- 复用既有异步任务模式（`reuseJobs` / `strmJobs` / `rcloneJobs`：内存 `Map` + `crypto.randomUUID()`）：
  - **后端 `server/index.mjs`**：
    - `olFetch()` 增加 `req.on('socket', (socket) => socket.setKeepAlive(true, 15000))`——
      大对象移动/复制期间 OpenList 侧不发送任何字节，开 TCP keepalive 避免 NAT/防火墙把空闲连接掐断。
    - 删除同步转发的 `app.post('/api/fs/copy', forward(...))` 与 `app.post('/api/fs/move', forward(...))`；
      新增 `transferJobs` Map + `runFsTransfer()` + `POST /api/fs/transfer`（校验参数 → 建 job → 立即返回 `{jobId}`，实际调用在后台跑）
      + `GET /api/fs/transfer/:id`（返回 `{ state, mode, message, taskCount, result }`）。
  - **前端 `src/types.ts`**：新增 `FsTransferJob` 接口。
  - **前端 `src/features/fs/api.ts`**：删除 `FsMoveCopyResponse`；`copy`/`move` mutation 替换为
    `startTransfer`（`POST fs/transfer`）+ `getTransferJob`（`GET fs/transfer/:id`）；
    导出改为 `useStartTransferMutation` / `useLazyGetTransferJobQuery`。
  - **前端 `src/components/Panel.tsx`**：`transfer()` 改为「`startTransfer` 拿 jobId → 每 1s `getTransferJob` 轮询」：
    - running 时显示「{移动|复制}中：{message}（已 Ns，大目录可能需 1–2 分钟）」；
    - done 且有 `taskCount>0` → 「已提交{移动|复制}任务（N 项），进度见底部任务栏」，否则「{移动|复制}完成」；
      随后立即 + 2s + 5s 三次 `invalidateTags(['List'])` 兜底刷新；
    - error → 红条透出 `job.message`。
    - 未返回 jobId 时提示「后端未返回任务号，请先重启后端使新接口生效」。

## 验证
- `node --check server/index.mjs` 通过；`npx tsc --noEmit` 通过；`npm run build` 通过。
- 本地端到端（重启 dev 后端后）：
  - `POST /api/fs/transfer` 空参 → `{"code":400,"message":"参数不完整"}`；`GET /api/fs/transfer/nonexistent` → `{"code":404,"message":"任务不存在或已过期"}`。
  - 真实冒烟：建 `/cos/_wdm_transfer_test.txt` → `POST /api/fs/transfer`（move `/cos` → `/cos/Emby/电影`）拿到 jobId →
    轮询变 `done`（`"Move operations completed immediately"`，`taskCount:0`，同步完成形态）→ 源目录已无该文件、目标目录出现该文件 → 已 `remove` 清理。
- 生产端到端（Vultr）：新接口 400/404 行为一致；`/api/fs/list?path=/cos` 与公网 `https://wdm.laybackzzz.com/api/fs/transfer` 均正常。

## 生产部署（已完成，2026-12-01）
- 备份：`/root/backups/wdm-pre-async-20261201-142613.tgz`（含旧 `server/index.mjs` + `.env` + `dist`）。
- `scp server/index.mjs` → `/opt/web-disk-manager/server/`；`rsync -az --delete dist/` → `/opt/web-disk-manager/dist/`。
- `pm2 restart web-disk-manager`（id=1，status online，unstable restarts 0）；日志确认 `直连源站 http://127.0.0.1:5244`。
- 生产 `.env` 的 `OPENLIST_URL` 本就是 `http://127.0.0.1:5244`，`OPENLIST_ORIGIN=http://127.0.0.1:5244`（同机）。

## 遗留
- 测试数据：`/cos/Emby/电影/test6.mp4`（2.25GB）已按用户指示删除，该目录现为空。
- 其余 `mkdir/rename/remove/newFile` 仍为同步转发（`forward`），未改为异步 job；若后续也出现长耗时再评估。
- 后端改动**无热重载**，本地/生产均须重启 Node 进程才生效。

---

# 结论与方案 — 38GB 大文件同挂载移动卡住（>170s）根因重判

> 用户指令：「补结论和方案」。此前「OpenList 不支持 >5GB 复制」的假设**已被源码推翻**，本节为修正后的结论与方案。

## 一、已确认的事实（源码级，v4.2.10）

1. **OpenList 支持 >5GB 服务端复制**（推翻旧假设）。
   - `drivers/s3/util.go`：`copyFile()` 内 `if size > maxCopyObjectSize(=5GB) { return d.copyFileMultipart(...) }`；
     `copyFileMultipart()` 走 `HeadObject → CreateMultipartUpload → 循环 UploadPartCopyWithContext(CopySourceRange) → CompleteMultipartUpload`。
   - 即 38GB 同挂载（同桶）复制 = 服务端分片复制（约 380 片 × 100MB），数据 COS↔COS，不经 OpenList。
2. **同挂载 move/copy 是「同步执行」，不产生异步任务**。
   - `internal/fs/copy_move.go` `transfer()`：`if srcStorage.GetStorage() == dstStorage.GetStorage()` 时直接
     `op.Move/op.Copy(...)` 并 `return nil, err`（不建 task）；仅当 src≠dst 或驱动返回 NotImplement/NotSupport 才走异步 task。
   - `server/handles/fsmanage.go` `FsMove/FsCopy`：拿到 nil task 即回 `"Move operations completed immediately"`。
   - 与本文件既有冒烟一致（小文件同挂载 move：`taskCount:0`、同步完成形态）。
3. **OpenList 自身 HTTP 服务无写超时**：`internal/bootstrap/run.go` → `http.Server{Addr, Handler}`，未设 Read/Write/IdleTimeout。
4. **WDM 后端 transfer 路径无客户端超时**：`server/index.mjs` `runFsTransfer → olJson → olFetch`，只有 `socket.setKeepAlive(true,15000)`，无 `AbortSignal/setTimeout`（361/392 行的 20s/40s 仅用于 115 扫码）。

## 二、根因判断

- 触发链：38GB 同挂载移动 → OpenList 在 HTTP handler 内**同步**做服务端分片复制 → 单次 HTTP 请求需数分钟，**期间不向客户端发送任何字节**。
- **WDM→OpenList 链路上存在一个约 2 分钟的空闲/超时组件**；到点断开 → gin 请求 context 取消 → `op.Move(ctx)` 中止 → 分片被丢弃、未 `CompleteMultipartUpload` → **目标目录始终为空**；因本就是同步执行，**OpenList 不留下任何任务**（解释 `/api/task/move|copy/undone` 为空）。
- 故旧「异步 job」修复只解决了「浏览器→WDM」的长连接，**未解决「WDM→OpenList」的长连接**，问题依旧。
- **已排除**：OpenList 的 >5GB 能力短板（不存在）、OpenList 服务端超时（未设置）、WDM 客户端超时（未设置）。
- **待定位的最后一环**（这条 ~2 分钟超时落在哪）候选：
  1. **Vultr Nginx 的 OpenList vhost（:80）** 的 `proxy_read_timeout/send_timeout`（dev 经 `OPENLIST_ORIGIN=http://45.32.56.92` 走此层）；
  2. **Cloudflare**（仅当链路实际经 `openlist.laybackzzz.com` 回源）；
  3. 链路中间 NAT/防火墙（可能性低，已开 15s TCP keepalive）。
  - 注意：生产 `.env` 为 `OPENLIST_ORIGIN=http://127.0.0.1:5244`（loopback，无代理）。**若 38GB 复现是在生产上，则第 1/2 项不成立，需转向排查 COS 侧分片复制是否被限速/限并发。**

## 三、方案

- **方案 A（推荐，根治）— 让 WDM→OpenList 链路无空闲超时**：
  - 生产：保持 `OPENLIST_ORIGIN=http://127.0.0.1:5244`、`OPENLIST_HOST=`（空），loopback 直连无代理；**先在生产复现验证**（若生产也卡，见第四节）。
  - 本地 dev（源站仅开放 80，必走 Vultr Nginx）二选一：把该 OpenList vhost（:80）的 `proxy_read_timeout / proxy_send_timeout / send_timeout` 全设 `3600s`；或改用阿里云中继 `OPENLIST_ORIGIN=http://139.196.121.33:8080` + `OPENLIST_HOST=openlist.laybackzzz.com`（该入口已有 3600s）。
- **方案 B（备选，规避同步长请求）— 制造「跨存储」让 OpenList 走异步 task**：
  同挂载=同步、跨存储=异步。把同一 COS 桶再挂载一份（如 `/cos2`），则 `/cos → /cos2` 移动走异步任务，WDM job 立即返回 `tasks`，不受任何 HTTP 超时影响。代价：多一份挂载、语义变绕，仅当方案 A 无法落地时用。
- **方案 C（体验）**：前端对超大文件移动明确提示「后台进行中，可能数分钟」，避免误判卡死。

## 四、验证与取证（上生产机需用户明确同意）
- **先复现（不改动）**：对同一大文件发起同挂载 move，`curl -v` 直打 OpenList（绕过 WDM），观察 >2 分钟时是否被断开。
- 关键取证（前次 SSH 生产已被安全策略拒绝，**须用户明确同意后**执行）：
  - Vultr Nginx 配置：`grep -R "proxy_read_timeout\|send_timeout\|proxy_send_timeout" /www/server/panel/vhost/nginx/ /etc/nginx/`；
  - OpenList 日志 `/opt/openlist/data/log/log.log` 中该请求完整堆栈（确认取消来源是「client closed」还是「COS 侧错误」）；
  - 若为 COS 侧：确认分片复制是否报错/被限并发。

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。

---

# 进度清单 — Emby 控制面板（新 Tab）

> 维护人：AI（Trae）。每写完一份文件立刻更新本清单，再开始下一份。
> 状态标记：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已完成。

## 目标

在「123盘strm管理系统」下方新增「Emby 控制面板」Tab，用于操作 VPS 上的 Emby 服务器：
**列出/查看媒体库、刷新媒体库、新建/删除媒体库、增删媒体库目录**；并在下方展示**系统层 rclone 挂载与服务状态**，支持**重启服务**（不做挂载增删改）。

## 已探明的 Emby 连接信息（SSH 自动探测结论）

- 访问地址：对外 `http://139.196.121.33:5177`；服务器本机 `http://127.0.0.1:5177`（容器端口映射 `5177→8096`）。
- 版本 / 标识：`Version=4.10.2.0`，`ServerName=XieZHEba`，`Id=42bbaa80eecd431e89020c55581e8546`。
- API Key：`992175ec215e48b58bb7e882d35317e4`（`authentication.db` 的 `Tokens_2` 表，`AppName=trae`、`UserId=NULL`），已验证有效。
- 部署形态：Docker 容器 `emby`（`linuxserver/emby:latest`），与 OpenList 同机（阿里云 `139.196.121.33`）。
- 现有媒体库（2）：`COS Emby`（movies，路径 `/media/cos-emby`，itemId=248）、`Emby-cdn`（movies，路径 `/media/emby-cdn`，itemId=380）。
- 系统层：`rclone-emby.service`（`cos:tencent-cloud-bucket-hk-1532038098/Emby` → `/srv/emby-cos`）、`rclone-emby-cdn.service`（`Emby-cdn` → `/srv/emby-cdn`）均 active/running；`emby-tmdb-hosts.service` inactive。
- **生产 Web 管理器 = Vultr `45.32.56.92`**（pm2 应用 `web-disk-manager`，目录 `/opt/web-disk-manager`，公网 `wdm.laybackzzz.com`）。阿里云另有一份滞后的、非公网的实例（systemd），本任务不部署到阿里云。
- **跨机部署**：面板（Vultr）跨机访问 Emby（阿里云）——`EMBY_URL=http://139.196.121.33:5177`、`EMBY_SSH_HOST=139.196.121.33`。

## 约定（已定，用户裁决）

- 面板位置：「123盘strm管理系统」右侧/下方新增 Tab。
- Emby 地址与 API Key 来源：SSH 上 VPS 自动探测（已探明）。
- 「Emby 目录挂载」含义：两者都要——既管 Emby 媒体库目录路径，又管 VPS 系统层 rclone/systemd 挂载（后者仅查看 + 重启）。
- 面板操作：列出/查看媒体库、刷新媒体库、新建/删除媒体库、增删媒体库目录；系统层查看 + 重启服务。

## 任务清单

- [x] 1. 在 PROGRESS.md 登记本任务（本段）
- [x] 2. 后端 `server/index.mjs`：Emby 代理（10 个端点）+ SSH 系统状态采集/重启（白名单）
- [x] 3. 前端 `src/types.ts`：新增 Emby 类型
- [x] 4. 前端 `src/features/fs/api.ts`：新增 Emby endpoints 与 hooks，tagTypes 增 `'Emby'`
- [x] 5. 前端 `src/components/EmbyManager.tsx`：新建面板组件
- [x] 6. 前端 `src/App.tsx`：新增 Tab + 渲染分支
- [x] 7. 前端 `src/styles.css`：新增 Emby 样式
- [x] 8. `.env` / `.env.development` / `.env.example`：新增 `EMBY_*` 配置
- [x] 9. 验证：`npx tsc --noEmit` + `node --check server/index.mjs` + `npm run build`
- [x] 10. 生产部署（Vultr）+ nginx vhost `emby.laybackzzz.com` 反代 Emby(5177)

## 部署与验证记录（2026-12-02）

- **部署目标纠正**：上一轮误判主部署机为阿里云并部署失败（缺 `ssh2` 依赖 → systemd 崩溃循环），已从备份回滚，阿里云恢复 `active`。经公网哈希/接口比对确认**生产机为 Vultr `45.32.56.92`**，据用户裁决「仅 Vultr（生产）」改走 `scripts/deploy-to-vps.sh`。
- **Vultr `.env`** 追加：`EMBY_URL=http://139.196.121.33:5177`、`EMBY_API_KEY=…`、`EMBY_SSH_HOST=139.196.121.33`、`EMBY_SSH_PORT=22`、`EMBY_SSH_USER=root`、`EMBY_SSH_PASSWORD=…`。
- **部署**：`bash scripts/deploy-to-vps.sh` 成功（build → 经跳板 `139.196.121.33` 上传 → 备份 `/opt/web-disk-manager.bak.*` → 替换 → `npm install --omit=dev` → `pm2 restart` → 冒烟 200）。公网资源 `index-jub_3spx.js` / `index-Cjlqe3u_.css`。
- **接口冒烟（Vultr 本机 `127.0.0.1:3001`）**：`/api/emby/config` → `{"url":"http://139.196.121.33:5177","hasKey":true,"hasSsh":true}`；`/api/emby/libraries` → 2 库；`/api/emby/info` → `XieZHEba 4.10.2.0`；`/api/emby/system/status` → 跨机 SSH 成功（2 个 rclone 服务 active、容器 running、2 处挂载 mounted）。
- **nginx vhost**：`emby.laybackzzz.com` 源站为 **Vultr**（宝塔 nginx 1.28.3，vhost 目录 `/www/server/panel/vhost/nginx/`）。新增 `emby.laybackzzz.com.conf`，`proxy_pass http://139.196.121.33:5177`。
  - **坑：阿里云 ICP 拦截**。回源若沿用域名 Host（`$host`），阿里云对未备案域名返回 403「Non-compliance ICP Filing」。修正为 `proxy_set_header Host 139.196.121.33:5177;`（固定 IP:端口）后正常。
  - 验证：`https://emby.laybackzzz.com/System/Info/Public` → Emby JSON；`/` → 302 → `/web/index.html`（标题 `XieZHEba`）。
  - 阿里云侧 `emby.conf`（此前按旧假设创建）已移除，避免双份 vhost 混淆。

## 接口清单（后端 `/api/emby/*`）

- `GET /config`、`GET /info`、`GET /libraries`、`POST /libraries`、`DELETE /libraries`、`POST /libraries/paths`、`DELETE /libraries/paths`、`POST /refresh`、`GET /system/status`、`POST /system/restart`。

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。

---

# 进度清单 — 跨仓库 Emby 信息收集落库

> 维护人：AI（Trae）。每写完一份文件立刻更新本清单，再开始下一份。
> 状态标记：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已完成。

## 目标

将 `/Users/jerry/Working/芮智联睿/Repositories` 下**各项目中与 Emby 相关的文档与配置信息**收集汇总，落库为本项目的单份资产文档。

## 约定（已定，用户裁决）

- 收录范围：**排除 `ai-emby` 仓库**（系独立的 Emby 兼容服务端，用户明确忽略）。
- 收录深度：**文档为主**——只收 md / README / 设计文档 + 配置示例，忽略源码细节。
- 输出形态：**单份汇总文档**。
- 现有文档处理：把本项目既有两份 Emby 文档**整合进汇总正文**并注明来源；**原文件保留、不改动**。
- 产出路径：`docs/emby-knowledge-base.md`。

## 任务清单

- [x] 1. 勘察范围：定位除 ai-emby 外所有含 Emby 的文档/配置
- [x] 2. 读取本项目现有两份 Emby 文档 + PROGRESS/AGENTS 相关段
- [x] 3. 读取 batch-upload-HLS-to-R2 的 Emby 文档与配置
- [x] 4. 读取 pt-download / vidday 的 Emby 相关文档
- [x] 5. 撰写 `docs/emby-knowledge-base.md` 汇总文档（§0 来源索引～§14 参考来源）
- [x] 6. 在 PROGRESS.md 登记本任务与产出（本段）

## 产出

- `docs/emby-knowledge-base.md`：跨项目 Emby 知识库。含来源索引、strm 基础规则、Emby 两种播放模式、123 直链硬约束与坑、123 URL 鉴权与签名（本项目已落地）、IP 白名单纠正、核心权衡、泄露途径、签名更新与重扫、COS 桶权限取舍、接口间接层、本项目代码衔接、跨项目素材（batch-upload-HLS-to-R2 / pt-download / vidday）、待办与参考来源。
- 来源项目：web-disk-managerment、batch-upload-HLS-to-R2、pt-download、vidday（用户指定排除 ai-emby）。

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。

---

# 进度清单 — 阿里云 Emby 配置与信息落库

> 维护人：AI（Trae）。每写完一份文件立刻更新本清单，再开始下一份。
> 状态标记：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已完成。

## 目标

把父会话经 SSH 探测到的阿里云 Emby 信息分流落库：**配置与密钥写入 `.env` 系**，**其余描述性信息落项目资产文档**。

## 约定（已定，用户裁决）

- 配置/密钥落点：`.env`、`.env.development`、`.env.example`（`EMBY_*`）。
- 「其它信息」落点：**追加到 `docs/emby-knowledge-base.md` 新增一节**，并小幅重编号 §13/§14。
- 密钥明文（API Key / SSH 口令）只入 `.env` 系，**不写入受版本管理的文档**。

## 任务清单

- [x] 1. 核查 `EMBY_*` 是否已写入 `.env` / `.env.development` / `.env.example`（已就位，无需改动）
- [x] 2. `docs/emby-knowledge-base.md` 新增「§13 阿里云 Emby 部署实况」并重编号（§13→§14、§14→§15）
- [x] 3. 更新该文档 `§0 来源索引`
- [x] 4. 同步 `AGENTS.md` 项目资产描述（§15 参考来源 + 新增节）

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。

---

# 修复记录 — Emby「剧集」库扫不出 Series（路径嵌套）+ 删库 500 + 空配置库补齐

> 维护人：AI（Trae）。生产 Emby = 阿里云 `139.196.121.33`（容器 `emby`，端口 5177→8096）。

## 现象
- 「剧集」库（tvshows，`/media/cos-emby/剧集`）里 71 个条目全是 **Movie**、**0 个 Series**；面板 `DELETE /api/emby/libraries?name=…` 报 Emby 500 `Object reference not set to an instance of an object.`。

## 根因（三条，均已实测）
1. **路径嵌套**：旧库 `COS Emby`（movies，扫描根 `/media/cos-emby`）覆盖了子目录 `/media/cos-emby/剧集`，同一批 strm 先被登记为 Movie（`Series=None`）；Emby 库路径**不支持排除子目录**，TV 子库复用条目无法产出 Series。
2. **删库接口只认 `Id`**：`DELETE /Library/VirtualFolders` 传 `name` 会解析出 null 对象 → 500。
3. **空配置库**：`电影`(805)、`剧集`(804) 建库时 `LibraryOptions.TypeOptions=[]` 且无 `PreferredMetadataLanguage/MetadataCountryCode` → 抓取器为空。

## 修复
- 后端 `server/index.mjs`：
  - `POST /api/emby/libraries`：从 `/Libraries/AvailableOptions` 取官方默认，按 `collectionType` 生成 `TypeOptions`（movies→Movie；tvshows→Series/Season/Episode），并补 `PreferredMetadataLanguage=zh-CN`、`MetadataCountryCode=CN`。
  - `DELETE /api/emby/libraries`：先按 `name` 查 `ItemId`，再按 `Id` 删除（前端仍只传 `name`，无需改）。
- 数据侧（一次性，生产 Emby）：
  - 删除 `COS Emby`(248)（`DELETE /Library/VirtualFolders?Id=248&refreshLibrary=true` → 204）；其 71 个误判 Movie 随父库清理自动移除，**磁盘文件未动**。
  - `POST /Library/VirtualFolders/LibraryOptions` 给 804/805 补 `TypeOptions` + `zh-CN`/`CN`（204）。
  - `POST /Items/804/Refresh?Recursive=true` 重扫 → **1 Series + 1 Season + 71 Episode**；对 Series 触发 `MetadataRefreshMode=FullRefresh` → 名称由 `For the Sake of the Republic.2003` 变为 **走向共和**（Tmdb 66498 / Imdb tt1841462 / Tvdb 250740，含海报）。

## 验证
- `node --check server/index.mjs` 通过；本地 6277 实例实测建库带默认参数落库正确。
- 生产 Emby 现存 3 库：`电影`(805, movies, `/media/cos-emby/电影`)、`剧集`(804, tvshows, `/media/cos-emby/剧集`)、`Emby-cdn`(380, movies, `/media/emby-cdn`)。
- 元数据抓取：靠 Vultr 隧道（`tmdb-tunnel` + `tmdb-bridge` + `emby-tmdb-hosts.timer`，均 enabled+active）。2026-12-02 启用并实测：容器内 `api.themoviedb.org`→401、`image.tmdb.org`→可达、`api4.thetvdb.com`→405（各约 2s）；Verify 前一轮 Series 元数据由 TheTVDB 补齐。

## 部署与重启
- `bash scripts/deploy-to-vps.sh` 成功：远端 `server/index.mjs` md5 `cff7395c6fd4e9ca790e874fa11b32b8`（与本地一致），备份 `/opt/web-disk-manager.bak.20261201-174350`，pm2 online，站点 HTTP 200。
- 本机 6177 dev server 已重启（加载新代码）；`/api/emby/libraries` 返回 3 库。
- 文档同步：`docs/emby-knowledge-base.md` §13 更新为 3 库 + 新增「运维要点」。

## 提交检查点

- 未经用户明确同意，不执行 `git commit` / `git push`。

## 123 云盘 STRM 改写直链

- [x] `server/index.mjs`：新生成的 STRM 默认写入 123 开放平台返回的原始直链，不追加 `auth_key`；保留旧版 `/api/stream/resolve` 及签名逻辑。
- [x] `src/components/StrmManager.tsx`：同步默认生成方式提示。
- [x] `.env.example`：记录 `STRM_LINK_MODE=direct` 和回退选项 `resolve`。切换只影响新生成的文件。
- [x] 后续防回退：已移除 `STRM_PUBLIC_BASE` 和 `STRM_LINK_MODE` 生成配置。新 STRM 只写入 123 原始直链，并拒绝裸 IP；旧 `/api/stream/resolve` 接口和签名校验保留。构建、后端语法和直链回归检查通过；未部署。
- [x] 本地验证：构建、语法检查、模拟 123 取链及多目标写入通过，未部署。
- [x] COS 扫描和备份：`Emby` 根内 557 个旧 WDM STRM 均位于 `剧集`；完整原件备份在阿里云 `/root/cos-strm-cleanup.0pJoHHmy/original`。未处理 `Emby-cdn`。
- [x] COS 存量清洗：从旧链接 `path` 重新获取 123 CDN 直链；557 条均通过无 `auth_key` 的 HTTP 206 单字节读取，随后原地覆盖，未新增或删除对象。
- [x] COS 全量回读：557 个文件与预期逐字节一致，全部为单行 123 HTTPS 直链，WDM 解析链接、`auth_key`、失败项均为 0。未部署 WDM 新生成逻辑，未修改 Emby 配置。恢复 123 URL 鉴权时，需恢复备份或重生成已转换的文件。

### 包青天 S1E1 Android 真机播放

- [x] 查明 COS 已更新，但生产 AI Emby 仍索引旧 IP 解析地址，Android Media3 拒绝其 TLS；通过 Emby API 重扫，剧集库 557 条完成，S1E1 已返回 123 CDN。
- [x] `../ai-emby/companion/main.go`：HTTP 播放源补齐 `RequiredHttpHeaders: []`，不变更播放鉴权。
- [x] `../ai-emby/companion/viewer_playback_url_test.go`：新增普通用户 GET/POST PlaybackInfo 字段断言。
- [x] Android 3.5.72 原版选流函数证实缺字段会抛出 `undefined.length`；补空数组后选流继续。Go 测试已交叉编译为 Linux AMD64，未在 macOS 执行。
- [x] 部署兼容补丁：用户同意后，通过 SSH 重建发布版 `2026.10.07-034837` 并校验基线一致，仅替换 core。重启后健康检查通过，生产 GET/POST PlaybackInfo 均返回 `RequiredHttpHeaders: []`。原 core 备份在 `/opt/ai-emby/bao-playback-20261203/core.original`。
- [x] 真机首次复测仍弹出 `undefined.length`；另定位 `/Users/{id}/Items/{id}/Intros` 错回详情对象，`main.go` 已补空片头列表路由。
- [x] 添加片头路由回归测试（普通用户、带或不带 `/emby` 前缀）。
- [x] 部署片头路由补丁：生产返回 `200 {"Items":[],"TotalRecordCount":0}`，AI Emby 容器 `running healthy`。两个回归测试均编译通过；未运行依赖独立 PostgreSQL 的 Go 测试。
- [x] 原 Emby Android 3.5.72 真机播放 S1E1：首帧 2.23 秒，`READY` → `PLAYING`，进度从 3.9 秒走到 15.9 秒，无原 TLS 或选流错误；验证后已暂停。
- [ ] 后续重建或升级镜像时，需将 `../ai-emby/companion` 中的补丁纳入新镜像；本次只热修复现有容器，不会自动进入新镜像。

### AI Emby 全库无海报

- [x] 查明迁移后新库无本地海报：12 部剧 / 557 集未登记图片；`200 image/png` 是占位图。生产 TMDB 密钥、隧道、API 已验证可用；此版缺图回退不主动填充 TMDB 缓存。
- [x] 核对剧目与集号，暂存 60 张真实 TMDB 图；准备 569 条关联：12 张剧集海报、39 条分集剧照、518 条同剧背景图兜底。
- [x] 经原生海报 API 补齐 569 条主图，已写入本地数据库（53 MB）。未写 COS、未改 STRM、未重启。
- [x] 生产列表 API 确认 12/12 部剧和 557/557 集均有主图；图片 API 逐张回读与暂存原图字节一致。Android 真机验证剧集海报网格和《包青天》分集卡片可见。
- [ ] 新入库作品的自动补图仍需单独配置；本次补齐现有媒体的主图，没有改动刮削策略或单独写入详情页背景字段。

### 新增剧集封面补齐

- [x] 核对新增 16 部剧和 644 集均未落独立主图；旧剧图片已有，未覆盖。
- [x] 生产容器的 TMDB API 直连入口超时；阿里云 `/etc/systemd/system/tmdb-bridge.service.d/30-wdm-tmdb-api-via-tunnel.conf` 将 API 改走现有 SSH 隧道，只重载桥接服务。容器网络内带鉴权请求《长安十二时辰》返回 HTTP 200 和海报数据。
- [x] 16 部剧按剧名、年份核对 TMDB；2000 版《碧血剑》按 TVB 阵容及 35 集确认为 TMDB 94068。
- [x] 16 张剧集主海报和 644 张分集图片经原生接口写入并逐图回读；294 集使用对应 TMDB 剧照，350 集使用同剧背景图。客户端 API 确认 16/16 剧集、644/644 分集有图片，生产已落盘共 28 张剧集主图和 1,201 张分集图。未改 COS、STRM 或自动刮削策略，未重启 Emby。

### 电影库客户端兼容与补图

- [x] 上线电影库 `Subviews: ["movies"]` 兼容补丁。生产三个接口、隔离回归及手机 Emby 3.5.72 均已验证。旧 core 备份在 `/opt/ai-emby/movie-subviews-20261203.Yykdvt/core.before`。
- [x] 只读盘点：9 部电影均无主海报和背景图，API 未返回 TMDB/IMDb ID、有效年份或简介；电影库 `AutoMetadata`、`RefreshMissingImages`、`WriteNFO`、`WriteArtwork` 均未启用。
- [x] 按用户指示，仅开启电影库 `AutoMetadata` 和 `RefreshMissingImages`，生产回读均为 `true`；`WriteNFO` 和 `WriteArtwork` 保持关闭。未手动触发扫描或重启。当前版本的定期补缺图只处理近期剧集单集，电影图片由扫描后的元数据任务补齐。
- [x] 按用户指示，通过原生 `/admin/scan` 手动扫描「电影」库；队列接受并完成，索引仍有 9 部，扫描状态恢复 `idle`，之前的目录不可用错误已清除。扫描后后台任务已写入至少 1 部元数据和 1 张主海报；全库刮削结果尚未确认。
- [x] 扫描后的自动刮削已为 9/9 部电影写入元数据、主海报和背景图。最后一笔元数据及图片分别在扫描结束后约 88 秒和 96 秒入库。无需再手工补图，电影库旁车文件写入保持关闭。
- [x] 复现安卓电影列表破图对应的取图失败：服务端为刮削海报返回固定 `custom`，只带该标签请求返回 401，带用户会话则返回 JPEG；原有剧集图片带签名标签即可获取。本地已改为让核心服务签发并校验刮削图片标签，去掉网关覆盖和拦截；不需要重刮。
- [x] 隔离 PostgreSQL 三项图片回归测试通过。生产 core + gateway 成对替换并重启，健康检查通过；回滚备份在 `/opt/ai-emby/movie-artwork-20261203.zWCHsu/`。生产网关直连验证 9 张海报、9 张背景图和 1 张剧集海报均凭签名返回图片，无效标签仍返回 401，`Subviews` 保留。公网抽验已返回 200 和图片字节；全量公网检查遇到超时。
- [ ] 等待 Android 真机确认电影库海报显示。
- [x] Android 首页反馈确认单片图片可加载，但「我的媒体」电影库入口无拼图、「继续收听」误显示电影竖海报。已本地修复：库拼图读取数据库刮削海报；续播遵循官方客户端的 `MediaTypes=Audio` / `Video` 请求，不修改进度。隔离 PostgreSQL 的 5 项取图及续播回归全部通过。
- [x] 首页拼图及续播过滤修复已替换生产 core 并重启，gateway 未改，无需重刮。电影库签名拼图直连和公网均返回 HTTP 200 JPEG（71,144 字节）；测试账号续播 `Audio=0`、`Video=9`。旧 core 备份在 `/opt/ai-emby/movie-home.98quwL/core.before`。
- [ ] 等待 Android 真机确认首页电影库拼图和继续收听分区。
- [x] Android「收藏」虚拟库复现缺少 `Subviews` 导致的 `includes` 报错。已本地将收藏响应改为混合库（`CollectionType: ""`、`Subviews: ["movies", "series"]`）；官方客户端原函数验证会启用电影和剧集标签。4 项 PostgreSQL 回归通过，确认只返回已收藏的电影和剧集。
- [x] 收藏虚拟库兼容修复已替换生产 core 并重启，gateway 未改。源站和公网健康检查均通过；生产用户视图及两条收藏详情路径均返回 `Subviews: ["movies", "series"]`，电影库仍返回 `["movies"]`。生产测试账号收藏为 0；有收藏及未收藏条目的过滤已在隔离库验证。旧 core 备份在 `/opt/ai-emby/favorites-subviews.dgjRpo/core.before`。
- [ ] 等待 Android 真机确认收藏页。
- [x] 生产复现收藏入口破图：空收藏仍发出有效签名标签，但没有海报可拼，图片接口返回 404。已本地加横版星标默认封面并更新封面标签；仍优先使用自定义封面和可用海报。隔离 PostgreSQL 的 3 项封面与收藏回归通过。
- [x] 收藏默认封面修复已替换生产 core 并重启，健康检查通过，gateway 未改。生产空收藏的签名封面直连及公网缩略图均返回 HTTP 200 JPEG；无效签名直连仍返回 401。旧 core 备份在 `/opt/ai-emby/favorite-cover.QLbEbe/core.before`。
- [ ] 等待 Android 真机确认首页收藏封面。

---

# 修复记录 — 左右目录面板高度未撑满

- 需求：文件管理视图下左右两个面板（`Panel`）应占满可用高度。
- 改动（`src/styles.css`）：
  - `.panes` 增加 `grid-auto-rows: 1fr`（唯一隐式行显式撑满网格容器高度，消除 auto 行不拉伸的可能）。
  - `.panel` 增加 `height: 100%`（相对确定高度的网格区域补满）。
- 验证：`npm run build` 通过。
- 提交检查点：未经用户明确同意，不执行 `git commit` / `git push`。

## 第二轮 — 「123盘 strm 管理系统」视图底部留白（用户红框）

- 现象：strm 视图（非文件管理双栏）源/目标列内容结束后，下方仍有一块空白（红框）。
- 根因：`.strm-cols` 无 `grid-auto-rows`、`align-items: start`（按内容高度排，不拉伸）且非 `flex: 1`；`.strm-browse` 未 `flex: 1`，又被 `.pansou-list-scroll { max-height: 46vh }` 限高。
- 改动（`src/styles.css`）：
  - `.strm-cols`：新增 `grid-auto-rows: minmax(0, 1fr)`；`align-items: start` → `stretch`；新增 `flex: 1; min-height: 0`。
  - `.strm-browse`：新增 `flex: 1; min-height: 0` 并 `max-height: none`（覆盖 46vh 限高）。
  - `.panes`：`grid-auto-rows: 1fr` → `minmax(0, 1fr)`（避免 1fr 最小内容撑破）。
- 验证：`npm run build` 通过（tsc + vite）。待浏览器刷新确认红框空白消除。
- 提交检查点：未经用户明确同意，不执行 `git commit` / `git push`。

# 增量改动 — strm 生成后自动刷新 + 左侧缺失目录标红 + 级联刷新

- 需求（用户原话）：
  1. 右侧目标面板，生成 strm 完成后自动刷新；
  2. 左侧源面板存在、而右侧目标面板没有的目录，左侧该目录显示为红色；
  3. 左侧源面板，在右侧目标面板刷新后再刷新（级联刷新）。
- 改动（`src/components/StrmManager.tsx`）：
  - 新增 `listRefetchRef` / `dstListRefetchRef`（用 ref 持有 `listQuery.refetch` / `dstListQuery.refetch`，避免轮询 effect 闭包陈旧）。
  - 新增 `dstNames`（右侧已列名称 Set）、`dstReady`（右侧已加载且非请求中）、`isMissingOnDst(name)`（`dstReady && !dstNames.has(name)`）。
  - 轮询 effect：任务 `state !== 'running'` 时，先 `await dstListRefetchRef.current()`（刷右侧），再 `await listRefetchRef.current()`（刷左侧）。
  - 源侧目录名 span：命中 `isMissingOnDst` 时追加类 `strm-row-missing` 并加 title「目标面板中不存在同名目录」。
- 改动（`src/styles.css`）：新增 `.strm-row-name.strm-row-missing { color: var(--danger); }`（`--danger: #e05252`）。
- 改动（`server/index.mjs`，关键前置）：
  - `runStrmJob` 写入完成后、置 `job.state='done'` 之前，对每个目标目录调用
    `olJson('/api/fs/list', { path: dst||'/', page:1, per_page:0, refresh:true })` 刷新 OpenList 目录缓存。
  - 原因：strm 经 `olPut` 写入后 OpenList 侧目录缓存不会自动失效；不主动 refresh 则前端 `refetch`（默认 `refresh:0`）仍拿到旧列表，看不到新生成的 strm。与秒传/转存处的处理一致（`index.mjs:620`、`1043`、`1693`）。
- 验证：`node --check server/index.mjs` 通过；`npm run build`（tsc + vite）通过。
- 待浏览器验证：生成 strm 完成后右侧自动刷新 → 左侧随后刷新；左侧比右侧多出的目录显示为红色。
- 提交检查点：未经用户明确同意，不执行 `git commit` / `git push`。

# 修复记录 — Emby「媒体库 (0) 暂无媒体库」

- 现象：Emby 控制面板显示「媒体库 (0)」，但 Emby 实际有 2 个库（剧集 557 项、电影）。
- 直连 Emby 实测：`GET /Library/VirtualFolders`（带 `X-Emby-Token`）返回的是**分页对象**
  `{"Items":[{Name:"剧集",...},{Name:"电影",...}],"StartIndex":0,"TotalRecordCount":2}`，不是裸数组。
- 根因：`server/index.mjs` 用 `Array.isArray(json) ? json : []` 解析；新版 Emby 返回对象 →
  恒为 `[]` → 前端「媒体库 (0)」。**媒体库并未丢失**，仅为前端解析不兼容。
- 修复（`server/index.mjs`）：
  - 新增 `embyLibList(json)`：兼容 `[ ... ]` 与 `{ Items: [ ... ] }` 两种形态。
  - `GET /api/emby/libraries`：`data: embyLibList(json).map(normalizeEmbyLibrary)`。
  - `DELETE /api/emby/libraries`：读列表按名查 ItemId 处改用 `embyLibList(lr.json)`，并去掉 `!Array.isArray(lr.json)` 的误判。
- 验证：`node --check server/index.mjs` 通过；Emby 直连返回 2 个库。
- 注意：后端改动，需重启线上 Node 进程（pm2 restart）后生效。
- 部署（2026-12-02，`bash scripts/deploy-to-vps.sh`）：生产 `/opt/web-disk-manager` 已更新，
  远端 `server/index.mjs` md5=`05ca0a12fbccb3aba5659e9a9f21c017`，备份 `/opt/web-disk-manager.bak.20261202-194749`，
  pm2 `web-disk-manager` online，站点 HTTP 200。
  线上校验 `GET /api/emby/libraries` 返回 `剧集`(tvshows) / `电影`(movies) 两库。
  同批部署含 strm 前端的自动刷新/标红/级联刷新改动。
- 提交检查点：未经用户明确同意，不执行 `git commit` / `git push`。

# 增量改动 — Emby 系统层容器改为「按名字发现所有 emby 容器」

- 需求（用户原话）：「这几个红色的正常么」→ 解释为迁移期预期状态后，用户回「好的」，同意把后端探测/重启目标改为反映真实容器（`ai-emby`），而非硬编码旧容器 `emby`。
- 背景：迁移把 `linuxserver/emby` 就地替换为 `ai-emby`（宿主仍 5177 → 容器 8097），旧容器 `emby` 被 `stop` 保留作回滚（`exited`/`restart=no`）。面板原先探测/重启的正是旧容器 `emby` → 显示 exited 且点重启会重启错误容器。
- 改动（`server/index.mjs`）：
  - `EMBY_STATUS_SCRIPT`：改为 `docker ps -a --format "{{.Names}}" | grep -i emby` 遍历，逐个 `docker inspect` 输出 `DOCKER\t<name>\t<status>|<startedAt>`；移除对 `emby` 的硬编码探测。
  - `parseEmbyStatus`：新增 `containers[]` 数组；`container`（兼容旧字段）= 运行中优先（多个运行则优先名字含 `ai-emby`）→ 再取第一个运行中 → 再取首个 → null。
  - 重启白名单：`EMBY_RESTART_ALLOW` 移除 `docker:emby`；新增 `isAllowedEmbyRestart(target)`，放行白名单服务 + 形如 `docker:<name>`（name 匹配 `^[A-Za-z0-9][A-Za-z0-9_.-]*$` 且含 `emby`）。
  - `POST /api/emby/system/restart`：`docker:` 前缀目标 → `docker restart <name>`；其余 → `systemctl restart <svc> && systemctl is-active <svc>`。
- 改动（`src/types.ts`）：新增 `EmbyContainerStatus`；`EmbySystemStatus` 增 `containers: EmbyContainerStatus[]`，`container` 保留为兼容字段。
- 改动（`src/components/EmbyManager.tsx`）：挂载块移除单容器行；服务块改为 `sys.containers.map` 渲染，每行 label `docker:<name>`、重启目标 `docker:<name>`。
- 验证：`node --check server/index.mjs` 通过；`npm run build`（tsc + vite）通过；重启本地 dev 后 `GET /api/emby/system/status` 返回
  `containers=[ai-emby(running), ai-emby-postgres(running), emby(exited)]`，主容器 `ai-emby`；服务 `rclone-emby`/`rclone-emby-cdn` active、`emby-tmdb-hosts` inactive。
- 待办：视需要部署到 Vultr（`bash scripts/deploy-to-vps.sh`）；核实 `emby-tmdb-hosts` 是否需指向 `ai-emby` 容器（属迁移步骤 7/8 验证范围）。
- 部署结果（用户确认「好的，部署」）：`bash scripts/deploy-to-vps.sh` 成功。备份 `/opt/web-disk-manager.bak.20261203-024640`；上传 md5 `f5af16bcb79298b0d652bad4316bf64e`；线上 `server/index.mjs` md5 `d781b2972684037a6e4400a122be578a`；pm2 online；站点 HTTP 200。
  线上 `GET /api/emby/system/status` 返回 `containers=[ai-emby(running), ai-emby-postgres(running), emby(exited)]`，主容器 `ai-emby`。
- 提交检查点：未经用户明确同意，不执行 `git commit` / `git push`。

# 进度清单 — 123 云盘 6PB 监控迁移至阿里云

- 已完成：Trae 定时任务已暂停；浏览器已验证商品中心可匿名访问、当时未见 6PB 存储商品。
- 已确认：改由阿里云服务器按北京时间每小时整点检查，使用阿里云邮件推送（DirectMail）发信；仅发现 6PB 在售或检查异常时通知 `jerry.z.g.tang@outlook.com`，正常无货不发信。
- 已确认：DirectMail 发件地址为 `notify@jvecloud.com`；公开 DNS 已查到阿里云 MX、SPF、DKIM、DMARC 记录。
- 已确认：用户已设置 SMTP 密码，并授权从本地忽略文件 `.env` 的 `smtp_password` 读取；不得输出密码或复制整份 `.env`。阿里云 SSH 及杭州 DirectMail 端点 TLS 已连通。
- 已完成：阿里云已安装 Chromium（沙盒可用）、Playwright Core 与 Nodemailer；匿名商品页可在服务器渲染。仅 SMTP 密码写入 `/etc/123pan-monitor/smtp-password`（0600）。
- 已完成：服务器 465/TLS 发出的测试邮件已被 DirectMail 接收，用户已确认 Outlook 入箱。
- 已部署并验证：`scripts/123pan-monitor.service` 使用动态用户、受保护的 systemd 凭据及资源限制，通过 `systemd-analyze verify`。
- 已部署并启用：`scripts/123pan-monitor.timer` 按北京时间每小时整点运行，通过 `systemd-analyze verify`，服务器显示 `active` / `enabled`。
- 已部署并验证：`scripts/123pan-monitor.mjs` 只读检查公开商品卡片，区分容量和流量；上架和连续异常均去重。本地样例测试通过，阿里云沙盒实测 `{"offers":[]}`，未发现 6PB 在售。
- 范围扩展（2026-12-03）：通知条件由「仅 6PB」放宽为「任意 PB 容量，或 ≥100TB 容量」。`findOffers` 改为按容量数值判定（`PB` 值×1024 或 `TB` 值 ≥ 100）；状态由布尔 `inStock` 改为记录命中列表 `offers`，对**新增**命中项发信（避免重复；价格/文案变化会视为新项）。服务 `Description` 同步更新为「large storage plan (any PB size, or 100 TB and above)」。
- 范围扩展验证：本地 12 条样例断言全通过（6PB/128TB/1.6PB/16PB/100TB 命中；99TB/禁用/即将上架/下载流量 均排除）。阿里云 `scp` 更新脚本与 service 单元 → `daemon-reload` → `systemctl start` 实测 `Public catalog checked: 0 matching large-storage offer(s), 0 new.`（`Result=success`、`ExecMainStatus=0`）；timer `enabled`/`active`，下次运行 `2026-12-03 09:00:00 CST`。
- 启用验收：北京时间 2026-12-03 04:59 正式服务手动运行成功，未发现 6PB 在售；系统显示首次定时运行于 05:00。Trae 保持暂停。
- 范围再调整（2026-12-03）：通知条件由「大容量上新」改为「公开商品目录**任意变化**」（上架/下架/价格或文案变化均通知）。`findOffers` 重写为 `snapshot`：对全部可见商品卡片做规范化快照（含禁用态 `[不可用]` 标记），与上次快照求差集（added/removed）后发信；缺失 `snapshot` 的首次运行只记录基线、不发信；检查异常仍保留一次去重提醒。状态文件字段由 `offers` 改为 `snapshot`。`123pan-monitor.service` 的 `Description` 同步改为「Check the public 123 Pan catalog and email when any product changes」；timer 仍为北京时间每小时整点，未改动。
- 待部署：本次改动需 `scp` 覆盖阿里云 `/opt/123pan-monitor/123pan-monitor.mjs`、`/etc/systemd/system/123pan-monitor.service` → `systemctl daemon-reload` → `systemctl restart 123pan-monitor.timer`；首次运行会记录基线（不发信）。`node --check` 本地已通过。
- 已取消（2026-12-04）：按用户要求停用阿里云 `123pan-monitor.timer` 并停止对应服务，已验证定时器为 `disabled` / `inactive`、无下次触发。Trae 任务列表无 123 云盘任务。保留脚本及共用邮件配置，115 和夸克的阿里云定时器仍在运行；不再执行本节的启用或重启步骤。
- 维护：执行人每完成一个文件或部署验证步骤，立即更新本节。提交检查点为脚本验证及部署验收后，未经用户明确同意不提交或推送。

# 进度清单 — 115 网盘 VIP 目录监控（对齐 123 方案）

- 需求：与 123 一致——部署在阿里云 `139.196.121.33`，systemd 每小时整点（北京时间）检查公开 VIP 页，命中即用阿里云 DirectMail 邮件通知 `jerry.z.g.tang@outlook.com`；「高于 50TB 的套餐出现」时通知。
- 已确认：115 `https://115.com/life/mine/vip` 为客户端渲染，curl 仅得「正在验证访问权限」加载态，必须用无头 Chromium 渲染。真实套餐区为「VIP 服务」购买卡 `div.vip-product-card`，每卡套餐名位于卡内 `.relative` 的第一个子元素（如 `1年VIP+50TB`）；页面级营销文案另含 `超大初始空间 5PB/5TB/15GB`（须排除）。
- 已完成：`scripts/115pan-monitor.mjs`（渲染页面 → 仅读取 `.vip-product-card` 的套餐标题 → `findLargePlans` 提取 `(TB|PB)` 且 >50TB → 与上次 `offers` 求新增 → DirectMail 发信；首次运行只记基线不发信；异常去重提醒；`STATE_DIRECTORY/status.json` 原子写）。`node --check` 通过，`findLargePlans` 样例断言全通过。
- 已完成：`scripts/115pan-monitor.service`（DynamicUser/StateDirectory/`LoadCredential=smtp-password`/资源限制）与 `scripts/115pan-monitor.timer`（`OnCalendar=*-*-* *:00:00 Asia/Shanghai`）。
- 已完成：`scripts/deploy-115monitor.sh`（对齐 `deploy-to-vps.sh` 的凭据安全模式：SSH 密码运行时从 `.env` 按 `ip=` 分组读取，不落盘、不打印；`state` 子命令用于读取远端状态）。
- 已部署并启用（2026-12-03）：`scp` 上传三件套 → `/opt/115pan-monitor/`（`node_modules` 复用 `/opt/123pan-monitor/node_modules`）→ 凭据复用 `/etc/123pan-monitor/smtp-password` → 安装单元 → `daemon-reload` → `enable --now 115pan-monitor.timer`。
- 已验收（首次，旧全文版）：首次运行 `Result=success`、`ExecMainStatus=0`，日志 `Public catalog checked: baseline recorded, 1 plan(s) above 50 TB.`；`offers=["5PB"]` 实为营销文案误命中。
- 已修正并重新部署（2026-12-03）：检测收窄至真实套餐卡——选择器由 `article[membershipPlan]`（分析缓存得出的错误结构，服务端 30s 超时）改为实测的 `.vip-product-card`，仅读取每卡套餐标题（卡底「标配含5TB…」pill 及页面级营销文案均不读）。试跑 `Result=success`、`ExecMainStatus=0`，日志 `Public catalog checked: 0 plan(s) above 50 TB, 0 new.`；状态文件 `{"offers":[],"error":false}`（营销 `5PB` 已排除；真实套餐当前最高为 `1年VIP+50TB`，`50TB ≤ 50TB` 故不计）。timer `NEXT=2026-12-03 11:00:00 CST`。
- 待办：暂停/删除 Trae 定时任务 `b5f36812`（新方案上线后可停）。
- 维护：执行人每完成一个文件或部署验证步骤，立即更新本节。提交检查点为脚本验证及部署验收后，未经用户明确同意不提交或推送。

# 进度清单 — 夸克网盘价格监控（阿里云，每小时）

> 维护人：AI（Trae）。每写完一份文件立刻更新本清单，再开始下一份。
> 状态标记：`[ ]` 未开始 / `[~]` 进行中 / `[x]` 已完成。

## 目标
与 123/115 一致：部署在阿里云 `139.196.121.33`，systemd 定时器按北京时间**每小时整点**检查夸克网盘公开套餐页，**出现价格变化即用阿里云 DirectMail 邮件通知** `jerry.z.g.tang@outlook.com`；无变化不发信。

## 约定（已定）
- 监测页：`https://b.quark.cn/apps/qkvip/routes/index`（夸克会员/套餐公开页，客户端渲染，需无头 Chromium）。
- 快照口径：只采集「含 `¥` 的最内层价格节点」规范化文本（避开「N天HH:MM:SS后失效」倒计时、会员到期时间等易变文案），集合求差 → 新增/移除即视为价格变化。
- 首次运行：只记基线，不发信。检查异常：去重提醒一次。
- 状态文件：`STATE_DIRECTORY/status.json`（字段 `snapshot`），原子写。
- 依赖：复用 `/opt/123pan-monitor/node_modules`（web 依赖：playwright-core + nodemailer）；Chromium `/usr/bin/chromium`。
- 凭据：复用 `/etc/123pan-monitor/smtp-password`（发件 `notify@jvecloud.com`）。
- 定时：`OnCalendar=*-*-* *:00:00 Asia/Shanghai`。

## 文件清单（子步）
- [x] 1. 本清单登记（本段）
- [x] 2. `scripts/quarkpan-monitor.mjs`（node --check 通过）
- [x] 3. `scripts/quarkpan-monitor.service`
- [x] 4. `scripts/quarkpan-monitor.timer`
- [x] 5. `scripts/deploy-quarkmonitor.sh`（bash -n 通过）
- [x] 6. 部署到阿里云并 `--check` 实测可抓取（必要时修订选择器）
- [x] 7. 启用 timer 并验收（首次记基线不发信）

## 部署记录（2026-12-03）
- 选择器修订：夸克页 `¥` 与其数字在**不同文本节点**，原「按文本节点」匹配只得 1 条；改为采集「含 `¥数字` 的**最内层元素**」，快照由 1 条增至 16 条（包月/包年/包季/花呗分期/优惠券）。
- 直接以 root `node … --check` 会失败（`browserType.launch: … has been closed`）——Chromium 沙箱拒绝以 root 运行；**必须经 systemd（`DynamicUser=yes` 非 root）**。用 `systemd-run --property=DynamicUser=yes` 临时单元验证通过。
- 部署结果：`quarkpan-monitor.timer` `enabled`+`active`，`NEXT=… 11:00:00 CST`；首跑 `Result=success`，日志 `baseline recorded with 16 price node(s)`，**未发信**（首跑仅记基线）。
- 状态文件 `/var/lib/quarkpan-monitor/status.json`：`snapshot`(16) + `error:false`。
- 依赖复用 `/opt/123pan-monitor/node_modules`；凭据复用 `/etc/123pan-monitor/smtp-password`。
- 三个监控 timer 现同时于每小时整点运行：`115pan-monitor` / `123pan-monitor` / `quarkpan-monitor`。

## 事故与修复：11:00 三监控并发超时（2026-12-03）
- 现象：11:00 收到三封「check failed」邮件（115/123/夸克），报错均为 `page.goto: Timeout 20000ms exceeded`（115 另有一次 `page.waitForFunction` 超时）。
- 根因：三个 timer 均设 `OnCalendar=*-*-* *:00:00`，整点**同一秒并发**启动三台无头 Chromium；本机仅 **1.6 GB 内存**，并发抢内存/CPU → 页面加载超时，且总耗时超 `TimeoutStartSec=90s` 被 systemd 强杀。11:20 重启时 115/123 又并发一次，123 再次超时 → 证实「并发即超时，单跑正常」。
- 修复：三 timer **错峰**——`123pan-monitor` `*:00:00`、`115pan-monitor` `*:20:00`、`quarkpan-monitor` `*:40:00`（各隔 20 分钟）。已推 unit、`daemon-reload`、`restart` timer。
- 已取消全部网盘套餐监控（2026-12-11）：按用户要求，阿里云的 123 云盘、115 网盘和夸克网盘定时器均已确认禁用且无下次触发，对应服务均无运行进程。保留脚本和共用邮件配置，不再执行本节的启用或重启步骤。
- 验证：夸克单跑 `Result=success`，16 条价格 0 变化，未发信；timer 下一次触发分别为 12:00 / 12:20 / 12:40。
- 备注：单跑偶发超时（如 115 于 10:34 单独失败一次）属站点侧瞬时慢，非并发问题；如需进一步降噪，可给三个脚本各加一次「失败重试」。

## 提交检查点
- 未经用户明确同意，不执行 `git commit` / `git push`。
- 维护：每完成一个文件或部署验证步骤，立即更新本节。

## 批量生成 STRM 全部失败（2026-12-03）
- [x] `debug-strm-batch-throttle.md`：建立调试记录；线上既有任务确认至少三次 0/85，错误文案相同。
- [x] 定位失败接口：123 `file/list` HTTP 200 / 业务码 429；四个并行源样本均在读取源目录时失败，未进入直链或 COS 写入。
- [x] `server/index.mjs`：同批次复用令牌和目录查询，跨批次节制 123 读取，识别业务码 429 并有限退避，错误注明取链或写入阶段。
- [x] 批量回归：模拟 85/85 写入成功，覆盖两种 429、`Retry-After`、直链内容及失败阶段；语法、类型和补丁格式检查通过。
- [x] 剧集只读验证：相同四个样本旧逻辑 0/4，修复逻辑 4/4 取链成功；目录列表仅查三次且均成功。
- [x] 生产部署：用户已批准部署并重跑原批次。生产与本地后端差异仅为本次修复；只更新 Vultr `server/index.mjs`，PM2 重启后健康检查通过。备份：`/opt/web-disk-manager/server/index.mjs.bak.strm.20261203T085846Z`。
- [x] 路径预检：与线上旧任务比对，85 个目标路径完全一致，目标端无同名文件。
- [x] 单文件落盘验证：任务 `28441906-3568-4281-b57a-6af42c373095` 成功 1/1，刷新 COS 确认可见；公网 `/api/config` 正常。
- [x] 原批次复验：生产任务 `02dc0457-e2cf-4dce-842e-32b9ca84fede` 成功 85/85、失败 0；强制刷新 COS 后按原任务清单逐个比对，85 个目标文件全部存在。未触发 Emby 扫描。

### 《庆余年 第二季》Emby 识别与补图
- [x] 剧集库关闭 NFO 和图片回写，保留自动刮削和缺图补全；原生管理 API 读回确认，其他库未改动。
- [x] 核对剧集 ID `5fb074ea09ee0d5d1dad051896bb23ab` 和 85 条分集，其中第 2 季 1–36 集各两版，另有 13 个文件名为「第 01 集」等的版本。
- [x] 通过 TMDB API 核验 `95842` 第 2 季（2024-05-16），36 集均有对应剧照，覆盖 85 个本地条目，无需兜底图。
- [x] 通过 Emby 单条管理接口保存《庆余年 第二季》标题、2024 年份和 TMDB `95842`；仅写 Emby 本地。第 2 季海报 1 张、剧集背景图 1 张、85 条分集剧照全部写入并通过图片接口逐张回读对比（87/87）；13 个中文文件名条目按文件名配图，未改其分集编号。未修改 COS 或 STRM，未触发全库扫描。

## Feral 到 R2 吞吐诊断（2026-12-03）
- [x] `debug-feral-r2-throughput.md`：收录真实上传约 12.10 MiB/s、源盘短时直读约 214.21 MiB/s；没有发现显式 rclone 限速。
- [x] 同源同目标 `4 → 8 → 4` 路分片对照：10.71 → 18.54 → 11.59 MiB/s，确认提高单文件分片并发有效。
- [x] 归档结果和清理验证：远端执行返回 0，三个临时 R2 对象均已清理；本地启动器误按对象解析数字退出码，不影响实测。未调整应用或生产配置。
- [x] `server/index.mjs`：按用户要求将 `/feral` → Cloudflare R2 的 rclone 复制、移动设为单文件 12 路分片并发；不改变分片大小、不影响其他路径。12 路实际吞吐尚未测量。
- [x] 生产部署（2026-12-04）：仅在 Vultr 当前 `server/index.mjs` 上补 12 路参数，保留线上日志格式，未上传本地其他代码、前端或环境文件。仅重启 PM2 `web-disk-manager`，源站与公网 `/api/config` 均为 HTTP 200，前端入口校验值不变。回滚备份：`/opt/web-disk-manager/server/index.mjs.bak.r2-upload-12.20261204T003607Z`。

## 删除进度面板
- [x] `src/components/Panel.tsx`：确认后逐项删除，显示已确认数量、当前项和实际错误；支持收起重开，不自动重试。
- [x] 浏览器模拟验证：首项成功后显示 `1/3`，第二项错误透出原因且第三项未提交；收起后可重新打开完成结果。构建通过，未删除真实网盘文件。
- [x] 生产隔离制品：用上次资源页发布源码复现线上入口 `index-ByFefvmr.js` / `index-DjXl968T.css`，在临时副本的 `Panel.tsx` 中仅合入删除面板。
- [x] 生产隔离制品：临时 `styles.css` 仅新增删除弹窗样式。
- [x] 生产发布（2026-12-04）：隔离构建与模拟浏览器验证通过（`0/1` → `1/1`）；仅原子切换前端入口并新增 `index-ByTlaVyp.js`、`index-CXw6um3r.css`。源站和公网制品哈希一致，公网 `/api/config` HTTP 200；后端文件哈希和 PM2 PID 不变，未删除真实网盘文件。旧入口备份：`/opt/web-disk-manager.delete-progress-backup.HRkQ5nEO/index.html`，旧资源保留。

## Pan168 批量搜索
- [x] 核对 Pan168 公开搜索页：`/search/media` 和 `/search/resource` 均能返回首屏结果；链接进入站内详情。
- [x] `server/pan168.mjs`：读取并解析公开结果，区分空结果与上游失败；固定访问 `pan168.cn` 当前跳转目标 `kuakeziyuanba.com`。
- [x] `server/index.mjs`：接入只读搜索接口 `POST /api/pan168/search`，每次接收一个关键词。
- [x] `src/components/Pan168Search.tsx`：中英文逗号及换行分隔、去重，最多 20 词、两路并发，分组显示进度与错误。
- [x] `src/components/ResourceManager.tsx`：默认 `pansou`，可切换 `pan168`，切换保留页面状态。
- [x] `src/styles.css`：保持两页滚动布局及隐藏状态。
- [x] 构建、接口与浏览器验证：`npm run build`、语法及差异检查通过；覆盖真实命中、真实空结果、模拟部分失败及空关键词 400；浏览器确认了默认标签、混合逗号去重、真实批量进度及切换后结果保留。未部署。

## PanSou 热搜资源
- [x] 用户选定外部影视热榜；使用绿洲9号（Pan168）公开榜单，点击片名在 PanSou 搜索。
- [x] `server/pan168.mjs`：读取电影和剧集榜单，缓存 10 分钟。
- [x] `server/index.mjs`：提供只读榜单路由 `GET /api/pansou/hot`。
- [x] `src/features/fs/api.ts`：接入榜单查询。
- [x] `src/components/ResourceManager.tsx`：在资源索引后展示榜单并联动搜索。
- [x] 构建、语法和差异检查通过；真实榜单返回 5 类各 10 条，验证缓存复用；隔离浏览器验证标签顺序、片名回填及自动搜索（309 条）。未重启日常本机后端，未部署线上。

## 热搜资源三级来源
- [x] 确认三个标签依次为「绿洲9号」「爱奇艺」「腾讯视频」，默认绿洲9号；实测两家新增来源均能读取真实榜单。
- [x] `server/hot-charts.mjs`：读取爱奇艺热播榜及腾讯视频影视热搜榜，按来源缓存 10 分钟。
- [x] `server/index.mjs`：按来源分发榜单请求，缺省仍返回绿洲9号。
- [x] `src/features/fs/api.ts`：按来源查询并隔离缓存。
- [x] `src/components/ResourceManager.tsx`：三级标签及来源切换，保留点片名搜 PanSou 和选中的来源。
- [x] 构建、语法和差异检查通过；接口实测默认绿洲9号 5 榜、爱奇艺 2 榜、腾讯视频 6 榜，无效来源 400；隔离浏览器验证三个标签、默认来源、新榜单和点击片名后 PanSou 自动搜索（111 条）。未重启日常本机后端，未部署线上。

### 三级标签视觉区分
- [x] `src/components/ResourceManager.tsx`：增加「榜单来源」标识并使用专属切换样式。
- [x] `src/styles.css`：独立分段按钮、蓝色选中态和窄屏换行。
- [x] 构建和差异检查通过；本机浏览器确认三级切换条与上两级视觉区分，切换至腾讯视频后蓝色选中态和榜单正常显示。

### PanSou 搜索结果按关键词折叠
- [x] `src/components/ResourceManager.tsx`：按输入顺序分组，组内去重，保留每组状态、链接操作和全量校验。
- [x] `src/styles.css`：折叠标题、链接数量及键盘焦点样式。
- [x] 构建和差异检查通过；隔离浏览器验证四组按序默认收起，同一链接可出现在不同组，组内保留带提取码的链接，可展开、收起，失败详情和零结果单独显示。

### 123 文件 ID 固定播放入口试点
- [x] 《苍天有泪》第 1 集随目录移动后，`fileID=39887046` 不变；按原 ID 返回新路径。
- [x] 仅部署 ID 播放入口补丁；生产备份 `server/index.mjs.bak.fileid.20261203T200827Z`。无签名 403，合法入口 302，片头及中段实测 206。
- [x] 仅替换第 1 集 STRM；原件备份 `/root/wdm-fileid-e01-1796328618209.strm.bak`。COS 与 Emby 挂载回读哈希一致，其他分集未改。
- [ ] 安卓 Emby 指定第 1 集验证起播和拖动；剧集页默认播放选到第 11 集，不能作为试点结果。

### 资源管理独立生产发布
- [x] 发布范围已确认：Pan168 批量搜索、PanSou 三个榜单来源、分类批量搜索和按关键词折叠；不包含扫码转存或其他本地功能。
- [x] 只读预检：生产静态入口 `index-Trl0WmXu.js`、`index-BxgaKagl.css`；后端仍是文件 ID 入口试点之后的版本。旧 Emby 发布包与现网不一致，不用作基线。
- [x] 基线：临时前端构建的 JS、CSS SHA-256 均与源站完全一致，保留现网 STRM 缺失标红和 Emby；生产 `server/index.mjs` 原件 `693628de6a607c8275bace1ed05ead099b00db6588c097a5d4820d81d7107a1a` 已核验。
- [x] 临时前端合入：`ResourceManager.tsx`、`Pan168Search.tsx`（独立文件已拷入）、`api.ts` 榜单查询与导出、`styles.css` 资源页三组样式。
- [x] 临时后端合入：`server/pan168.mjs`、`server/hot-charts.mjs` 完整复制；生产 `server/index.mjs` 只加两个模块导入和两个资源路由。
- [x] 隔离构建、三个模块语法检查、后端增量核对及 `git diff --check` 均通过。新入口 `index-ByFefvmr.js`、`index-DjXl968T.css`。
- [x] 生产暂存：`/tmp/wdm-resource-ByFefvmr.Ml6PJK`，压缩包 SHA-256 校验通过；生产机读取绿洲9号 5 榜、爱奇艺 2 榜、腾讯视频 6 榜，Pan168「新月格格」分别返回 1 条影视与 10 条资源。
- [x] 生产切换完成：备份 `/opt/web-disk-manager.resource-backup.AZL188`，保留旧哈希静态文件；只重启 `web-disk-manager`（PID `1888865`）。源站新版首页、令牌配置检查和两条新路由的 JSON 400 校验通过。
- [x] 公网验收：首页与两个新静态文件的 SHA-256 匹配制品；绿洲9号 5 榜、爱奇艺 2 榜、腾讯视频 6 榜均返回正确 JSON；Pan168「新月格格」「七重门」「烟锁重楼」均有搜索结果。
- [x] 生产浏览器：资源管理默认 `pansou`；绿洲9号电影榜的分类「搜索」按顺序将 10 个热词逗号分隔回填并自动搜索，实测 10 组、2144 条链接；默认全收起，第一组可独立展开并重新收起。STRM 和 Emby 主标签仍在；未调整其他服务、配置或数据。
- 维护：执行人每完成一个发布文件或验收步骤即更新本节。制品验证及生产验收为检查点；未经明确同意不提交或推送。

### 剧集与电影 STRM 全量迁移到 fileID
- [x] COS 两库盘点并匹配现成 123 索引：1,358 份，无重名或未匹配；包含 1 份已切换的试点入口。
- [x] 阿里云 `/root/wdm-strm-fileid-1358/original`：1,358 份 COS 原件已备份并与盘点清单核对，替换文件已暂存，`backup.ok` 已写入。
- [x] 后台任务 `vhahtjcrdt` 完成：分 34 批改写 1,357 份，保留 1 份试点；COS 逐份回读核验 1,358/1,358，通过 `apply.ok`。迁移复用索引，未逐文件调用 123 开放平台，未报告限流或冲突。
- [x] `server/index.mjs`：新 STRM 生成 fileID 地址，复用目录查询与限流队列；语法及模拟签名、挂载范围检查通过，未部署。
- [x] `src/components/StrmManager.tsx`：同步生成方式提示；前端构建通过，未部署。
- [x] `.env.example`：记录 `STRM_FILE_ID_ORIGIN` 及签名配置。
- [x] 生产串行抽检 3 条（试点、剧集、电影），均为 302 跳转后 CDN Range 206。
- [x] Emby 定向重扫及索引核验通过：剧集 1,349/1,349，电影 9/9，播放入口均与预期一致，任务写入 `emby.ok`。未进行安卓真机验收。
- 维护：执行人每完成一个文件或生产验证步骤即更新本节。COS 回读、Emby 验收为检查点；未经明确同意不提交或推送。

### 新建 STRM fileID 独立生产发布
- [x] 发布范围：最终只发布生成器后端；初始生产基线为后端 `aa635944fe95c309dabff32e9b18fe83759471e68f40460626d9c13e9a544aba`、前端 `index-ByTlaVyp.js` 和 `index-CXw6um3r.css`。
- [x] 隔离 `server/index.mjs` 增量与语法检查通过；模拟双源双目标生成 4 份，验证签名、挂载隔离、目录复用，无取链请求。
- [x] 隔离 `src/components/StrmManager.tsx` 提示已构建；切换前发现串行发布之外的现网前端已变更，校验守卫未执行写入。为保留其他任务，缩小到后端发布，提示不发布。
- [x] 生产备份 `/opt/web-disk-manager.strm-generator-backup.ZgP2Wn`；只替换 `server/index.mjs`（SHA-256 `71c71e1b6ec058be60d799d14daf42eaca4fdf4decaa56d95fef2b91fa996bf7`）并重启 WDM。保留当时最新生产前端 `index-983c2b337c27.js`；未改配置、未重扫 Emby、未重跑存量迁移。
- [x] 生产模拟写入回归、真实 123 源只读生成 fileID、公网首页及现有签名地址 302 均通过。未向生产媒体库写入测试文件。
- 维护：执行人每完成一份文件或验收步骤即更新本节。隔离制品验证、生产验收为检查点；未经明确同意不提交或推送。

## WDM 热搜榜入库与跨项目查询

- [x] [热搜榜跨项目调用规则](docs/jve-hot-charts-integration.md) 已按用户裁决更新：WDM 每日采集绿洲 9 号、爱奇艺、腾讯视频并入库，WDM 页面、JVE 及其他项目仅通过 WDM 的 API 查询。替代原 JVE 提供数据的方案。
- [x] 已登记用户选定的新增范围（见上述文档「来源范围」）：芒果 TV、优酷、B站番剧、PanHub、猫眼全网热度榜、百度热搜电视剧榜，共九个来源。
- [x] 已登记「总榜」约定（见上述文档对应节）：置于来源榜之前，分电影、电视、综艺、动漫、纪录片、少儿六类；按作品去重并展示所有入选榜单，无总榜排名。
- [x] `server/hot-chart-store.mjs`、`server/hot-chart-store.test.mjs`：SQLite 本地验证完成，每源保留 30 份成功快照，采集失败保留上一份有效数据。
- [x] `server/hot-chart-service.mjs`、`server/index.mjs`：每日北京时间 04:00 与启动补采已实现并通过本地自动化测试；生产未启用。
- [ ] 新增来源采集及生产验收：`server/hot-chart-sources.mjs` 与 `server/hot-chart-sources.test.mjs` 本地完成。九源实采入库后关闭、重开 SQLite 验证：原三源、B站番剧、猫眼、百度和优酷可读；优酷仅频道第 2–5 名；芒果旧样本拒收；PanHub 缺实例。生产节点验收未开始。
- [x] `server/index.mjs` 两条只读路由本地验证完成；新接口使用专用 Bearer 凭证，实测验证 401、400、503、六类总榜与原榜名次。
- [ ] 总榜聚合、API、WDM 页面及验收：`src/features/fs/api.ts`、`src/components/ResourceManager.tsx`、`src/styles.css` 已完成；隔离浏览器已验证置顶、同作品合并两榜、原榜名次；真实数据验证六类分组和绿洲9号、爱奇艺的跨来源合并。生产验收未开始。
- [x] `docs/jve-hot-charts-integration.md` 已登记路由、查询参数、鉴权和调度约定；页面 API 沿用现有访问边界，专用令牌仅保护版本化入口；实现验证后再核对细节。
- [x] [WDM 热搜榜 API v1](docs/wdm-hot-charts-api.md) 已作为项目资产归档，记录七源、鉴权、返回字段、错误码、时效语义和服务端调用示例。本次检查点为文档与本地已验证实现提交，不包含生产部署。
- [ ] WDM/JVE 接入验收：未开始。
- [x] `server/hot-chart-sources.mjs`、`server/hot-chart-sources.test.mjs` 已补绿洲9号同源作品详情年份核验，真实数据本轮合并 6 部跨来源作品。`node --test server/*.test.mjs` 共 30 项通过，`npm run build` 和 `git diff --check` 通过。
- [x] `src/components/ResourceManager.tsx`：「热搜资源」已提级至与 `pansou`、`pan168` 同级；本地浏览器验证新标签进入总榜，点击榜单片名切回 PanSou 并发起搜索。构建通过，未部署。
- [x] 移除芒果 TV、PanHub（保留七源，不删除历史 SQLite 数据）：采集器、存储来源清单、两组测试、前端类型与页面、接口约定均已同步。本地后端已重启，实测总榜返回六类、停用来源返回 `400`、浏览器仅显示七个来源；28 项后端测试、前端构建和差异检查通过。未部署生产。
- 维护：执行人从每个步骤开始时登记进行中，逐文件记录路径及状态，完成一份即更新。检查点为文档核验、本地实现验收、生产接口验收；未经明确同意不提交或推送。

### 热搜榜生产发布

- [x] 目标 Vultr `/opt/web-disk-manager`，单独发布 `f9b43f7` 热搜范围。基线后端 `6292793d257964c942579fec101e07c920cddd3dc2939e3f0a498bd1a9bfd901`；生产前端 `index-766a0097ec12.js`、`index-0d9a2c522691.css`。Node v24，现网健康。
- [x] `server/index.mjs` 仅叠加本次热榜路由和初始化；另打包 `server/hot-chart-sources.mjs`、`server/hot-chart-service.mjs`、`server/hot-chart-store.mjs`，Vultr Node 语法检查通过。
- [x] 前端隔离基线：重建 `59bc812` 的 JS 与线上 SHA-256 一致，CSS 仅同一加宽规则的顺序不同；`f9b43f7` 隔离构建和 28 项后端测试通过。制品 `index-CfUrhp6T.js`、`index-SyWP61_Q.css`，包哈希已在远端核验。
- [x] 隔离预采集：Vultr `/tmp/wdm-hot-prod.oOf8eT2X` 七源均已入库；总榜六类，无缺源。预采集库已安装为 `/opt/web-disk-manager/data/hot-charts-production.sqlite`。
- [x] 前后端切换完成；备份 `/opt/web-disk-manager.hot-charts-backup.28dg3S2y`，仅重启 WDM（PM2 PID `1973653`）。源站配置 `200`，v1 未鉴权 `401`、有效凭证 `200`，七源及六类无排名总榜通过；无签名播放 `403`。发布成功，未触发回滚。
- [x] 公网静态验收：首页、JS、CSS 的 SHA-256 与制品一致；浏览器验证独立「热搜资源」标签、总榜先于七源、合并条目显示入选来源，复选后统一搜索按钮启用，提交后切回 PanSou 并发起搜索。
- [x] 公网接口验收：七源均返回非空数据，总榜六类且无缺源、无排名；`mgtv` 与 `panhub` 返回 `400`；v1 缺失或错误凭证 `401`、有效凭证 `200`，响应 `Cache-Control: no-store`。现有播放入口无签名 `403`、有效签名 `302` 且含跳转地址。
- [ ] 首次北京时间 04:00 定时采集及 JVE 消费方接入尚未实测；生产凭证留在服务端，本轮未分发。

### 热搜资源长期统计

- 用户确定取消每源 30 份的清理限制；保留每日北京时间 04:00 的采集频率，统计观测在榜天数。
- [x] `server/hot-chart-store.mjs`：已移除清理，采集和现有查询口径不变。
- [x] `scripts/hot-chart-history.mjs`：已实现单来源、单榜、按片名及可选年份的只读统计。
- [x] `server/hot-chart-store.test.mjs`：已添加 35 天场景，覆盖历史清理、失败及缺榜、同名不同年份。
- [x] `docs/jve-hot-charts-integration.md`：已更新永久留存、命令用法及统计口径。
- [x] 本地验收：29 项服务端测试和 `git diff --check` 通过，确认第 31 份之后仍保留最早记录。
- [x] Vultr 生产验收：仅发布留存模块和只读命令并重启 WDM，沿用原数据库和调度；重启前后均为 7 份快照、1,075 条记录，最早时间未变。爱奇艺真实样本统计、WDM 公网榜单及 JVE 消费接口均已通过。旧留存模块备份在 `/opt/web-disk-manager.hot-history-backup.kX2u3u`。未经明确同意不提交。
- 维护：执行人每完成一个文件或验收项更新本节；隔离制品和生产验证为检查点。本轮只部署，未授权提交或推送。

## 文件定位

- 约定：顶级标签「文件定位」，选择 123 挂载；工具区仅保留「更新索引」及查询框等筛选控件，未建库时「更新索引」负责首次建立。列表列为文件位置、容量、修改时间。
- 约定：索引只读目录元数据；手动更新覆盖外部变更，文件管理复制、删除、移动完成后仅刷新受影响条目。
- 已完成：`server/file-location.mjs`（SQLite、全量更新与局部刷新队列）。
- 已完成：`server/index.mjs`（挂载、查询与刷新接口；删除、同步和异步复制/移动接入）。
- 已完成：`src/components/FileLocation.tsx`（挂载与索引工具、状态、名称查询和分页结果）。
- 已完成：`src/App.tsx`（「文件管理」右侧增加「文件定位」标签）。
- 已完成：`src/styles.css`（复用文件管理列表，增加查询框、列宽与分页样式）。
- 已完成：`server/file-location.test.mjs`（索引快照及模拟 OpenList 文件操作回归）。
- 已完成：本地验收。`npm run build`、31 项服务端测试通过；隔离浏览器验证初始化、手动更新及同名文件的两条路径与元数据。未操作真实网盘，未部署。
- 已完成：`docs/文件定位-索引方案.md`（供其它任务读取的索引方案资产：数据模型、操作语义、HTTP 契约、自动刷新触发、成本与限速、硬性约束与已知限制）。
- 维护：执行人每完成一份即更新本节。检查点为本地实现与验证完成；未经明确同意不提交、不部署。

### 123 云盘末级目录索引

- 约定：复用 `locator_entry` SQLite 快照；无已索引子目录的目录为末级，空目录计入，不含挂载根和独立嵌套挂载。「文件定位」默认显示末级目录，可切换全部条目；条数随搜索变化。
- 已完成：`server/file-location.mjs`，末级目录过滤与计数、SQLite 目录专用部分索引、可选有界全量遍历并发。
- 已完成：`server/index.mjs`，`mode=leaf|all`（接口缺省 `all`），成功建目录或重命名后刷新受影响路径。
- 已完成：`src/components/FileLocation.tsx`，切换、计数、空态和切换失败时隐藏旧结果。
- 已完成：`server/file-location.test.mjs`，覆盖持久化、分页、查询模式、建目录和改名。`npm run build` 与 32 项服务端测试通过。
- 已完成：真实挂载 `/123pan` 全量只读扫描；计入 2,267 个目录，其中末级 1,961 个；文件与目录条目共 101,788 个。SQLite 位于 Git 忽略的 `data/file-location-development.sqlite`。
- 已完成：本机浏览器验收默认末级目录、分页、切换全部条目及按文件名搜索，未部署、未提交。
- 本机重启：开发配置的直连入口返回 404，使用同一公开 OpenList 入口读库：`OPENLIST_ORIGIN= OPENLIST_HOST= FILE_LOCATION_DB_FILE=data/file-location-development.sqlite npm run dev`。不改生产配置。

### 文件定位扫描优化

- 约定：保留快照、查询及增量契约；单进程内最多 3 个目录请求并行，请求启动间隔至少 450ms。进度为动态发现数，不是全盘固定总量。
- 已完成：`server/file-location.mjs`，限速、目录计数和排队状态。
- 已完成：`server/index.mjs`，接入并发参数与限速，缺失目录响应体时拒绝发布。
- 已完成：`src/components/FileLocation.tsx`，状态栏显示扫描计数与排队。
- 已完成：`server/file-location.test.mjs`，补齐并发、限速、排队进度及异常响应保留快照用例。
- 已完成：`docs/文件定位-索引方案.md`，同步进度契约、并发限速、末级口径和增量触发。
- 已完成：`npm run build`、33 项服务端测试及模拟挂载浏览器验收。页面从「已扫描 1 个，已发现 4 个」切换为 3 个末级目录；没有重扫真实挂载，不提交、不部署。

### 末级目录容量

- 约定：按当前已发布快照汇总末级目录内文件字节；空目录为 `0 B`，缺少有效大小时容量未知，不重扫网盘。
- 已完成：`server/file-location.mjs`，按查询页汇总容量。
- 已完成：`src/components/FileLocation.tsx`，标注目录容量和未知状态。
- 已完成：`server/file-location.test.mjs`，覆盖合计、分页、未知及增量变化；局部更新仅验证已索引或明确指定的路径。
- 已完成：`docs/文件定位-索引方案.md`，同步容量口径。
- 已完成：前端构建、33 项服务端测试和本机浏览器验收。现有 1,961 个末级目录均可统计，容量合计 245,400,285,829,788 字节（约 223.19 TiB）；索引时间戳未变，未重扫、未提交、未部署。

### 全部文件和目录容量

- 约定：两种视图统一汇总目录下所有层级的已索引文件；文件行仍显示自身大小，空目录为 `0 B`，有未知文件时目录容量未知。
- 已完成：`server/file-location.mjs`，两种模式复用按页汇总。
- 已完成：`src/components/FileLocation.tsx`，两种模式提示未知目录容量。
- 已完成：`server/file-location.test.mjs`，覆盖父目录递归合计、未知大小及增量更新。
- 已完成：`docs/文件定位-索引方案.md`，同步两种视图的容量口径。
- 已完成：前端构建、33 项服务端测试和本机浏览器验收；「全部文件和目录」中的 `/123pan/HLS` 等父目录显示容量。原索引时间戳不变，未重扫、未提交、未部署。

### 123 云盘重复文件

- 维护：执行者逐文件更新；真实快照补齐和视图验收为检查点，未经明确授权不提交或部署。
- 约定：同挂载内按 MD5 和大小分组；展示完整路径及覆盖率，不删除文件、不估算可释放空间。
- 已完成：12 个分散目录抽查，11,936 / 11,936 个文件通过 OpenList `hash_info.md5` 获得有效指纹。
- 已完成：`server/file-location.mjs` 新增可空 MD5、旧库迁移、全量和增量写入、分组查询及覆盖率。
- 已完成：`server/index.mjs` 将 `mode=duplicates` 接入已鉴权的查询入口。
- 已完成：`src/components/FileLocation.tsx` 增加重复文件视图、覆盖率、组内完整路径和按组分页，使用独立样式类。
- 已完成：`src/styles.css` 增加分组和完整路径换行样式。
- 已完成：`server/file-location.test.mjs` 覆盖旧库迁移、改名副本、缺指纹、挂载隔离、失败和增量；39 项服务端测试通过。
- 已完成：真实本机快照全量只读补齐，遍历 2,295 个目录（含根），零重试，原子发布于 `2026-12-07T00:32:08.850Z`。
- 已完成：`docs/文件定位-索引方案.md` 第 2、5、9 节更新数据模型、HTTP 契约与边界。
- 已完成：前端构建及差异检查；隔离浏览器验证 26 组分页、改名文件搜索、展开完整路径及缺指纹计数；真实本机预览 `http://127.0.0.1:6191/` 验证旧快照仍可读。
- 已完成：真实 SQLite `quick_check` 与 API 一致，99,561 / 99,561 个文件有指纹，5,546 组涉及 11,113 个文件，每组保留一份后多出的副本为 5,567 个。真实浏览器确认统计及展开最大组的 9 条路径；未提交、未部署。
- 已完成：本地独立提交 `831af76`，并行热搜、Emby 改动未纳入。隔离构建完成，生产后端按现网基线叠加查重路由。
- 已完成：Vultr 发布。较旧的生产快照以 1.9 MB 增量在私有暂存目录重建，逻辑 SHA-256 与本机新快照一致，SQLite 完整性通过；无需重扫，未修改 `.env`，未触发回滚。备份 `/opt/web-disk-manager.dupes-backup.ZVnHYaO7`，PM2 PID `2014356`。
- 已完成：源站及公网验收。未授权查重返回 `401`；浏览器解锁后可展开最大组的 9 条路径。99,561 个文件指纹全覆盖，5,546 组重复；既有目录容量和接口探针通过，公网首页与静态制品一致。未推送 Git 远端。

### 文件定位独立发布

- 已确认：用户授权本地提交及线上部署；本次只包含「文件定位」及其 SQLite 索引，不提交或覆盖热搜留存、Emby 迁移等其他工作区变更，不推送 Git 远端。
- 已完成：确认 Vultr SSH、Node v24 及现有站点可用；文件定位独立提交 `679961e`，其他改动未纳入。
- 已确认：线上文件定位先弹窗验证 First name；既有文件管理等入口不改变。授权值仅落生产环境，不写源码或版本库。
- 已完成：`server/index.mjs`，生产默认关闭未配置的文件定位接口，提供限次解锁与会话。
- 已完成：`src/components/FileLocation.tsx`，入口弹窗及会话失效后重新验证。
- 已完成：`server/file-location.test.mjs`，覆盖未授权、校验失败、Cookie 和限次。
- 已完成：`.env.example`，登记生产访问配置。
- 已完成：索引方案，补充解锁接口及使用边界。
- 已完成：33 项服务端测试、前端构建，以及本机浏览器验证弹窗、错误姓名和解锁后索引。
- 已完成：隔离重建 `482256f`，前端 JS、CSS 的 SHA-256 均与线上活动资产一致。
- 已完成：鉴权提交 `953380f`；隔离前端制品已验证，后端补丁可无冲突叠加至生产副本。
- 已完成：本机与生产 `/123pan` 同挂载 ID、配置指纹且无嵌套挂载；入口地址不同，只在发布快照副本重绑定索引域。
- 已完成：`server/index.mjs` 已增加独立强制校验开关，本地提交 `a9af335`；现网 PM2 沿用原环境模式，避免改变既有缓存、热榜与 Feral 行为。
- 已完成：`.env.example` 登记 `FILE_LOCATION_REQUIRE_ACCESS=1` 的使用条件。
- 已完成：索引方案登记独立强制校验开关及其会话行为。
- 已完成：`server/file-location.test.mjs` 增加非 production 模式强制签发 Secure Cookie 的回归断言。
- 已完成：快照副本通过 SQLite 完整性检查，原发布时间未变，101,788 条记录、2,267 个目录、无孤立索引域。
- 已完成：隔离制品在 Vultr 通过 SHA-256 和 Node 语法检查。仅切换文件定位后端、首页资产及快照，保留原环境模式和已有模块；备份 `/opt/web-disk-manager.file-location-backup.533nL9Pj`，PM2 新进程 `2004327`，未触发回滚。
- 已完成：源站确认未验证不可读写、验证会话为 Secure Cookie、快照未重扫，现有配置、挂载、热搜和无签名播放探针的状态码未变。
- 已完成：公网首页和两份资产哈希一致；浏览器确认弹框及解锁、末级目录 1,961 个、全部条目 101,788 个，两个视图均显示容量（`/123pan/HLS` 为 35.9 GB）。未推送 Git 远端。

### 文件定位生产快照恢复

- 已完成：线上解锁后 `/123pan` 无目录；通过 OpenList 历史配置和生产 SQLite 核对，两份历史快照与当前挂载仅 `AccessToken` 不同，应用凭据、授权模式和根目录 `0` 一致。
- 已完成：生产库备份 `/opt/web-disk-manager.locator-recovery.6_z_q1v4/before.sqlite`。事务复制最新快照至当前索引域，保留历史快照和原快照时间；SQLite 完整性通过，未重启、未扫盘、未改配置。
- 已完成：公网未解锁请求返回 `401`；解锁后验证末级目录 1,989 个、全部条目 101,954 条、重复文件 5,546 组。
- 维护：执行者每完成一份文件立即更新此节；验证与独立发布结束为提交检查点，未经授权不提交。
- 已完成：`server/file-location-scope.mjs`，仅对具备明确根目录及应用凭据的 123 Open 开放平台模式忽略 `AccessToken`；新指纹标记 `v2:`。
- 已完成：`server/index.mjs` 接入 `fileLocationScopeId`，查询和自动刷新复用同一个索引键。
- 已完成：`server/file-location-scope.test.mjs`，覆盖换令牌、账号及目录隔离、其他配置与旧键回退。
- 已完成：`docs/文件定位-索引方案.md` 记录新键及受限迁移；本地索引键与文件定位 8 项测试通过。
- 已完成：只在生产基线上叠加索引键模块和接线；生产 Node 验证 3 项通过。SQLite 备份至 `/opt/web-disk-manager.locator-v2.dc85uZcy/before.sqlite`，旧后端同目录 `before-index.mjs`，保留旧键和原索引时间，未重扫。
- 已完成：WDM 重启后公网首页 `200`、未解锁 `401`、解锁后末级目录 1,989 个、全部条目 101,954 条、重复 5,546 组。SQLite 完整性通过，未发布前端或其他模块，未提交 Git。

### 手动更新指定目录

- 约定：目录结果行提供「更新此目录」，POST `action: update-directory` 携带 `path`，仅刷新所选目录子树；「更新索引」仍为全量。
- 维护：执行者逐文件更新本节；验证完成为提交检查点，未经授权不提交、不部署。
- 已完成：`server/file-location.mjs`（目录验证与任务错误状态）。
- 已完成：`server/index.mjs`（局部刷新接口）。
- 已完成：`src/components/FileLocation.tsx`（目录行按钮）。
- 已完成：`src/styles.css`（操作列）。
- 已完成：`server/file-location.test.mjs`（接口与扫描隔离用例）。
- 已完成：`docs/文件定位-索引方案.md`（第 4、5 节）。
- 已完成：索引相关测试 8 项及 `npm run build` 通过；用模拟数据在浏览器确认仅目录行显示按钮、扫描时显示进度并禁用按钮、完成后自动刷新列表。未访问实盘。

### Vultr 文件定位全量定时扫描

- 约定：北京时间每日 01:00、09:00、17:00；只扫描 `/123pan`；复用生产 WDM 回环索引 API；忙则跳过，不补跑错过的时段。
- 维护：执行者逐文件更新本节；验证并启用为检查点，未经授权不提交。
- 已完成：`scripts/wdm-file-location-scan.mjs`。
- 已完成：`scripts/wdm-file-location-scan.service`。
- 已完成：`scripts/wdm-file-location-scan.timer`。
- 已完成：Vultr 安装并启用 `wdm-file-location-scan.timer`；systemd 配置校验与回环鉴权只读预检通过，索引已初始化且空闲。下次触发为北京时间 2026-12-13 09:00；服务尚未执行，未重启 WDM、未手动扫盘、未提交。

## Emby 分类管理

- 维护：执行者每完成一个文件立即更新此节；验证完成为提交检查点，未经授权不提交、不部署。
- 约定：入口紧跟「Emby 控制面板」。左栏浏览分类并选择作品目录，点击名称查看现有分类，勾选进入批量复制且清空右侧选择。右栏取消已有分类时弹框，确认后仍需工具栏「确定」才执行。
- 约定：沿用同名作品目录和相对路径；操作仅涉及 `.strm`，保留源和其他文件。同名目标文件不覆盖，部分存在时可补齐。
- 已完成：`server/emby-categories.mjs`，目录查询、复制和删除；优先 `/Emby-cos`，兼容 `/cos/Emby`，可用 `EMBY_CATEGORIES_ROOT` 指定。
- 已完成：`server/index.mjs`，注册分类路由。
- 已完成：`server/emby-categories.test.mjs`，覆盖浏览、批量复制、不覆盖、定向删除和并发变更保护。
- 已完成：`src/components/EmbyCategories.tsx`，双栏、批量选择、页面内取消分类确认及结果反馈。
- 已完成：`src/App.tsx`，分类入口紧跟控制面板。
- 已完成：前端构建、后端语法检查及 4 项模拟 OpenList 测试；模拟数据浏览器验收通过：已有分类自动勾选、取消弹窗、确认后暂存、提交后显示删除结果、进入批量清空目标。
- 未开始：真实 COS 写入验收和生产发布；本次无真实 COS 写入、无提交、无部署。
- 本地修复：`6189` 旧 Node 实例未注册新路由，将 API 请求回退到前端 HTML。分类页已补充非 JSON 响应提示；重建前端并重启本地测试后端，浏览器显示 9 个真实分类，接口只读核验「剧集」下有 31 个作品目录。
- 左栏 STRM 展示：`server/emby-categories.mjs` 已补当前目录的 `strmFiles`；`src/components/EmbyCategories.tsx` 已显示在文件夹之后，仅浏览不勾选；`server/emby-categories.test.mjs` 已加当前层和扩展名过滤覆盖。构建及 5 项测试通过；本地 `6189` 浏览器只读验证「人世间」显示 58 个 STRM 文件，无文件级复选框。

### 123 电影目录整理与播放缓存刷新

- 维护：执行者按阶段更新本节；目录核对和线上播放复测为检查点，不提交代码。
- 已确认：用户授权移动 `/123pan/movie` 根层的 22 个文件和刷新线上播放缓存。每个文件移到去掉扩展名的同名目录，不改原文件名。
- 已验证试移及回滚：旧路径缓存导致 CDN 403，新位置新取 URL 返回 206；回滚后原入口恢复 206。
- 已完成：盘点并匹配 22 个原文件、9 条现有 fileID 播放入口；生产缓存盘点有 2 条指向旧电影位置。
- 已完成：Vultr SQLite 备份 `/root/wdm-movie-cache-backup.hZ312f/playback.sqlite`，通过完整性检查。
- 已完成：同盘移动并逐个核验 22 个文件；根层仅 22 个同名子目录，无散放文件。样本新路径 CDN Range 206。
- 已完成：按受影响的 fileID 清理 2 条旧直链，仅重启 Vultr WDM。现有 9 条 Emby 电影入口均 302 到新路径且 CDN Range 206，9 条新缓存均落盘；其他有效直链及片长记录无缺失，未修改 STRM、未重启 Emby 或 OpenList。

## 阿里云 Jellyfin 并行试装

- 维护：由执行者在每个配置文件落盘或验证阶段结束后立即更新本节。部署和隔离验证为检查点，未经明确同意不提交。
- 已确认：阿里云并行部署，拟用 `127.0.0.1:5277`，不替换 ai-emby，不变更生产反代或开放公网。外网镜像及元数据源借助 Vultr，不代理 123 云盘播放流量。
- 已完成：阿里云 Docker 可用，`5277` 空闲，约 26 GB 可用空间，COS 媒体挂载可见。
- 已完成：阿里云已准备独立 `/opt/jellyfin/config` 和 `/opt/jellyfin/cache`，容器拟用 `10001:10001`。
- 已完成：独立样本目录 `/opt/jellyfin/samples` 内两份只读 STRM，分别为《空军一号》和《庆余年》S02E01；内容与 COS 原件一致，均指向 WDM 的 `fileId` 播放入口。COS 原件未修改。
- 已确认：Vultr SSH 握手不稳定，用户同意网络可行时从 GHCR 直拉镜像；不因镜像直拉变更公网入口或播放流量路线。
- 已完成：阿里云从 GHCR 直拉并校验官方镜像 `sha256:fea863d0cd9ec445985d9c75fc6ed64e38a1d2766cf0c250a33d553f4fc1b771`，Jellyfin `12.4.0` 已在独立 bridge 启动，不发布 Docker 端口，样本挂载为只读。
- 已完成：阿里云已安装 `jellyfin-preview-proxy.service` 和 `jellyfin-preview-proxy.socket`，单元校验通过，监听仅 `127.0.0.1:5277`，待容器启动后验证转发。
- 已完成：独立 Docker 网络 `jellyfin-preview`，子网 `172.30.77.0/28`；部署前现有 ai-emby 的公开系统信息接口返回 200。
- 已验证：阿里云直连 `image.tmdb.org` 收到 HTTP 响应，但 TMDB API、TVDB API 及 TVDB 图片域名超时；元数据中转仍未配置。
- 已验证：Vultr 恢复过一次 SSH 连接并收到 TMDB、TVDB API 的 HTTP 响应；已尝试在 Vultr 预拉官方镜像作为直拉过慢的备用路径，尚未向阿里云导入。
- 已完成：`/opt/jellyfin/jellyfin-preview-bootstrap.sh` 按摘要启动限额容器；临时单元在初始化期间遇到 503 结束，随后回环复验 `/health` 返回 `Healthy`，公开系统信息接口正常。
- 已完成：通过本机 SSH 隧道验证 `/web/index.html` 返回 200，安装向导待初始化。阿里云仅监听 `127.0.0.1:5277`，现有 ai-emby 的系统信息接口仍返回 200。
- 已完成：安装向导已完成，样本电影库和剧集库已登记。
- 已验证：试播期间 `ffprobe` 触发 Jellyfin 容器 512 MiB 内存上限，内核终止 Jellyfin 并自动重启。在线调整当前容器至 768 MiB 内存、1280 MiB 内存与 swap 合计；两条样本的 CDN Range 均返回 206，容器内逐条媒体探测均成功，健康检查正常且重启次数未增加。重建容器时需沿用新限额。
- 未开始：客户端实际播放、拖动与流量去向复验，以及刮削中转。未提交。
- 已完成：`/opt/jellyfin/jellyfin-preview-mount-cos.sh` 重建试装容器，将现有 COS `/srv/emby-cos` 只读映射到 `/media-cos`。保留原配置、缓存、`/media` 样本和现行资源限额；旧容器 `jellyfin-before-cos` 停止并留作回退，未登记 COS 全库或触发全库扫描。
- 已验证：容器能列出 9 个 COS 分类并打开一条 `.strm` 读取，Docker 确认挂载只读；Jellyfin `/health` 返回 `Healthy`，本机 SSH 隧道网页返回 200，原 ai-emby 返回 200。未验证宿主机重启后 COS 挂载顺序。
- 已结案：用户裁定当前 Jellyfin 方案不可行，授权完全卸载。阿里云已删除 `jellyfin` 和 `jellyfin-before-cos` 容器、官方镜像及其镜像层、`jellyfin-preview` 网络、`/opt/jellyfin` 配置与数据、专用 systemd 入口；本机隧道和临时部署文件已清理。Vultr 无 Jellyfin 容器或镜像。复验阿里云 `5277` 无监听，现有 ai-emby、OpenList 均返回 200，COS 挂载保留。未提交。

## STRM 从 COS 迁往阿里云

- 维护：执行者逐文件落盘后更新本节。数据校验、生产切换与播放验收分别记录；未经明确同意不提交。
- 约定：宿主数据目录 `/home/admin/strm`，WDM 专用挂载 `/Emby-strm`；尽量保持生产容器原 `/media/emby-cos` 路径，`/media/emby-cdn` 不变。源端 COS 保留用于回滚，现有 STRM 的签名 URL 不改。
- 已完成：生产只读盘点，`ai-emby` 通过 `rprivate` 挂载 `/srv`，原 STRM 库从 `/srv/emby-cos` 读取；阿里云备用 OpenList 与主站挂载列表不同。
- 已完成：阿里云数据复制，`rclone check --download` 全量校验 1,409 个 STRM、0 差异，归属 `admin:admin`。57 个 OpenList `.openlist` 不作为媒体数据迁移；COS 原件未改。
- 已完成：`server/strm-storage.mjs`，校验专用 SFTP 挂载的目标主机和根目录，拒绝子挂载和非法目标路径。
- 已完成：`server/index.mjs`，生成、目标浏览、分类统一通过专用挂载校验；SFTP 视频 MD5 扫描跳过该挂载，媒体挂载状态查询精确匹配挂载点，控制面板不再允许重启退役的 STRM rclone 单元。
- 已完成：`server/emby-categories.mjs`，移除旧 COS 自动探测及分类单独配置。
- 已完成：`server/emby-categories.test.mjs`，分类回归夹具切到 `/Emby-strm`。
- 已完成：`src/features/fs/api.ts`，添加专用目标查询。
- 已完成：`src/components/StrmManager.tsx`，目标列表只浏览阿里云挂载，保留多目录选择并明确展示配置错误。
- 已完成：`src/components/EmbyCategories.tsx`，分类界面显示新的挂载名称。
- 已完成：`src/components/EmbyManager.tsx`，说明更新为媒体挂载状态，目录示例与生产容器一致。
- 已完成：`server/strm-storage.test.mjs`，覆盖非法目标路径、错误驱动、错误目录、错误主机及挂载覆盖。
- 已完成：续做核对，生产仍读 COS；本地构建、后端语法、7 项测试和补丁格式校验通过。
- 用户已确认继续执行生产切换。已完成：补齐六个空分类，九个顶层分类一致。阿里云已启用持久绑定挂载 `srv-emby\x2dcos.mount`（`/home/admin/strm` → `/srv/emby-cos`），Docker 增加挂载依赖；原 `rclone-emby.service` 已停止并禁用但保留。
- 已完成：仅重启 `ai-emby`，容器 `/media/emby-cos` 与宿主目录实测设备号和 inode 一致（`65027:556384`）；容器健康、公开信息接口 200，原 `/media/emby-cdn` 独立挂载不变。COS 未删除。
- 已完成：容器读到 1,409 个 STRM；电影、剧集各一份与宿主 SHA-256 一致，两条原签名 URL 均一次跳转后返回 Range 206；公网 Emby 200，数据库容器未重启，没有触发重扫。systemd 单元校验通过，未实际重启宿主机。
- 用户已明确无需加固管理入口，授权 WDM 生成和分类一起上线。保持现有登录策略；新 SFTP 账户使用隔离目录和来源限制，仅对 `/Emby-strm` 隐去管理列表中的连接配置，不改其他挂载行为。
- 已完成：`server/index.mjs` 对 `/Emby-strm` 隐去 `addition`；进行中：隔离账户、主 OpenList 挂载、WDM 发布和验收。
- 已完成：阿里云 `wdm-strm` 账户仅允许 Vultr 的专用密钥，通过 SFTP chroot 访问同一个 `/home/admin/strm`；隔离绑定已持久化。从 Vultr 按固定主机公钥验证登录和九个分类。
- 已完成：仅将 STRM 后端补丁与两个模块发布到 Vultr，旧 COS 目标已返回 400；待新挂载时 API 返回明确的 503。备份 `/opt/web-disk-manager.strm-storage-backup.VnFxNP`，旧前端入口暂留。
- 已完成：主 OpenList 新挂载 ID 15，`/Emby-strm` 为 `work`，读到九个分类；WDM 返回空连接配置，未返回新密钥。
- 已验证：真实 123 源目录生成一份 STRM，实际写入阿里云；分类复制、匹配通过。`server/emby-categories.mjs` 已修正真实 OpenList 删除参数为 `dir`，待上线复验。
- 已完成：`server/index.mjs` 加入仅回读同源 STRM 签名代理的内容校验；删除接口夹具已补参数断言。
- 已完成：`server/emby-categories.mjs` 对同名且同尺寸的 STRM 比较内容摘要后才匹配或删除，复制不增加内容回读。
- 已完成：`server/emby-categories.test.mjs` 覆盖同尺寸异内容及 OpenList 删除契约；7 项测试通过。修正后端已发，线上回读匹配、定向删除、保留源、清理临时分类均通过。
- 已完成：Vultr 前端入口原子切换至 `index-CeiRiG96.js`；公网浏览器实测生成与分类两页均列出 `/Emby-strm` 的九个分类。公网接口拒绝旧 COS 目标、不返回新连接配置；阿里云 Emby 未再次重启，仍健康且读到 1,409 个 STRM，没有测试残留。COS 原件保留，未提交。
- 项目资产：用户确认归档；已完成 [STRM 阿里云本地存储](docs/strm-aliyun-storage.md)，§1 拓扑、§2 配置、§3 验收及巡检、§4 回滚；已更新 [Emby 知识库](docs/emby-knowledge-base.md) §0 索引和 §3 写入路径说明。未提交。

### 阿里云 STRM 全量直链刷新

- 已完成：核对上轮生产验链记录，`/home/admin/strm` 的 1,410 条固定播放入口全部通过单字节读取；该轮不保证所有直链重新签发。
- 约定：本轮按用户要求重新签发全部 fileID 对应的 123 CDN 直链；仅在 Range 206 确认后更新 Vultr 播放缓存，保留 STRM 文件与片长数据。
- 已完成：独立进程试签 12 条，Vultr 取链、阿里云单字节验证，12/12 返回 Range 206；试跑未写生产缓存。
- 已完成：全量签发 1,410 条，重查生产目录与签名清单一致。
- 已完成：阿里云全量验证，首轮通过 1,406 条，4 条临时 403 在单独复测时全部通过；最终 1,410/1,410 返回单字节 Range 206。
- 已完成：生产 SQLite 备份 `/root/wdm-strm-refresh-20261208/pre-refresh.sqlite`，`quick_check` 通过；事务写入并逐条回读 1,410/1,410，零并发跳过。
- 用户确认：写入并回读成功后，仅重启 Vultr 的 WDM 以切换内存缓存；不重启 Emby 或 OpenList。
- 已完成：仅重启 WDM，公网首页恢复 HTTP 200；抽查 12 个公网播放入口，均返回 302 且目标与生产已更新的缓存完全一致。不改 STRM，不触发 Emby 重扫。
- 维护：执行者按生产步骤更新本节；小批和全量回读为检查点，不提交代码。

### 项目资产：追新归档超时告警

- 已登记：任一追新任务从 Transmission 确认下载完成起，超过 2 天（48 小时）仍无生产归档回执，必须通过阿里云邮件推送（DirectMail）通知项目负责人。以生产归档台账为准，不以 WDM 目录列表或缓存判定；已归档但未清理不属于此告警。
- 实现时复用已有 DirectMail 发信配置，收件人从配置读取；邮件至少包含剧名、集数或种子 ID、下载完成时间和未归档时长。告警只通知，不触发重跑或删除。
- 状态：需求已登记；未实现监控，未部署或启用定时器，未发信。后续由执行者在本节更新实现和验收结果；仅在用户明确同意后提交。

### T-9 WDM 本地持久化（§6.19）

- 执行者逐文件更新本节；本地合成测试通过为交付检查点，不提交。MDO 与联合清单由协调人维护。
- CLI：`--state-dir <绝对新路径> --crash-after-link` 首次启动并注入中断；`--state-dir <同路径> --resume` 恢复；不带状态参数仍创建临时目录。仅回环、仅合成。
- 已完成：`scripts/mdo-t9-strm-local-state.mjs`，校验并复用私有 SQLite、目标、签名材料和令牌。
- 已完成：`scripts/mdo-t9-strm-local.mjs`，接入 CLI；仅合成首次启动可在精确目标硬链接成功后触发 `SIGKILL`。
- 已完成：`scripts/mdo-t9-local-persistence.test.mjs`，验证中断时同一 inode 及未落成功账，重启 GET 为 `recovered`，重放不新增、不重新请求播放源；拒绝非法状态。
- 验证：隔离环境复跑 T-9、T-8、播放缓存与存储 75/75 通过。未改生产入口、MDO 或联合文档；未部署、访问真实服务或提交。

### DMIT aMule 网页管理

- 约定：允许 ED2K 独立目录落盘；123 CDN 中转仍不落盘、不改配置。用户授权启用 Web 和对公网开放 `8443/TCP`；公网入口须使用可信 HTTPS 和登录验证，原生管理端口不得对公网开放。用户授权 `80/TCP` 仅用于自动签发及续期 IP 证书，不提供登录页。
- 已完成：通过 Vultr 管理跳板定向安装 Debian aMule 2.3.3 及必要依赖；GRUB 未处理、未重启。
- 已完成：安装 DMIT 私有服务定义 `/etc/systemd/system/dmit-amule.service`，启动前设置专用防火墙表，未启用。
- 已完成：独立账户、下载目录和 `/var/lib/dmit-amule/.aMule/amule.conf`；主机侧生成并私存管理口令。
- 已完成：私有 Web 已启动并设置开机自启；正确口令可进后台，错误口令留在登录页；公网实测原生 `4711/TCP` 和 `4712/TCP` 均不可达。ED2K 已连接，显示 LowID；未实测文件下载。
- 已完成：双重校验并安装官方 Caddy 2.11.9 二进制 `/usr/local/bin/dmit-amule-caddy`。
- 已完成：安装并检查 `/etc/dmit-amule-https/Caddyfile`，HTTP 只响应证书挑战，HTTPS 代理另设登录。
- 已完成：安装并启动独立 `/etc/systemd/system/dmit-amule-https.service`；代理只用 TCP。
- 已完成：Let's Encrypt 可信 IP 证书签发，Caddy 自动续期；公网 `8443` 证书校验通过，未登录返回 `401`。从 Vultr 公网侧完成代理登录及 aMule 登录，看到下载后台。`80` 非挑战请求返回 `404`，没有新增 `443` 或 UDP 监听；两个服务均已设开机自启。
- 维护：执行者逐文件更新本节；私网登录验证和公网 HTTPS 验证各为检查点，未经同意不提交。

### aMule 迁移至阿里云香港

- 已完成：确认 SSH 指纹并核实目标 `47.242.141.241` 属于 `cn-hongkong`；DMIT 初检无下载文件和未完成任务。
- 约定：新节点采用独立 `hk-amule` 服务与目录，沿用登录口令；`8443/TCP` 为可信 HTTPS，`80/TCP` 仅供证书验证。新站验收前保留旧站，DMIT SSH 与 123 CDN 中转不动。
- 已完成：香港 Debian 12 安装 aMule 2.3.3；依赖解析同时升级 `libpcre2-8-0`，未重启。
- 已完成：香港下载账户、目录、`amule.conf` 和旧 Web 口令迁移，EC 口令独立生成。
- 已完成：`hk-amule.service` 启动并设自启；回环返回登录表单，专用防火墙已保护原生端口。
- 已完成：从官方发行源校验并安装 `/usr/local/bin/hk-amule-caddy`。
- 已完成：`/etc/hk-amule-https/Caddyfile` 通过解析，公网标识 `47.242.141.241`、监听 ECS 内网网卡地址。
- 已完成：`hk-amule-https.service` 已启动及设自启；`80` 公网返回 `404`，Let's Encrypt IP 证书签发成功。指定默认 SNI 后，在主机内使用公网 IP 校验证书通过，匿名返回 `401`，沿用口令完成两层登录并进入下载后台。
- 已完成：用户放行 ECS `i-j6cakhdcfqct1ppraqnu` 的 `8443/TCP`，从公网验收证书、`401`、双层登录和下载后台通过；`80` 返回 `404`。
- 已完成：DMIT 卸载前复核，下载目录和暂存目录均为空，并记录 SSH 配置校验和。
- 已完成：停用 DMIT 两个专用服务，停机后再次核对目录为空，定向卸载 aMule 及五项专用依赖。
- 已完成：删除 DMIT 的服务定义、专用代理及证书状态、口令文件、下载目录、账户和防火墙表。复验无相关软件包、进程或端口残留，旧 `80/8443` 公网拒绝连接，香港入口仍通过 TLS 校验。
- 已完成：Vultr 到 DMIT 的 SSH 登录正常，SSH 和 123 CDN 中转相关配置的校验和保持不变；未发起 CDN 请求、未处理 GRUB、未重启。
- 维护：执行者逐件更新；公网登录成功及旧站卸载复验后交付，不自动提交。

### WDM 阿里云香港文件挂载

- 已完成：香港节点仅卸载 `baidunetdisk` 4.11.5，未自动清理共享依赖；复验 `hk-amule` 和 `hk-amule-https` 均正常。
- 已完成：Vultr 到香港 SSH `22/TCP` 可达；生产 OpenList 支持 SFTP，现有 `/115`、`/baidu` 挂载状态正常，均未修改。
- 已完成：修复 WDM 公网匿名可见挂载配置的问题；生产 Nginx 站点启用 HTTPS 登录、HTTP 308 和 `3001` 公网网卡入站拒绝。公网匿名首页及挂载 API 返回 `401`，已授权首页 `200`；STRM 仍按签名校验，热榜保留原 Bearer 鉴权。
- 已完成：香港 SFTP 专用账户 `wdm-hk-transfer`、`/etc/ssh/sshd_config.d/90-wdm-hk-transfer.conf`、`/srv/wdm-hk/incoming`；仅限 Vultr 使用专用密钥，禁用密码、shell 及转发。Vultr 按固定香港 SSH 指纹实测登录与列目录正常。
- 已完成：OpenList `/aliyun-hk` 挂载 ID 16、状态 `work`。通过公网 WDM 登录上传并列出 36 字节测试文件，香港本机核对内容一致，再经 WDM 删除并复核零残留。香港 aMule 及 SSH 正常；未从 `/115` 发起测试。
- 待办：此前匿名管理接口可能暴露了旧挂载凭据；建议逐项轮换，未经授权未变更既有挂载。
- 维护：执行者逐项更新；匿名访问拦截及 SFTP 小文件读写通过后交付，不自动提交。

### 115 到香港直拉

- 已完成：只解析 `/115/云下载` 中指定的 S03E02 文件（5,599,381,853 字节），取得预期 SHA-1；香港接收目录空间充足。
- 已完成：香港对该直链发起限量 Range 测试，HTTP `403`；对照使用同一链接和请求头，香港与 Vultr 均为 `403`，链接标注未过期。没有证据表明是香港出口单独被拒。
- 已复核：原 Vultr 复制任务不在活动队列，历史记录为 `context canceled`；香港保留 4,653,056 字节的不完整文件，未修改。
- 已完成：香港通过独立 `tv` 客户端扫码，115 返回状态 `2`；已在香港兑换会话，凭据只在服务器私有运行目录，扫码临时状态已删除。未修改生产 Web 授权。
- 已完成：香港隔离 OpenList 仅监听 `127.0.0.1:15244`，用当地授权解析指定文件，1 MiB Range 返回 `206` 且读取长度正确。未改 Vultr 的生产挂载。
- 已完成：香港直接从 115 CDN 下载指定文件，Vultr 未承载文件数据。发布服务核对 5,599,381,853 字节和 SHA-1 后原子发布；WDM 刷新 `/aliyun-hk` 复验大小一致。旧 4,653,056 字节残件保留在 `/srv/wdm-hk/.direct-115-s03e02/previous-incomplete`。
- 已完成：临时 OpenList 和发布服务均退出；临时授权文件、数据库、工具目录和本机扫码图片已清理，香港回环 `15244` 无监听，aMule 和 SSH 仍正常。此为单次直拉，WDM 的常规复制路由未变更。
- 维护：执行者逐项更新；直拉文件大小与 SHA-1 验证通过后交付，不自动提交。

### WDM 到香港的复制与移动

- 已确认需求：所有网盘来源，凡从 WDM 发起复制或移动到 `/aliyun-hk` 或其子目录，文件数据不得经过 Vultr；失败或来源尚未接入都不得回退到 Vultr。其他目的地及现有播放链路不在改造范围。
- 已确认执行方案：Vultr 仅派发任务和读取状态，香港负责直拉、暂存、校验与发布。移动仅在整批目标文件校验并发布成功、核对源文件未变化后，才在香港发起源端移除；删除失败单独报告，不撤销已经验证的香港副本。
- 已完成：`docs/wdm-hk-transfer-implementation.md` §1 共同契约、§2 香港任务、§3 WDM 任务、§4 检查点、§5 上线前提。
- 本地已完成：`server/index.mjs`（主站路由、取消、阻止 rclone 接收香港目标）、`src/types.ts`（任务状态）、`src/features/fs/api.ts`（取消接口）、`src/components/Panel.tsx`（双栏进度、取消、显示未删除源）；生产构建通过。
- 本地已完成：`server/hk-transfer-client.mjs`（回环请求、路径、稳定失败原因）及 `server/hk-transfer-client.test.mjs`（7 项通过）。
- 本地已完成：`server/hk-transfer-routing.test.mjs`（3 项通过；只使用模拟服务，验证不回退）。
- 本地已完成：`server/hk-transfer-worker.mjs`（香港暂存、校验和发布）及 `server/hk-transfer-worker.test.mjs`（16 项通过，包括 SHA-1 与合成移动保护）。真实 OpenList 适配器只支持复制；无按版本安全删除能力时不传输、不删除。
- 本地已完成：`scripts/install-hk-openlist.mjs`（隔离暂存、SHA-256 后发布）、`scripts/install-hk-openlist.test.mjs`（5 项通过，连同香港传输回归共 31 项）、交接稿 §6（二进制安装、启动与清理顺序）。
- 香港已完成（用户批准仅部署安装脚本）：`/usr/local/lib/wdm-hk-tools/install-hk-openlist.mjs`，同目录私有 Node.js `v22.24.0`。远程 5 项合成验收通过，测试目录已清理；未安装实际 OpenList、未启动服务、未切换 WDM 路由。
- 香港已完成：用户批准对齐环境、逐网盘验收后切 WDM。两端均为 Debian 12 x86_64；香港私有工具链已对齐 Vultr Node.js `24.22.1`、npm `11.19.1`，OpenList `v4.2.10`（构建 `7c26f10`）已核对 SHA-256 后安装。执行端文件位于 `/usr/local/lib/wdm-hk-executor`，香港 Linux 非 root 合成测试 16 项通过。
- 香港已完成：`scripts/wdm-hk-openlist.service` 已部署并启用，独立用户和数据库，`127.0.0.1:5244/ping` 通过。新库仅有 guest，已在隔离库初始化独立管理员，未触碰 Vultr 数据库。
- 香港已完成：`scripts/wdm-hk-transfer-worker.service` 已部署并启用，`127.0.0.1:3071`；使用共同 bind mount 修复原子发布，真实香港 OpenList 的 `/wdm-health` 合成来源经执行端落盘 24 字节通过。未使用实盘凭据。
- 控制面已完成：`scripts/91-wdm-hk-control.conf` 部署到香港；`scripts/wdm-hk-control.service` 部署到 Vultr。仅 Vultr 专用账号可转发香港 `127.0.0.1:3071`；匿名 401、有效令牌查询未知任务 404、OpenList `5244` 转发被拒。
- 复制验收完成：`/115` 香港独立 TV 授权，任务 `945026c8-1084-4251-a638-6969c4b214ab` 落盘 5,599,381,853 字节，香港独立复核 SHA-1 匹配；观测到香港 OpenList 的外部 HTTPS 连接，未观测到 Vultr。未改生产 115 挂载。
- 用户确认：其它来源全部验收通过后才切 WDM 生产路由。`scripts/wdm-hk-source-acceptance.mjs` 已部署；`/cos`、`/r2`、`/feral` 香港出站读取、完整复制、落盘大小复核均通过（155、9,777、252 字节，无源端哈希）。
- 复制验收完成：`/Emby-strm` 原密钥仅限 Vultr；`scripts/69-wdm-strm-hk-readonly.conf` 已在源站部署香港专用只读密钥，原 Vultr 规则不变。香港直连 `139.196.121.33:22`、Range 及完整 124 字节落盘通过。
- 百度复制验收完成：使用用户独立 OAuth，修正香港刷新地址为 `https://api.oplist.org/baiduyun/renewapi` 后目录刷新通过，香港 Range `206` 和完整 57,470 字节落盘通过；无源端哈希，复核大小。Vultr 百度挂载未改。
- 夸克复制验收完成：香港独立会话，`/p/` Range `206`、香港 OpenList 外部 HTTPS 连接及完整 248,789 字节落盘通过；无源端哈希，复核大小。样本已清理，Vultr 夸克挂载未改。
- 暂停：用户确认目前没有香港独立的 123 开放平台凭据，选择不共用 `.env` 中现有凭据。`/123pan` 未接入香港；待获得独立 `ClientID` / `ClientSecret` 后继续验收。
- 已发布：应用户最新确认，`/115`、`/cos`、`/r2`、`/feral`、`/Emby-strm`、`/baidu`、`/quark` 到 `/aliyun-hk` 及子目录的复制由香港直拉。Vultr 仅更新 WDM 后端香港路由和控制客户端，保留前端和其他处理逻辑；私有回滚备份在 `/opt/web-disk-manager/.hk-release-20261212`。没有提交。
- 已验证：香港专用套件 27 项通过。生产 WDM 派发 COS 实际复制（任务 `309c7646-45c8-4fd4-9d03-97c764bdab16`，155 字节），香港落盘核对后已清理验收副本。123 到香港返回 409，替代 rclone 入口返回 400，不回退；移动在香港拒绝无按版本删除能力的来源。香港目录列表正常，公网未登录仍为 401。
- 维护：执行者逐项更新；直拉和移动失败保护验证通过后作为交付检查点，未经明确同意不提交。

### 香港公網分享連結

- 已確認：新增僅供 `/aliyun-hk` 的單檔分享按鈕，連結使用 `https://47.242.141.241:8443`，持有人免登入，24 小時到期；檔案流量不經 Vultr。既有 123 直鏈與 aMule 登入不變。
- 已完成：`server/hk-file-share.mjs`、`server/hk-file-share.test.mjs`、`server/index.mjs`（WDM 簽發 `POST /api/fs/hk-share`，沿用站點登入）、`src/features/fs/api.ts`（獨立 mutation）、`src/components/Panel.tsx`（僅香港顯示，單檔可用，提示到期時間）。
- 維護：執行者逐檔更新；簽發、逾期、路徑限制和直接下載通過後為交付檢查點；未獲明確同意不提交。
- 驗證完成：香港 Linux 6 項皆通過（含符號連結），WDM 建置通過，既有香港複製路由 4 項通過。已重建生產前端基線 `index-CeiRiG96.js`，不夾帶未發布的複製進度介面。已寫入獨立唯讀服務 `scripts/wdm-hk-file-share.service`；進行中：香港入口與最小 WDM 生產補丁。
- 已上線：香港 `wdm-hk-file-share.service` 只在 `127.0.0.1:3082` 讀檔，`scripts/wdm-hk-file-share.caddy` 只代理 `/hk-share/*`。Vultr 簽發 API 已發布，前端已原子切換至 `index-4G66MKa3.js`。
- 生產驗收完成：24 小時效期、中文附件名、免登入完整下載與 Range、篡改和未簽名拒絕；WDM 匿名簽發及 aMule 首頁仍回 401 並保留登入提示，目錄和其他掛載不可簽發。服務日誌未見驗收用簽名 URL。瀏覽器以生產前端產物和模擬 API 確認：COS 不顯示按鈕，香港目錄不可用，香港單檔顯示分享對話框。樣本及重複的暫存密鑰已清理。
- 回滾備份：香港 `/root/wdm-hk-share.0RfKHK/Caddyfile.before`、Vultr `/opt/web-disk-manager/.hk-share-stage.YpjjlN`。WDM `.env` 使用 `HK_FILE_SHARE_SECRET`、`HK_FILE_SHARE_ORIGIN`；香港 `/etc/wdm-hk-file-share.env` 使用配對簽名密鑰、`HK_FILE_SHARE_ROOT`、`HK_FILE_SHARE_PORT`。未提交。

### 香港直拉底部進度

- 約定：底部任務列顯示香港直拉容量、狀態與百分比，不改資料路線或任務權限。
- 已完成：`server/index.mjs`（`GET /api/fs/transfer/hk-tasks`，共用單任務查詢，終態短暫保留）、`src/features/fs/api.ts`（輪詢端點）、`src/components/TaskBar.tsx`（香港進度及詳情）、`server/hk-transfer-routing.test.mjs`（列表進度、終態和暫時失聯）。29 項回歸通過；隔離發版建置成功；模擬瀏覽器實測底部進度與展開詳情顯示 50% 和 6.0 / 12.0 GB。
- 由執行者逐檔更新；完成測試與上線核對後為交付檢查點，未獲同意不提交。
- 已上線：等《Proxies》19,311,607,254 位元組完整落盤且香港暫存清空才重啟 Vultr WDM，香港執行端未重啟。生產前端 `index-Di9k4-zf.js`，回滾備份 `/opt/web-disk-manager/.hk-taskbar-stage.KHjKjl`。任務列表回環 200、公網匿名 401；已確認 WDM 香港列表可見《Proxies》。本次前端動態進度以模擬資料驗證，未重傳使用者檔案。未提交。
- 传输速率已上线：`src/components/TaskBar.tsx` 按相邻轮询的字节差显示香港直拉的近期速率，首笔、失联或进入校验时不显示旧速率。隔离构建通过，浏览器用模拟数据验证约 10 MB/s。生产前端 `index-B_BB2mb4.js`，回滚备份 `/opt/web-disk-manager/.hk-speed-stage.4rJMvh`；未重启 WDM 或香港执行端，未提交。

### 115 手动刷新

- 约定：仅 `/115` 及子目录的手动刷新、`F3` 使用 `refresh=1`；普通浏览、自动刷新和其他挂载不变。
- 已完成：`src/features/fs/api.ts`（强制刷新请求并校验业务状态）、`src/components/Panel.tsx`（按钮与 F3 共用刷新逻辑，更新对应目录视图）。隔离构建通过；浏览器模拟验证 115 普通访问用 `refresh=0`，按钮和 F3 均用 `refresh=1` 并更新显示，COS 刷新仍用 `refresh=0`。
- 已上线：Vultr 前端 `index-B2NsNYDl.js`，回滚备份 `/opt/web-disk-manager/.refresh115-stage.NgtNko`。未重启服务，未提交。

### DMIT 独立 115 下载

- 约定：单次下载《Bad Day》，仅 DMIT 请求 115 并落盘；Vultr 只作为 SSH 管理跳板，不复用现有会话，不更改香港或 WDM 路由。
- 已完成：校验 DMIT SSH 与磁盘，约 27.9 GB 可用；源文件 14,972,033,306 字节，有 SHA-1。原生产直链在 DMIT 返回 403，未启动下载。
- 已完成：DMIT 独立 `qandroid` 扫码状态 2，凭据仅在 DMIT；隔离 OpenList v4.2.10 仅监听 `127.0.0.1:15244`，1 MiB Range 试读 1.21 秒。
- 首次下载失败：`wdm-dmit-115-bad-day.service` 因读取超时留下 2,705,292,756 字节私有残片。其后 `wdm-dmit-115-bad-day-resume.service` 核对断点并续传，已完整落盘 14,972,033,306 字节并通过 SHA-1 校验；成品仍不在 `/dmit` 挂载。

### DMIT 挂载和公开分享

- 已确认：`/dmit` 只挂载可写成品目录；DMIT 公网 IP `191.222.217.24:8443` 提供 24 小时签名单文件下载，不经过 Vultr。授权、工具与残片不进入挂载。
- 已写入 `server/hk-file-share.mjs`：DMIT 独立路径和签名域，香港旧签名保留；`server/index.mjs`：独立 DMIT 签发端点；`src/features/fs/api.ts`：按站点选择签发端点。进行中：`src/components/Panel.tsx`；其后为部署验收。由执行者逐文件更新；公网 Range 和原香港分享回归通过后为交付检查点，不提交。
- 已写入 `src/components/Panel.tsx` 和 `scripts/wdm-dmit-share.caddy`，本地构建通过；生产 OpenList `/dmit` 已注册，回环列表 200，SFTP 专用 chroot 和来源限制已验证。DMIT 下载失败的 2,705,292,756 字节残片未进入挂载。进行中：HTTPS、生产签发和前端发布。
- 已写入 `scripts/wdm-dmit-share.service`（回环、只读沙箱）和 `scripts/wdm-dmit-https.service`（公网 TLS 网关）；隔离生产前端产物 `index-CZYiX970.js` 已构建。
- `server/index.mjs` 已本地隐藏 `/dmit` 的存储 `addition`；生产核对发现旧版管理列表确实返回私钥字段，未读取或回显字段值。`src/components/MountManager.tsx` 已禁用网页编辑 DMIT 连接配置，保留启停及删除。
- `server/hk-file-share.test.mjs` 已加入 DMIT Range 和两站签名隔离用例；最小生产前端已重建为 `index-WReQ2N3P.js`，尚未切换。
- DMIT Linux 7 项回归通过；Caddy `v2.11.9` 原传输完成并通过 SHA-256。`wdm-dmit-share` 和 `wdm-dmit-https` 已启用，`3082` 仅回环；Let's Encrypt IP 证书签发成功，公网 `8443` 严格验证证书并拒绝无签名请求。Vultr 私有发布暂存 `.dmit-share-stage.BQq7Az`，尚未切换 WDM。
- 已上线：确认香港无运行中任务后发布最小 WDM 后端补丁并重启，生产 `/dmit` 存储配置已脱敏；前端原子切换至 `index-WReQ2N3P.js`。私有回滚备份在 `/opt/web-disk-manager/.dmit-share-stage.BQq7Az`，冗余签名密钥已清理。
- 生产验收：DMIT 可通过 WDM 上传、改名、删除；签发 24 小时链接，公网免登录完整下载、HEAD 和 Range 均通过，篡改签名返回 404，匿名 WDM 签发返回 401，错误挂载返回 400。`80` 普通请求 404，公网 `3082` 无法连接。香港分享同样通过签发和公网下载回归；两地验收样本已清理。隔离浏览器确认 DMIT 单文件可打开分享对话框，COS 不显示按钮。未提交。

### DMIT 115 传输进度

- 已确认：上线 WDM 底栏只读状态；DMIT 下载文件、凭据、公开分享和香港传输不变。首个接入任务为《Bad Day》，已在 DMIT 校验长度与 SHA-1 并落盘，未移入 `/dmit`。
- 已写入：`scripts/wdm-dmit-bad-day-status.py`（固定任务状态采集，原子缓存，终态结束采集）、`server/dmit-transfer-status.mjs`（快照校验、失联标记和 24 小时保留）、`server/index.mjs`（新增 `GET /api/fs/transfer/task-feed`，旧香港端点不变）、`src/features/fs/api.ts`（按来源区分任务数据）、`src/components/TaskBar.tsx`（DMIT 和香港各自显示进度；按采样字节差测速）、`server/dmit-transfer-status.test.mjs`（状态快照测试）。
- 已上线并验证：隔离生产构建 `index-CQmhInLE.js`；回归 15 项通过，1 项 Linux 专属测试本机跳过。隔离浏览器验证模拟实时速率 `10.00 MB/s`、重试隐藏速率、完成显示 100%。生产回环接口返回真实完成状态和 SHA-1 通过，公网匿名访问返回 401。
- 范围：只接入《Bad Day》这次独立下载；未自动接入其他 DMIT 任务。采集在终态退出，没有新增常驻 SSH 进程；未重启 DMIT 下载服务或移动成品。Vultr 私有回滚备份 `/opt/web-disk-manager/.dmit-status-stage.IRLTc6`。未提交。
- 维护：执行者逐文件更新；快照、前端速率和生产鉴权通过后交付；未经明确同意不提交。

### DMIT Bad Day 成品接入

- 用户确认仅挂载已完成子目录，不挂载 `/srv/wdm-downloads` 根目录。DMIT `/etc/fstab` 持久绑定 `/srv/wdm-downloads/bad-day` 至 `/srv/wdm-dmit/files/bad-day`，已核对为同一原文件，无复制；工具和其他任务目录不进入挂载。回滚备份：`/root/fstab.wdm-bad-day.slBNup`。
- 已验收：WDM 刷新 `/dmit/bad-day` 可列出 14,972,033,306 字节成品；真实签发和 DMIT 公网 HTTPS 单字节 Range `206` 通过。未重启分享服务，未提交。

### 直传目标迁移至 DMIT

- 用户要求各网盘直传切换 DMIT、对齐 Vultr 的 Node/npm、关闭香港直传。保留两地挂载与公开分享，源逐项验收，失败不得回退 Vultr，未经确认不提交。执行者逐文件维护本节；生产路由及分源验收为交付检查点。
- 已完成：香港直传执行端与 Vultr 专用控制隧道停用，停机前无活动连接或暂存任务；香港挂载列表正常，分享进程仍运行。
- 已完成：DMIT `/opt/wdm-node-v24.22.1` 安装与 Vultr 一致的 Node `v24.22.1`、npm/npx `11.19.1`，Node SHA-256 一致，分享服务未替换。
- `server/index.mjs` 显式拦截已发布并验证：香港停用，DMIT 未就绪时不回退，两个挂载仍可列表。WDM 回滚备份 `/opt/web-disk-manager/.dmit-transfer-stage.5RbaEe`。
- `server/hk-transfer-routing.test.mjs` 已增加复制、移动及 rclone 不绕回 Vultr 的迁移期开关测试；相关 17 项通过。DMIT 初始可用空间约 12 GB。
- `server/hk-transfer-worker.mjs` 已支持显式选择 `/dmit` 为唯一目标，默认香港契约不变；两地目标均禁止作为执行器本机源。进行中：DMIT 执行端验收；未开始：逐源授权和生产切换。
- `server/hk-transfer-worker.test.mjs` 已覆盖 DMIT 目标隔离、拒绝相似路径及文件发布。
- 用户确认：保留 DMIT 的独立 115 授权；其余已验收来源复用香港专用授权，不动 Vultr 生产凭据。遇到绑定 IP 或不可迁移的来源，改用 DMIT 专用授权；123 未有独立凭据，不共用生产授权。
- `scripts/wdm-dmit-openlist.service` 已部署、启用并回环 `ping` 通过：独立非 root 账号及私有持久状态；从 DMIT 原隔离实例迁移 115 授权，原 `/source` 映射改为 `/115`，停止原临时 OpenList 以免两实例刷新同一会话。
- 香港专用五个来源已转入 DMIT，香港隔离 OpenList 已关闭避免重复刷新。DMIT 本机实测 `/115`、`/cos`、`/r2`、`/feral`、`/baidu`、`/quark` 列表返回 200；尚未完成小样本复制。`/Emby-strm` 需要来源 IP 限定的独立只读密钥。
- `scripts/wdm-dmit-transfer-worker.service` 已部署并启用：回环控制面 `3071`，匿名 401，目标及私有暂存同盘且暂存在 SFTP 挂载外。
- `scripts/68-wdm-strm-dmit-readonly.conf` 已部署至 Emby 源站，通过 `sshd -t`，只允许 DMIT 来源使用独立只读密钥，原主站和香港规则未改。
- `scripts/97-wdm-dmit-control.conf` 已写入：Vultr 专用来源，禁止 SSH 会话及其他转发，只准转发 DMIT `127.0.0.1:3071`。Emby STRM 已通过 DMIT 严格主机校验 SFTP 并在隔离 OpenList 注册。
- `scripts/wdm-dmit-control.service` 已写入：Vultr 本机 `3072` 仅转发 DMIT 控制面。
- 七个实盘来源均通过 DMIT 工作端小样本完整复制并核对目标大小：115（2,974 B）、COS（155 B）、R2（4 B）、Feral（33 B）、Emby STRM（124 B）、百度（57,470 B）、夸克（248,789 B）。样本清理完成，尚未切 WDM 生产路由。
- `server/hk-transfer-client.mjs` 已支持按站点校验目标和显示 DMIT 任务文案；默认香港契约不变。
- `scripts/97-wdm-dmit-control.conf`、`scripts/wdm-dmit-control.service` 已部署；Vultr `3072` 到 DMIT `3071` 认证边界返回 401，SSH 无会话权限、其他转发明确不准。
- `server/index.mjs` 已在本地接入 DMIT 独立派单、任务状态和取消；只复制已验收来源，未启用时不回退，香港直传仍关。尚未切换生产。
- `src/types.ts` 已登记 DMIT 任务路由标识。
- `src/features/fs/api.ts` 已兼容新 DMIT 复制任务和旧单次下载快照。
- `src/components/Panel.tsx` 已接入 DMIT 的进度、状态重试和通用直传取消提示。
- `src/components/TaskBar.tsx` 已区分 DMIT 复制和原单次下载。
- `server/hk-transfer-routing.test.mjs` 已增加 DMIT 独立派单、进度、取消及 123/移动不回退测试。
- `server/hk-transfer-worker.mjs` 新增 DMIT 下载前磁盘容量检查，计划保留至少 1 GiB，空间不足在读取文件内容前拒绝。
- `server/hk-transfer-client.mjs` 已映射目标空间不足提示。
- 已上线：生产后端仅更新任务路由、客户端和防绕行入口；Vultr `3072` 只传派单、状态及取消，DMIT 本机 OpenList 读源并校验后发布。前端原子切换 `index-ai63yZWW.js`，私有回滚备份 `/opt/web-disk-manager/.dmit-direct-release.5I0mfA`。香港旧 worker、隧道和独立 OpenList 保持停用，香港文件挂载及公开分享保留。
- 交付验收：相关自动化测试 35 项通过，隔离生产构建通过，浏览器模拟看见 DMIT 直拉进度和容量。真实 WDM `/cos` 到 `/dmit` 复制 206 字节，验收了 DMIT 任务列、实际目标大小及清理；公网匿名签发任务返回 401。123 缺少独立授权、真实移动缺少按版本安全删除，均返回 409；香港目标返回停用，任何失败不回退 Vultr。未提交。

### 关闭香港公开链接签发

- 范围：关闭 `/aliyun-hk` 及其子目录的新链接生成，原链接按原有效期到期，香港挂载、DMIT 分享、123 直链不变。执行者逐文件更新；生产验收为检查点，未经确认不提交。
- `server/index.mjs` 已改为香港签发端点返回 410，不查询文件或签名。进行中：前端及最小生产发布。
- `src/features/fs/api.ts` 已移除香港签发请求，保留 DMIT 签发。
- `src/components/Panel.tsx` 已隐藏香港的链接生成入口，DMIT 专用入口不变。
- 已上线：生产香港签发返回 410，香港挂载正常、旧下载服务继续运行。前端切换至 `index-jaS4jS89.js`，隔离浏览器验证香港无生成按钮、DMIT 保留按钮；生产 DMIT 临时样本签发及公网 Range 206 通过，样本已清理。回滚备份 `/opt/web-disk-manager/.hk-share-off.SrUllD`；未提交。

### DMIT Proxies 手动续传

- 用户确认保留残片并续传。原任务 `4561914d-bdde-48f7-a5dd-01354390b748` 已用 DMIT 同盘硬链接保住 5,264,789,038 字节，私有目录 `/srv/wdm-dmit-rescue/proxies-4561914d`。已在 DMIT 找到 115 同名源，19,311,607,254 字节且提供 SHA-1。
- 临时脚本 `/tmp/wdm-dmit-proxies-resume.py` 已写入并部署到 DMIT 私有目录。115 返回 `206`，已比对断点前 64 KiB；原任务已进入 `error` 终态，私有残片是唯一剩余链接，最终断点 5,264,793,134 字节。已启动独立 `wdm-dmit-proxies-resume.service`，按短范围重试，完成后校验长度和 SHA-1，再无覆盖发布到 `/dmit`。执行者逐项更新，未经确认不提交。
- 成品验收完成：续传服务以状态 0 退出，日志确认 19,311,607,254 字节和 SHA-1 校验通过；已发布到 `/dmit` 根目录，WDM 强制刷新和普通列表均能列出完整文件。

### DMIT 续传底栏显示

- 用户要求底栏显示续传；复用私有只读状态快照，独立显示 Proxies 已传、速率、重试及校验结果。不重启 DMIT 下载，不改 115 下载机制。执行者逐文件回填；生产底栏验收是检查点，未经明确同意不提交。
- `server/dmit-transfer-status.mjs` 已加固定 Proxies 配置，避免从状态文件接收任意任务名或大小。进行中：状态采集；未开始：发布。
- `scripts/wdm-dmit-bad-day-status.py` 已扩展固定任务白名单，按原子快照采集 Proxies、兼容旧 Bad Day 调用，终态停止轮询。
- Vultr 只读采集 `wdm-dmit-proxies-status.service` 已启动；`server/index.mjs` 本地已将 Proxies 与原任务状态合并到统一任务流，尚未切换生产。
- `src/features/fs/api.ts` 已添加续传状态标识。
- `src/components/TaskBar.tsx` 已添加独立「DMIT 续传」进度，显示文件名、百分比、容量、速率及重试/终态。
- `server/dmit-transfer-status.test.mjs` 已增加 Proxies 标识、字节边界及 SHA-1 终态测试。
- 已上线：WDM 前端 `index-D66DBZ-T.js`，回滚备份 `/opt/web-disk-manager/.proxies-status-stage.MF5ziu`。相关测试 12 项通过，隔离浏览器验证续传和普通直拉同时可见；生产任务流实测显示重试后恢复增长，最新采样 11,786,598,089 字节。匿名访问 401；未重启 DMIT 下载，未提交。

### Feral 到 DMIT 原生 SFTP

- 约定：仅 `/feral` 到 `/dmit` 的复制文件流改走 DMIT 原生 SFTP，保留 OpenList 元数据、既有校验/发布/进度和其他来源；不实现通用断点续传。执行者逐文件更新，真实样本通过后为发布检查点；不提交，不打断活动复制。
- 同文件 4 MiB 对照：原生 813.9 KiB/s，OpenList 285.2 KiB/s，SHA-256 相同。
- 已写入：`server/dmit-feral-sftp.mjs`，固定 Feral 端点、使用本机凭据与已知主机记录、可取消流式读取。
- 已写入：`server/hk-transfer-worker.mjs`，只对 DMIT Feral 复制切换读流，单任务上限 6 小时，其余保持 1 小时。
- 已写入：`scripts/wdm-dmit-transfer-worker.service`，独立 systemd 凭据，仅新增 Feral 固定地址出站许可。
- 已写入：`server/hk-transfer-worker.test.mjs`，覆盖 Feral 专用路由、失败不回退、相似挂载隔离和子进程失败。定向回归 27 项通过。
- 隔离验收完成：DMIT 暂存 `/usr/local/lib/wdm-dmit-transfer/.feral-release.g8074S`，与本地三文件 SHA-256 一致。已在 DMIT 私有配置中使用既有 Feral 授权和经历史指纹核对的 SSH 主机密钥。临时 systemd 服务使用实际生产沙箱，复制真实 33 字节样本并核对 SHA-256、匿名 401、暂存清空；临时服务和样本已撤销。
- 已切换生产：用户明确同意取消旧任务、切换并重发。旧任务 `1d3fcfe3-47d8-4c67-bfaf-37c1d6c5cef9` 已确认 `canceled`（189,595,648 字节，未发布、暂存已清空）。只重启 DMIT 执行端，匿名仍返回 401；未重启 Vultr 或 OpenList。DMIT 回滚备份 `/root/wdm-dmit-feral-rollback.KhZUoQ`。
- 已从生产 WDM 重发 `/feral/电影频道合集53/西柏坡.ts` 到 `/dmit` 根目录，新任务 `5d5353dd-4cf3-42b7-a43f-b4adfb6158aa`。DMIT 实测 `curl` 套接字直连 Feral SFTP；生产任务流 9 秒从 19,468,288 增至 38,096,896 / 4,276,361,552 字节（约 1.97 MiB/s）。切换和派单验收完成，文件仍在传输，尚未验收整文件成品。未提交。
- 单连接并发对照完成：在生产复制仍运行时，从 DMIT 每次只开一条测速连接，反复读取《西柏坡.ts》偏移 64 MiB 起的同一段 24 MiB，七份样本 SHA-256 一致。OpenSSH 请求数 × 读块纯读取：64 × 32 KiB 为 5.88 / 4.76 MiB/s，128 × 32 KiB 为 6.90，64 × 64 KiB 为 6.89，128 × 64 KiB 为 6.87；后三组含建连约 4.0–4.1 MiB/s。生产 curl 前后含建连均为 1.64 MiB/s，原任务持续增长。建议用 64 × 64 KiB 做更大样本验证；未改生产配置。
- 八路连接对照完成：OpenSSH 每路 64 请求 × 64 KiB，读取《西柏坡.ts》偏移 64 MiB 起的同一段 64 MiB；按 1/8/1 路顺序，八路每隔 0.45 秒建连、就绪后同步读取八个不重叠范围。纯读取 8.84 / 20.51 / 8.88 MiB/s，含建连 6.64 / 7.42 / 6.72 MiB/s；三份样本 SHA-256 一致、未落盘，测试连接已关闭，生产复制继续运行。未改生产。短样本无法确认长时间吞吐，生产并发选择前建议用更长样本对照 1、4、8 路。
- 512 MiB 对照完成：每路固定 64 请求 × 64 KiB，仍从《西柏坡.ts》偏移 64 MiB 开始；1/4/8 路纯读取分别为 55.65/17.66/9.81 秒（9.20/28.99/52.20 MiB/s），含错峰建连为 58.03/21.34/15.29 秒（8.82/23.99/33.49 MiB/s）。三组各八段 SHA-256 一致，数据未落盘，生产任务未中断；DMIT 仅 1 vCPU，采样期间曾无 CPU 空闲，但未归因到特定进程。未改生产配置。

### Feral 到 DMIT 固定八路

- 用户确定：仅 Feral 到 DMIT 复制，8 路 OpenSSH SFTP，每路最多 64 个未完成读取，块大小 64 KiB。错峰建连，不回退、不自动续传、不打断进行中任务。执行者逐文件更新，隔离验收和生产切换分别为检查点；未经同意不提交。
- 已写入：`scripts/wdm-dmit-feral-parallel.py`，固定八路与读取上限，局部缓冲后按原顺序输出，核对每路文件大小/修改时间，取消时收合全部连接。
- 已写入：`server/dmit-feral-sftp.mjs`，用已验明的文件长度拉起本地八路读取器，复用 systemd 凭据和取消信号。
- 已更新：`server/hk-transfer-worker.test.mjs`，覆盖新读取器参数、越界元数据和子进程失败后的拒绝发布；Node 定向回归 27 项通过。
- 已写入：`scripts/test-wdm-dmit-feral-parallel.py`，测试 64 请求上限、乱序与短读拼接、八路和顺序尾段，两项通过。
- 隔离验收完成：DMIT 待发布目录 `/usr/local/lib/wdm-dmit-transfer/.feral-eight.fpEq8V`，三份文件校验和与本地一致。沿用正式沙箱、凭据和 SSH 主机校验；真实 33 字节样本已完整发布并核对内容，匿名 401。对《西柏坡.ts》观察到八个 SSH 直连，64 MiB 前缀 10.19 秒进入暂存，独立 curl 的 SHA-256 与之相同；测试任务已取消、连接及暂存全部清理，未发布测试大文件。
- 已切换生产：用户要求重启执行端。唯一活动任务《西柏坡.ts》`5d5353dd-4cf3-42b7-a43f-b4adfb6158aa` 已正常取消（2,769,235,968 / 4,276,361,552 字节，未发布，暂存已清理），没有重发。已安装八路读取器并原子替换 DMIT 读取模块，只重启 DMIT worker（PID 48122 → 49033）；两份文件 SHA-256 与隔离验收版一致。DMIT 回环和 Vultr 控制隧道匿名均返回 401，WDM 生产任务流 200，当前无活动复制。回滚备份 `/root/wdm-dmit-feral-eight-rollback.xDzp39`。未提交。
