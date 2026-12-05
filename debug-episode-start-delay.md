# Debug Session: episode-start-delay

- **Status**: [OPEN]
- **progress_status**: analyzed
- **Issue**: 真机打开《苍天有泪》第一集起播较慢。
- **Evidence Source**: 线上既有访问日志、只读缓存时间戳、分段 HTTP 计时。
- **Evidence Directory**: `/tmp/wdm-debug-episode-start-delay`
- **Log File**: `/tmp/wdm-debug-episode-start-delay/trae-debug-log-episode-start-delay.ndjson`
- **Environment File**: `/tmp/wdm-debug-episode-start-delay/episode-start-delay.env`

| ID | 假设 | 可验证证据 |
|---|---|---|
| A | ai-emby 鉴权或发出跳转慢 | 首个播放请求的耗时、状态及回源时间 |
| B | WDM 临时续签慢 | 同一时刻的 WDM 响应时间及缓存签发时间 |
| C | 123 CDN 响应慢或重试 | CDN Range 响应时间和状态 |
| D | 真机探测或解码缓冲慢 | 真机播放请求到首帧的时间及设备网络日志 |

## Evidence

- 2026-12-05 04:05:40.538 CST：Android Media3 首个第一集播放重定向，ai-emby 处理 7.373 ms。后续三个重定向的处理时间为 8.743–8.852 ms。来源：ai-emby `/admin/logs` 的 `redirect` 事件。
- 04:05:42：Vultr WDM 访问日志记录首个 `302`；SQLite `signed_links.signed_at` 同一秒，片长已缓存为 3022.293 秒。WDM 后续又在 `:45`、`:46`、`:46` 返回 `302`。日志没有 `request_time`，不能把 ai-emby 到首个 WDM 302 的约 1.5–2.5 秒全部归于续签。
- 04:05:51.900：ai-emby 播放会话结束，记录位置约 25 分 52 秒；不是首帧时间，也不能单独证明四次请求都因续播而发出。紧随其后的鉴权告警不属于上述四个成功的播放重定向。
- 当前复测：WDM 公网 302 为 0.70–0.94 s，Vultr 回环 302 为 1.85–3.83 ms；Mac CDN 64 KiB Range 0.08–0.18 s 首包，阿里云 0.11–0.60 s，均为 206。服务器复测不是原 Android 网络实测。
- 内置采集器起始端口已被另一会话占用；本次原始请求使用既有访问日志与应用活动日志取证，没有部署额外插桩。

## Final Evidence Gate

- **Evidence Sources**: ai-emby `/admin/logs`、Vultr WDM Nginx access log、SQLite 只读签发时间、Mac/阿里云/Vultr 分段计时。
- **progress_status**: analyzed
- **A REJECTED**: ai-emby 这四个请求的内部处理均小于 9 ms。
- **B CONFIRMED**: 首次请求走了冷签名，其等待路径会向 123 取直链；当时独立耗时未被记录。
- **C INCONCLUSIVE**: 当前其他节点未复现慢首包，真机到 CDN 的原始耗时不可见。
- **D INCONCLUSIVE**: 真机连续请求已确认，缺少首帧和客户端网络记录；不确定是续播探测、重试还是缓冲。

## Warm-cache resume

- 2026-12-05 04:10:38.218 CST：同一集 Android Media3 首个重定向。WDM 在 `:38`、`:39`、`:39` 各返回一次 302，SQLite 签发时间仍为 04:05:42，本轮没有续签。
- ai-emby 三次成功重定向用时 7.035–8.128 ms。04:10:39.670，同一 Media3 客户端对同一路径有一次 401（报告令牌缺失、无效或过期），约 37 ms 后又有成功请求。日志没有保留实际令牌，不能区分具体鉴权原因。
- 04:10:47.599 会话最后报告位置 1558.762 s（约 25:59）；此前会话最后位置为 1551.906 s。确认发生了续播，不能用会话起止时间替代真机首帧时间。
- 冷态首批成功 WDM 跳转时间覆盖 04:05:42–46；热态覆盖 04:10:38–39。第二次没有复现冷续签，但仍有多次跳转，原真机的 CDN、Range 请求耗时和首帧时间仍无证据。

## Why the old link was not reused

- 只读重放 SQLite WAL：提交帧 82 确认第一集旧链已从 JSON 导入（签发 12-04 22:48:02、到期 12-05 04:48:02 CST）；下一次第一集链接变更是提交帧 87，用 04:05:42 新签名替换旧行，两次提交之间没有已提交的全量清空或第一集删除。
- 04:05:42 旧链仍剩 42 分 20 秒。WDM 按 `ceil(3022.293) + 1800 = 4823` 秒（80 分 23 秒）判断能否复用，阈值按整集时长而非续播剩余时长。确认触发原因是剩余有效期不足，不是已过期或迁移漏导入。
