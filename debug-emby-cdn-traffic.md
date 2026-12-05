# Debug Session: emby-cdn-traffic

- **Status**: [OPEN]
- **progress_status**: workload_attributed; initiator_unresolved
- **Issue**: 对齐 12 月 5 日 23 点档 123 CDN 约 50.97 GiB 与 Emby 运行活动，定位触发者。
- **Evidence Source**: 现有 CDN 离线日志、阿里云 Emby 应用/容器日志、只读任务查询。
- **Evidence Directory**: `/private/tmp/web-disk-managerment-emby-cdn-traffic`
- **Log File**: `/private/tmp/web-disk-managerment-emby-cdn-traffic/trae-debug-log-emby-cdn-traffic.ndjson`
- **Env File**: `/private/tmp/web-disk-managerment-emby-cdn-traffic/emby-cdn-traffic.env`

| ID | 假设 | 验证方式 | 状态 |
| --- | --- | --- | --- |
| A | 媒体库更新触发批量读取 | 查任务表与秒级时间 | 已确认剧集库更新派生子任务；谁发起更新仍未确认 |
| B | 截图、片头或其他分析任务导致读取 | 查任务表、媒体缓存和 CDN 文件名 | 已确认媒体探测；片头片尾任务同时运行，无法单独核算其字节；截图不是 23 点档主因 |
| C | 用户播放或转码是主要来源 | 比对现有播放记录和文件覆盖 | 不支持为主因；不能据此排除少量播放 |
| D | 外部批处理或脚本触发高峰 | 查宿主机定时任务与相关作业证据 | 已识别的宿主计时器及 cron 不支持为媒体读取来源；未能排除外部调用触发库更新 |

只读调查；不重复触发高流量作业，不修改 Emby 设置或代码。

## 任务证据（北京时间）

实例 `AI Emby 4.8.0.80`。容器 stdout 在目标窗口无记录，`/emby/ScheduledTasks` 未认证返回 `401`，阿里云 WDM 未配置 Emby API key。使用已有的 PostgreSQL 本地管理通道，以只读事务查询 `feature_tasks`、`feature_library_policy` 等，未取出密钥。`feature_tasks.started/updated` 是 Unix 纳秒。

| 剧集库任务 | 开始 | 结束 | 数据库结果 |
| --- | --- | --- | --- |
| 更新 (`update`) | 12-05 22:34:06 | 22:40:36.889 | 完成，1349/1349 |
| 补全作品资料 (`library-metadata`) | 22:40:36.892 | 23:00:16 | 1380 项中 501 项失败；最后错误摘要为 TMDB HTTP 404 |
| 补全封面截帧 (`library-capture`) | 22:40:36.892 | 22:52:33 | 1380 项中 4 项失败；最后错误摘要为图片格式或尺寸 |
| 提取媒体信息 (`library-probe`) | 22:40:36.892 | 12-06 00:36:08 | 1380 项中 457 项失败；最后错误摘要为 ffprobe 收到上游 HTTP 5xx |
| 读取片头片尾章节 (`library-intro`) | 22:40:36.892 | 12-06 00:36:35 | 1380 项中 459 项失败；最后错误摘要为读取章节失败 |

上述错误是任务表保存的摘要，不能据此认定每个失败项原因相同，也未证明 5xx 会重试或直接造成高流量。库更新完成后约 3 ms 派生四项后台任务。当前库策略开启 `Probe`、`Intro`、`Capture`、`AutoMetadata` 和 `Watch`。当前全库扫描启用、每天 04:00；独立的功能更新计划配置 03:00，但处于禁用状态。这些是当前配置，不能倒推当晚设置。22:34 更新的任务记录没有用户、IP、客户端或设备字段。

## CDN 与落盘关联

- `media-info` 在 12-05 22:40:47 至 12-06 00:36:04 写入 892 份 `.strm` 的媒体信息 JSON，包含片长和流信息。按规范化后的文件基本名（去扩展名）匹配三份相关 CDN 样本：`GoEmby-MediaInfo/1.0` 的 881 个文件中 880 个匹配，879 个至少有一次请求落在缓存写入前 20 秒至写入后 2 秒；`Lavf/59.27.100` 的 907 个文件中分别为 887、802 个。两种 UA 不代表能逐条区分媒体探测和章节读取。
- 23 点归档共 3,874 次 GET/206、547 个文件、50.966 GiB：`GoEmby-MediaInfo/1.0` 为 1,564 次、20.568 GiB，`Lavf/59.27.100` 为 2,310 次、30.398 GiB。约 50.74 GiB 发生在资料补全和封面截帧均已结束后、北京时间 00:00 之前。典型响应约 19.22 MiB；不能把探测等同于小流量或完整下载。
- 高峰窗口无现存播放记录支持「用户播放为主」；该表留存有限。宿主 cron 只识别到 sysstat 和空的 `cron.hourly`，相关 systemd 历史显示 TMDB 域名维护与网盘价格检查，没有媒体读取记录。公网代理历史未取到，不能认定 22:34 的更新是手动触发或由 `Watch` 触发。

## 排查结论与下一步

流量来源已定位到剧集库更新后对远程 STRM 的批量读取；媒体信息探测已获逐文件证据，片头片尾读取同时执行，但无逐请求任务 ID，不能分摊流量。优先考虑只对 123 STRM 所在库关闭 `Probe` 和 `Intro`，保留扫描和 TMDB 元数据补全；如库内混有本地视频，先评估拆库或按来源跳过。禁用后会影响 Emby 自动补齐技术媒体信息及片头片尾章节，不等于删除 STRM 或禁用播放。尚未改动生产；不重跑全库作为验证。
