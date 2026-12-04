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
