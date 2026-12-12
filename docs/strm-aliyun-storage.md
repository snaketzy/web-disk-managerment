# STRM 阿里云本地存储

状态：已生产启用。本文件记录当前架构与运维方法；迁移过程见 [PROGRESS.md](../PROGRESS.md#strm-从-cos-迁往阿里云)。既有 COS 方案文档保留为历史资料，不作为新 STRM 的写入指引。

## 1. 现网拓扑

| 层级 | 当前路径或入口 | 用途 |
|---|---|---|
| 阿里云宿主机 | `/home/admin/strm` | STRM 唯一生产写入目录 |
| Emby 宿主挂载点 | `/srv/emby-cos` | 通过 `srv-emby\x2dcos.mount` 绑定到本地 STRM 目录 |
| `ai-emby` 容器 | `/media/emby-cos` | 保持既有媒体库路径；名称中的 `cos` 不代表数据来源 |
| Vultr 主 OpenList | `/Emby-strm`，存储 ID `15` | SFTP 访问阿里云同一个 STRM 目录 |
| WDM | 「123盘strm管理系统」「Emby 分类管理」 | 生成、浏览、复制和取消分类均通过 `/Emby-strm` |
| 独立 CDN 库 | `/srv/emby-cdn` → `/media/emby-cdn` | 仍由原 `rclone-emby-cdn.service` 提供，不在迁移范围内 |

迁移只改变 `.strm` 文本的存放位置。文件内仍是基于 123 文件 ID 的签名 HTTPS 域名入口；播放仍由 WDM 解析并跳转到 123 CDN，不把视频搬到阿里云本地盘，也不改变现有播放流量路径。继续保持原扫描策略，避免媒体探测产生额外 CDN 流量。电影按一部作品一个目录归档。

## 2. 配置与维护

- 阿里云：`srv-emby\x2dcos.mount` 已启用；Docker drop-in 文件 `/etc/systemd/system/docker.service.d/strm-mount.conf` 声明 `RequiresMountsFor=/srv/emby-cos`。原 `rclone-emby.service` 已停止并禁用，单元及 COS 原件仍保留。不要把旧 rclone 与新绑定同时挂到相同路径。
- SFTP：账号 `wdm-strm` 仅允许 Vultr 来源使用专用公钥，通过 `/var/lib/wdm-strm-sftp` chroot 访问 STRM；jail 内的 `/home/admin/strm` 是同一数据目录的独立持久绑定。现有 STRM 及目录的协作组为 `wdm-strm`；目录保留 setgid。SSH 配置由 `/etc/ssh/sshd_config.d/70-wdm-strm.conf` 管理。
- 主 OpenList 位于 Vultr；阿里云备用 OpenList 不是此挂载的配置入口。专用挂载须为启用且状态为 `work` 的 SFTP，目标主机与 `EMBY_SSH_HOST` 一致，根目录为 `/home/admin/strm`，下方不应叠加子挂载。连接凭据只在服务端管理；WDM 挂载列表刻意隐藏该挂载的 `addition`。管理入口原有登录策略未改，凭据隐藏不等于写接口鉴权。
- 代码入口：[挂载边界](../server/strm-storage.mjs)、[生成及目标查询](../server/index.mjs)、[分类逻辑](../server/emby-categories.mjs)。生成拒绝旧 COS 目标；通用 SFTP 视频 MD5 扫描跳过 `/Emby-strm`。分类复制不覆盖同名文件；取消分类要求同名同内容，确认后重新核对快照，只删除目标副本。
- 本地盘现在是权威数据源。后续生成或改分类不会回写旧 COS。应备份 `/home/admin/strm`（包括目录结构），不要把迁移前 COS 副本当作最新备份。

## 3. 验收与巡检

迁移时对 **1,409 个 STRM** 执行 `rclone check --download`，零差异；补齐六个空分类后共九个顶层分类。57 个 `.openlist` 对象是占位文件，未作为媒体数据复制。

生产验收：容器内和宿主目录设备号与 inode 一致；公网 Emby 返回 200；电影与剧集各一条原播放入口均跳转一次后返回 Range 206。真实 WDM 测试通过生成、复制、内容匹配、定向删除、保留源文件，临时数据已清理。未主动触发扫库；仅在挂载切换时重启 `ai-emby`，未重启数据库。systemd 配置已校验，未做整机重启演练。

日常排查先核对实际挂载，文件数量以当前生产为准：

```bash
# 阿里云
findmnt --mountpoint /srv/emby-cos
findmnt --mountpoint /srv/emby-cdn
stat -c '%d:%i' /home/admin/strm
docker exec ai-emby stat -c '%d:%i' /media/emby-cos
systemctl is-enabled 'srv-emby\x2dcos.mount'
docker inspect -f '{{.State.Health.Status}}' ai-emby
```

WDM 排查可先读 `GET /api/strm/targets`、`GET /api/emby-categories/folders`。若 Emby 能读、WDM 报挂载不可用，优先查 Vultr 主 OpenList 的存储状态、SFTP 来源限制和 jail 绑定，勿把生成目标临时改回 COS。

## 4. 回滚顺序

1. 暂停 WDM 生成和分类写入，备份本地目录并核对迁移后的新增、变更、删除项。COS 副本不会包含这些变化，未做数据对账前不能视作无损回滚。
2. 仅回滚 WDM 时保留 Emby 本地挂载。回退到不隐藏新连接配置的旧 WDM 前，必须先从主 OpenList 移除 `/Emby-strm` 的凭据条目，或保持新版后端的隐藏逻辑；仅禁用挂载并不能保证管理列表不返回连接配置。原发布备份：`/opt/web-disk-manager.strm-storage-backup.VnFxNP`；回退前先比对线上基线，勿覆盖后续无关发布。
3. 如确需让 Emby 回读 COS，在维护窗口停止 `ai-emby`。先解除 `strm-mount.conf` 中 Docker 对本地挂载的依赖并 `systemctl daemon-reload`，再停止并禁用本地绑定单元，避免停止挂载时牵连 Docker。确认旧挂载点已释放后，启用并启动 `rclone-emby.service`，核实 `/srv/emby-cos` 的文件系统恢复为 `fuse.rclone`，再启动 `ai-emby`。
4. 复验媒体库路径、健康检查、电影及剧集播放，并处理与当前写入端不一致的状态。保留本地数据，不用回滚流程删除任何 STRM；CDN 挂载不动。
