# ai-emby 就地替换 Emby（阿里云 139.196.121.33）— 进度清单

> 维护者：AI 助手。每完成/开始一步即更新本文件。
> 目标：在阿里云原机把 `linuxserver/emby` 替换为 **ai-emby**，宿主端口仍为 `5177`，
> 使客户端 / WDM / Vultr 回源**零改动**；手机改为**直连 123 直链**（媒体不过服务器流量）。

## 约定（已定，勿随意改）

- 部署目录：`/opt/ai-emby/`
- 端口映射：宿主 `5177` → 容器 `8097`
- 镜像：`ghcr.io/lll198/ai-emby:latest`（GHCR 预构建，用 pull，**不本地 build**）
- DB：`postgres:17`，库名/用户均为 `emby`
- 媒体根：`/srv/emby-cos`、`/srv/emby-cdn`（rclone 只读）
- 回滚物：`emby-backup` 镜像 + 保留原 `emby` 容器（改名保留，不删）
- 红线：**不 git commit / push**；不碰 Vultr 生产

## 步骤状态

| # | 步骤 | 状态 | 备注 |
|---|---|---|---|
| 0 | 建立进度清单 | 完成 | 本文件 |
| 1 | 前置核实：镜像可拉、`docker compose` 可用、磁盘、swap | 完成 | 见下方「前置核实结果」 |
| 2 | 备份：`docker commit` + 记录原 run 参数 | 完成 | `emby-backup:20261202`；参数存 `/opt/ai-emby/emby-original-run-params.txt` |
| 3 | 加 2G swapfile（原无 swap） | 完成 | `/swapfile` 2G，PRIO -2 |
| 4 | 写 `/opt/ai-emby/`（`.env` + `run.sh`） | 完成 | 纯 docker run；`.env` 600、`run.sh` 744；已建 `app-backups`/`secrets`/`update-control` |
| 5 | 获取镜像（ai-emby + postgres:17） | 完成 | 阿里云直连 ghcr.io 失败 → 经 Vultr pull + `docker save`/`load` 导入 |
| 6 | 停 emby → 起 ai-emby（`5177:8097`） | 完成 | `emby` 已 `stop` 且 `restart=no`（保留容器，未删）；`ai-emby` healthy，`5177→8097`；postgres 就绪 |
| 7 | 首次设置 + 建媒体库（指向两个 COS 目录） + 扫库 | 进行中 | |
| 8 | 验证：手机直连 302 / `emby.laybackzzz.com` 回源 / WDM 面板 | 未开始 | |

## 前置核实结果（只读，2026-12-02）

- emby 容器：`linuxserver/emby:latest`，`Up 10 days`，`restart=always`，`net=default`，`8096/tcp → 5177`。
- 挂载：`/var/lib/docker/volumes/emby-config/_data → /config`；`/srv/emby-cos → /media/cos-emby (ro)`；`/srv/emby-cdn → /media/emby-cdn (ro)`。
- `docker compose` **不可用** → **决策：改用纯 `docker run`**（用户确认）。
- `/opt` 下仅 `openlist`、`web-disk-manager`；`/opt/ai-emby` 不存在（全新部署）。
- 内存 total 1676MB / available 401MB；**无 swap**。
- rclone：`cos:.../Emby-cdn → /srv/emby-cdn (ro)`、`cos:.../Emby → /srv/emby-cos (ro)`，均在线。
- WDM（阿里云）`/opt/web-disk-manager/.env`：有 `STRM_PUBLIC_BASE=https://139.196.121.33`、`STRM_SIGN_SECRET`；**无** `EMBY_URL`/`EMBY_API_KEY`（Emby 面板不在此机）。
- `BOOTSTRAP_API_KEY` 复用 `EMBY_API_KEY=992175ec215e48b58bb7e882d35317e4`（来自本仓库 `.env`，供 Vultr 面板调用）。

## 键值约定

- `POSTGRES_PASSWORD` / `ADMIN_PASSWORD`：生成后写入 `/opt/ai-emby/.env`（不入库）
- `BOOTSTRAP_API_KEY`：复用现有 `EMBY_API_KEY`（见仓库 `.env`），减少 WDM 面板改动
- `PUBLIC_URL`：暂空（不用 ai-emby 生成 strm 与分享链接）
- `MEDIA_PATH=/srv` → 容器 `/media`；`MEDIA_ROOTS=/media/emby-cos,/media/emby-cdn`

## 变更日志

- 建立本清单。
- 2026-12-02：完成步骤 2–5。回滚点 `emby-backup:20261202` 就绪；2G swap 已加；`/opt/ai-emby/{.env,run.sh}` 写好（纯 docker run，未启动服务）；镜像经 Vultr 中转 `docker save`/`load` 导入阿里云（全链路 md5 一致）。**原 `emby` 容器保持运行（`5177→8096`），未改动。**
- 待执行步骤 6：停 `emby` → 起 `ai-emby`（宿主 `5177→8097`），**有分钟级停机窗口，需用户再次确认后执行**。

## 扫描器季集识别

用户确认：文件名有明确集号但无季目录时默认第 1 季。显式季集号优先，`S00` 保留为特别篇；仅做本地改动与验证，不部署、不重扫生产、不提交。

