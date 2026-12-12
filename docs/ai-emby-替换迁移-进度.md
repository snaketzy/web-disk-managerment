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

### JVE 邀请注册补丁

仅 `https://emby.jve.asia/#register` 生效。复用 AI Emby 登录页；独立后端验码并调用现有用户管理 API，不改共享容器或旧域名。邀请码由服务器命令签发，默认一次有效。每份文件完成后更新本节；实现及验证完成后仅经用户明确同意才提交。

- [x] `scripts/jve-emby-register.js`：登录页注册模式，成功后返回原登录表单。
- [x] `scripts/jve-emby-registration.mjs`：SQLite 原子占用邀请码，调用 AI Emby 创建非管理员。
- [x] `scripts/jve-emby-registration.service`：独立服务，凭据通过 systemd 加载。
- [x] `scripts/jve-emby-nginx.conf`：仅新域名注入脚本，接口单独限流。
- [x] 部署：阿里云 `jve-emby-registration.service` 自启，监听 `127.0.0.1:5182`；脚本位于 `/opt/jve-emby-registration/`，邀请码状态保存在 `/var/lib/jve-emby-registration/`，凭据仅存服务端。未替换或重启 AI Emby 容器。
- [x] 验证：`nginx -t` 通过；浏览器直开 `#register` 可切回登录；同一码并发请求返回 `201` 和 `400`；新用户登录 `200` 且不是管理员；测试账号删除 `204`；旧域名未注入脚本。
- 签发：在阿里云服务器以 root 执行 `node /opt/jve-emby-registration/jve-emby-registration.mjs issue 24`；撤销未使用码：同一脚本加 `revoke <编号>`。注册结果无法确认时，原码保持锁定；先查账号是否已创建，再决定是否补发。
- 回滚：将 `/etc/nginx/conf.d/30-jve-emby.conf.pre-registration` 恢复为 `/etc/nginx/conf.d/30-jve-emby.conf`，运行 `nginx -t && systemctl reload nginx`，再运行 `systemctl disable --now jve-emby-registration`。已注册的 Emby 用户不受影响。

#### 16 位分组输入

固定为四组、每组四位；签发显示为 `XXXX-XXXX-XXXX-XXXX`，不区分字母大小写。上线前检查到没有仍有效的旧码，无需提供旧格式入口。执行者每完成一份文件更新本节，验证后仅经用户明确同意才提交。

- [x] `scripts/jve-emby-register.js`：16 格输入、自动前进、退格回退与整码粘贴。
- [x] `scripts/jve-emby-registration.mjs`：签发并校验 16 位大写字母与数字，带分隔符输入也可核销。
- [x] 已上线，仅重启独立注册服务。浏览器验证每组四格、第 4 格自动跳至第 5 格、退格回到第 4 格，以及小写分组码粘贴后填入 16 格。线上签发码带连字符、小写提交返回 `201`，去掉连字符重复提交返回 `400`，测试账号已清理。旧脚本备份在 `/opt/jve-emby-registration/pre-16-digit/`。
- [x] `scripts/jve-emby-register.js`：仅注册模式在桌面端加宽 50%，四组之间显示连字符，窄屏保留两行。
- [x] 仅发布前端脚本，未重启服务。线上桌面浏览器实测注册卡片 `645px`、普通登录卡片 `430px`，四组各四格同排且有三个连字符，无横向溢出。旧脚本备份为 `/opt/jve-emby-registration/jve-emby-register.js.pre-wide`。
- [x] `scripts/jve-emby-register.js`：注册表单用户名、密码同排，邀请码格从原样式限制后的 `50px` 降到约 `33.3px`。
- [x] 前端已上线，未重启服务。线上浏览器确认用户名与密码同排、16 个邀请码格实测高 `33.33px`、邀请码仍占满整行；普通登录页仍为竖排。备份为 `/opt/jve-emby-registration/jve-emby-register.js.pre-compact`。
- [x] 仅发布前端脚本，未重启服务。线上浏览器实测 16 个邀请码输入格均为 `40px`。备份为 `/opt/jve-emby-registration/jve-emby-register.js.pre-40px`。

## 原版 A/B 实例

用户已授权在阿里云并行部署；A 保留线上现状，B 仅加载《空军一号》《壮志凌云2》。不改生产数据、容器、STRM 或域名，不提交。

- [x] 核实原版镜像 ID：`sha256:e9ae9018035d9f68a64a279daa68c96e2a7c83f04d0602b36ebbe9e2e01168e3`，与私有补丁构建记录一致；服务器内存可用约 783 MiB、磁盘可用 26 GiB。
- [x] 隔离实例已启动，`/health` 返回正常；部署目录 `/opt/ai-emby-ab`，B 版监听 `127.0.0.1:5377`，数据库仅监听隔离命名空间的回环地址，不发布数据库端口；两份 STRM 样本已逐字节核对。
- [x] 建库 `A/B Movies`，扫描完成且无错误；电影 API 返回 2 条，分别是《空军一号》《壮志凌云2》。
- [x] 独立 `admin` 登录成功；本机 SSH 隧道 `127.0.0.1:15377` 的健康接口与网页均可访问。生产容器 ID、镜像 ID、启动时间与重启次数均未变化，A/B 都健康。未实测播放。
- 登录密码保存在服务器仅 root 可读的 `/opt/ai-emby-ab/app.env`，不记入仓库。暂停 B 时先停 `ai-emby-ab`，再停 `ai-emby-ab-db`；恢复时顺序相反，保留两套独立数据卷。

