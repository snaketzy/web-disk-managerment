# STRM 真机播放排查

- 会话：`strm-device-playback`
- 状态：[OPEN]
- progress_status: analyzed
- 样本：《长安十二时辰》，对照《包青天》S1E1。
- 证据目录：`/tmp/web-disk-managerment-strm-device-playback`
- 调试日志：`/tmp/web-disk-managerment-strm-device-playback/trae-debug-log-strm-device-playback.ndjson`
- 调试环境：`/tmp/web-disk-managerment-strm-device-playback/strm-device-playback.env`
- 不修改生产业务代码；先检查已生成文件、现有 Emby API 和服务日志。

| 编号 | 假设 | 优先级 | 验证信号 | 状态 |
| --- | --- | --- | --- | --- |
| A | 文件写入解析地址，真机访问遇到 TLS 问题 | 高 | COS 前三集与 PlaybackInfo 前两集为裸 IP；真机 logcat 04:02:30 对同一 IP 报 `SSLPeerUnverifiedException`；该条日志不含集目 ID | CONFIRMED |
| B | 123 直链无法匿名读取 | 高 | 长安首集解析返回 302，最终 CDN 地址去掉 `auth_key` 后，阿里云 Range GET 返回 `206` 和 1 字节 | REJECTED（长安首集取样） |
| C | Emby 未索引、读取不到文件或仍沿用旧内容 | 中 | 长安前两集已入库，PlaybackInfo 与 COS 一致 | REJECTED（前两集） |
| D | Android 选流兼容性问题 | 中 | 长安前两集 PlaybackInfo 返回 `RequiredHttpHeaders: []` 并支持直放；真机对该地址的已记录失败在网络连接阶段 | REJECTED（缺字段这一历史故障）；其他兼容性未验证 |

## 证据与范围

- 北京时间 2026-12-03 03:34 左右生成长安样本，线上直链版文件于 03:46:45 落盘，WDM 进程于 03:47:51 启动。线上当前未配置 `STRM_LINK_MODE=resolve`，默认直链，但不会自动改写存量。
- COS 按剧集目录各抽查 3 个 STRM，共 17 个目录的样本全部为同一裸 IP 解析地址。目录内共有 674 个 STRM，未将未抽样文件计为已确认。
- 17 个目录：人世间、使徒行者第 1 季、倚天屠龙记（2001）、叛逆者、宫心计、射雕英雄传（1983）、碧血剑（2007、2000 两版）、神雕侠侣（1995）、笑傲江湖（1984）、觉醒年代、金枝欲孽、长安十二时辰、长安的荔枝、雪山飞狐（1999）、风筝、飞虎之潜行极战。
- 对照：《包青天》前两集 CDN 直链返回 206，第三集有一次 403；单独问题，不等同于长安样本的 TLS 失败。
- 证据来源：生产 COS rclone 只读挂载、AI Emby `/Items/{id}/PlaybackInfo`（本地调试日志）、阿里云 Range GET、Android `adb logcat`、Vultr WDM 进程与部署时间。
- 建议：先备份和改写长安 S01E01，验证目标直链可读，刷新 Emby 后用真机验证首帧；再逐条验证并迁移其余旧解析链接。未改生产文件或服务，无修复后证据。

## 首集替换与索引刷新

- 已完成：仅替换《长安十二时辰》S01E01 的 COS STRM。阿里云原件备份：`/root/cos-strm-changan-s01e01.7hvf6k8e/original.strm`；同目录记录了对象路径和替换文件。
- 已完成：无 `auth_key` 的 CDN 直链通过单字节 Range GET（HTTP 206）；COS 回读和容器内挂载内容均匹配新文件。
- 已完成：逐文件统计确认这 17 个剧集目录中仍有 673 个旧地址；长安目录内为 1 个已替换、47 个未替换。
- 进行中：单集和媒体库刷新接口返回 204。后台全量扫过剧集库 75/1,201 个文件（最近一次已确认进度），扫描未暂停、活动记录无报错；另外提交的「剧集」库增量更新已排队。此时首集播放地址仍为旧 IP。
- 未完成：确认 S01E01 的 PlaybackInfo 切换为 CDN、Android 首帧验证。未替换其他集目。

## 04:15 真机复测

- `adb logcat` 04:15:24 记录了 `SSLPeerUnverifiedException`，拒绝的仍是 `139.196.121.33`。紧接着回读 S01E01 和 S01E02 的 PlaybackInfo，两者仍指向旧解析地址。
- Emby 管理日志显示剧集库重扫已从 75 推进到 546/1,201，状态 `running`，无错误，后续增量更新仍排队。
- 本机网络对 S01E01 新 CDN URL 请求 `bytes=0-4095`，返回 HTTP 206、4,096 字节，有 `ftyp` 标记；不能据此宣称 Emby 真机播放已修复。

## 索引刷新完成

- Emby 后台重扫和增量刷新均显示 `complete`（各 1,201/1,201），均无错误，无待处理任务。
- S01E01 的 PlaybackInfo 已从裸 IP 切换为 123 CDN，并标记支持直放。尚无刷新后的真机首帧记录；其他 673 个旧链接未修改。

## 批量迁移

- 已完成：用户确认 S01E01 真机可播，并授权处理剩余旧地址。
- 已完成：从 1,201 个剧集 STRM 中匹配 17 个目录、673 条旧链接，排除已替换首集。
- 已完成：阿里云批次目录 `/root/cos-strm-batch-673.sdn14KnA`，`original/` 中 673 份原件与目标清单 `targets.txt` 逐字节核对。首轮有 176 条解析 HTTP 502，低并发复查全部通过。
- 已完成：按 `ready.txt` 批量覆盖并回读 672 条，`result.json` 记录 0 冲突、0 不一致。《碧血剑》（2007）S01E10 曾返回一次 CDN 403，后来连续四次不同范围返回 206，单独补写并逐字节回读，见 `final-candidate.json`。合计已替换并验明 COS 内容 673/673。
- 已完成：从 Emby 使用的挂载每个受影响剧集目录抽查 1 个改写对象，17/17 都已看到无鉴权 CDN 直链。
- 已完成：Emby 剧集库增量刷新完成，处理 1,201/1,201 个文件。
- 已完成：抽查《长安十二时辰》第 2 集、《人世间》《风筝》《射雕英雄传》《叛逆者》各一集，5/5 的 PlaybackInfo 均返回无 `auth_key` 的 123 CDN 直链并支持直放。批量抽查验证的是服务端播放地址，不代表逐集真机试播；《长安十二时辰》第 1 集已由用户确认真机可播。