- [x] `companion/scanner.go`：公共解析规则与旧扫描入口。
- [x] `companion/scanner_concurrency.go`：并发扫描入口。
- [x] `companion/scanner_inventory.go`：季目录预处理。
- [x] `companion/scanner_episode_test.go`：季集识别回归测试。
- [x] 检查改动范围和格式；9 个解析用例运行通过，完整模块及测试通过 Linux 交叉编译。
- [ ] 在 Linux 环境实跑完整测试；本机 macOS 缺少模块所用的 Linux 系统调用。
- [ ] 如获生产授权，发布并触发非增量重扫；增量扫描会跳过未修改的 STRM。

### 按剧集库启用

仅在 `private/scanner-episode-rules` 的独立工作树实现。开关默认关闭，现有库需手动开启并全量扫描；原分支与线上不动。

- [x] `companion/library_visibility.go`：管理员读写接口。
- [x] `companion/main.go`：单独注册 `/admin/library-scan-rules`，避免全局设置网关拦截。
- [x] `companion/scanner.go`：旧扫描任务读取库设置。
- [x] `companion/scanner_inventory.go`：预处理使用同一库设置。
- [x] `companion/scanner_concurrency.go`：并发扫描任务读取库设置。
- [x] `frontend/web/js/admin.js`：前端后台入口。
- [x] `companion/web/js/admin.js`：内嵌后台入口。
- [x] `companion/scanner_episode_test.go`：补充关闭、开启和跨库隔离用例。
- [x] 本地验证：季集解析用例实跑通过，两套菜单及开关读写通过模拟，完整后端及测试通过 Linux 交叉编译。
- [x] 在 Linux/PostgreSQL 环境运行接口与数据库测试。
- [ ] 在已登录的浏览器中打开剧集库菜单验收；当前浏览器没有管理员会话，线上管理员接口已单独核验。

### 扫描规则生产发布

用户已授权部署，不包含 Git 推送、自动开启或重扫。保留线上已有核心补丁、网关和用户数据。

- [x] `ai-emby-core`、`ai-emby-worker`、`frontend/web/js/admin.js` 的线上基线均已按 SHA-256 精确匹配。
- [x] 以各自线上基线叠加私有扫描规则，构建核心、扫描进程、后台脚本和测试二进制。
- [x] 在隔离 PostgreSQL 中运行 Linux 回归测试：解析、条目身份保留、按库开关互不影响均通过。
- [x] 备份生产文件、替换、重启并验收。回滚目录：`/opt/ai-emby/scanner-rules-release.BLCdBvjk`，保留 `core.before`、`worker.before`、`admin.before.js`。
- [x] 生产容器 `healthy`，公网健康检查通过，公网后台脚本哈希与发布件一致；管理员读取返回默认关闭，未登录请求返回 `401`，两个库均空闲且无开关写入。
- 这是现有容器内发布，普通重启保留；使用官方镜像重建容器会覆盖补丁，重建前需把私有补丁纳入镜像或重新发布。

### 私有补丁镜像

只构建并验证阿里云本地镜像，不推送、不替换当前生产容器。仅允许把三个程序文件和四个后台脚本复制进镜像，不使用 `docker commit`。

- [x] 私有工作树 `Dockerfile.scanner-patched`：记录固定基础镜像与文件清单。
- [x] 阿里云：构建私有镜像，七个补丁文件校验通过；镜像环境、入口和健康检查与基础镜像一致。
- [x] 隔离启动验收：健康检查、管理员登录、开关默认值、保存及跨库隔离通过；后台脚本哈希一致，生产容器 ID、镜像和启动时间均未改变。
- [x] 镜像：`ai-emby-private:scanner-rules-bd2c44d`，ID `sha256:dd126c6cf94003704468102e33ac5e2457a99b3653599666d5cbad374b5ca59a`；构建目录 `/opt/ai-emby/scanner-rules-release.BLCdBvjk/image-context`。未上传镜像仓库。
- [ ] 用户授权切换后，用私有镜像重建生产容器，沿用原配置和数据卷；不要切回官方 `latest` 作为默认部署来源。

### `emby.jve.asia` 并行入口

用户要求以新域名试跑当前完整服务。沿用阿里云现有容器、数据库、媒体挂载和私有补丁；保留 `emby.laybackzzz.com`，不改 STRM，不提交。

- [x] 预检：新域名 A 记录已指向阿里云，现有 `*.jve.asia` 证书覆盖，Emby 回环端口 `5177` 正常。
- [x] 新增 `/etc/nginx/conf.d/30-jve-emby.conf`，复用现有 HTTPS 监听和证书，`nginx -t` 通过并重载。回滚仅移除新增站点配置并重载。
- [x] 新旧入口同网络对照：首页总耗时 61 ms / 6.43 s；公共 API 147 ms / 2.32 s；播放器脚本 135 ms / 4.35 s。新入口 HTTPS 校验通过，未登录管理接口返回 `401`。
- [x] 浏览器验证新入口登录页完整显示：首次有内容绘制 348 ms，页面加载完成 812 ms。
- [ ] 待用户用现有账号验证登录及实际播放；未切默认入口、未关闭或重定向旧域名。