### B 版手机公网入口

- [x] 独立虚拟主机 `emby-ab.jve.asia`，`/etc/nginx/conf.d/31-jve-emby-ab.conf` 反代 `127.0.0.1:5377`。限制登录频率、阻止外部管理接口，不改 A 版配置。回滚仅移出该文件，检查 Nginx 配置后重载。
- [x] 非管理员 `ab-viewer` 创建完成，验证 HTTPS 登录及两部影片片单；密码保存于服务器仅 root 可读的 `/opt/ai-emby-ab/viewer.env`。
- [x] 独立公网节点指定解析后，A/B 健康检查均为 HTTP 200，TLS 校验通过；生产容器未重启。
- [x] 用户最终选用域名访问并已配置 DNS。复验两台权威 DNS 和 `223.5.5.5` 均返回 `emby-ab.jve.asia → 139.196.121.33`；独立公网节点使用最新 DNS 应答访问 B 版发现接口返回 HTTP 200，TLS 校验通过。部分系统解析器可能暂时保留此前的 NXDOMAIN 缓存。
- [x] 用户确认后通过阿里云 DirectMail 发送 B 版普通账号邮件，SMTP 已接受，未核实收件箱投递；不记录密码。
- [x] 已停用公网 IP 反代，配置备份在 `/opt/ai-emby-ab/32-jve-emby-ab-ip.conf.disabled`。复验 `5377` 仅监听回环，域名反代的 B 版发现接口正常，A/B 容器未重启。无需放行 TCP 5377，未修改安全组。

### 手机播放 A/B 结果

- [x] 用户手机在 B 版点播《空军一号》报 `Cannot read properties of undefined (reading 'length')`。模拟 Android 客户端请求确认，B 版两片的 `PlaybackInfo` 均有一个媒体源，但均缺 `RequiredHttpHeaders`。
- [x] 线上 A 版《空军一号》的只读 `PlaybackInfo` 返回一个媒体源及 `RequiredHttpHeaders: []`，与已有 Android 兼容补丁一致。保留原版 B，未更改或重启两套部署；未验证视频实际解码及播放。

- [x] 用户授权后，仅在 B 域名的 Nginx 反代为原版 `PlaybackInfo` 补 `RequiredHttpHeaders: []`。两部影片均用 Android 请求头复验，除该字段外媒体源内容一致。A、B 容器及原版镜像未变，未实测手机解码。
- 回滚：以 `/opt/ai-emby-ab/nginx-domain-before-android-headers.conf` 恢复 `/etc/nginx/conf.d/31-jve-emby-ab.conf`，验证 Nginx 配置后重载。
- [x] 手机反馈仍报错后，复验 B 的 `PlaybackInfo` 字段已返回，《空军一号》视频直链 Range 返回 HTTP 206。随后仅在 B 反代补影片详情媒体源字段和片头列表字段；两部影片复验通过，未登录请求片头接口仍返回 401，A/B 均未重启。
- [ ] 等待手机实际播放复测。若仍失败，需按一次点播收集脱敏请求路由与状态，区分客户端解析或解码阶段。此次反代配置的回滚备份为 `/opt/ai-emby-ab/nginx-domain-before-android-detail-intros.conf`。

### 官方 Emby C 版

- [x] 用户授权独立部署官方参考版；只读加载 B 版的同两份 STRM，不改 A/B、旧容器及媒体文件。`emby-ref.jve.asia` 权威 DNS 已指向 `139.196.121.33`。
- [x] Docker Hub 官方镜像 `emby/embyserver` 从 Vultr 中转，amd64 文件层指纹一致；上游摘要 `sha256:b5c1a00316672f54d91fbc96b8e5376d6a06590ddf728fcb7dd59976bbf8bab5`，阿里云运行镜像 ID `sha256:41b8ab71dccb8eb5b4f0c670bf049566d929df94e3c7f66d0bff949b803c5e82`。
- [x] 官方版本 `4.10.3.0`，容器 `emby-ref`，配置目录 `/opt/emby-ref`、回环端口 `127.0.0.1:5477`。向导完成；普通账号 `ref-viewer` 登录成功。仅挂载并扫入两份 STRM，两片 `PlaybackInfo` 均返回单一可直放来源。
- [x] 已发布 `/etc/nginx/conf.d/33-jve-emby-ref.conf`，外部节点验证 `https://emby-ref.jve.asia` 网页及发现接口 HTTP 200、证书校验正常；普通账号 HTTPS 登录成功，初始化接口公网返回 404。A/B 和旧容器的 ID、启动时间、状态均不变；尚未实测手机播放。
- [x] 用户确认后通过阿里云 DirectMail 发送 C 版普通账号邮件，SMTP 已接受；未核实收件箱投递，清单不记录密码。
- [x] 用户要求 C 版播放权限对齐停用的 `emby`。已关闭 `ref-admin`、`ref-viewer` 的视频转码、音频转码和重新封装；API 回读确认其他用户权限不变，C 版及其他容器未重启。手机直放待复测。
