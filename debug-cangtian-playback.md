# 《苍天有泪》播放排查
- sessionId: `cangtian-playback`
- status: OPEN
- progress_status: analyzed
- 观察点：播放接口、源站、字节范围、Android 播放器；先复用现有日志。
- 证据目录：`/private/tmp/wdm-cangtian-playback`
- NDJSON：`/private/tmp/wdm-cangtian-playback/trae-debug-log-cangtian-playback.ndjson`
- 环境文件：`/private/tmp/wdm-cangtian-playback/cangtian-playback.env`

| ID | 假设 | 验证信号 | 结论 |
|---|---|---|---|
| A | 播放接口未产生有效播放地址 | PlaybackInfo 失败或无 MediaSources | INCONCLUSIVE |
| B | 媒体上游拒绝下载 | 媒体请求或重定向返回 4xx/5xx | CONFIRMED：直链流量权益不足或不可用，实际余额未查询 |
| C | 分段读取不兼容 | Range 请求失败或返回错误的 Content-Range | REJECTED：同一地址带或不带 Range 都返回相同 403 |
| D | Android 解码失败 | 收到有效媒体数据后出现 codec/renderer 错误 | REJECTED：播放器在打开 HTTP 数据源时已失败 |

## 证据
- NDJSON 第 1 条：直接读取 123 CDN，《苍天有泪》前 4 集及《庆余年 第二季》对照样本均返回 HTTP 403。CDN 原文：「当前无法下载。请联系分享人购买套餐或直链下载流量包后再使用该功能。」
- 第 2 条：带与不带 Range 均为 403。
- 第 3 条：Android `logcat` 显示 ExoPlayer `Source error` / `InvalidResponseCodeException` / HTTP 403。
- 播放接口未单独确认，但绕过 Emby 的源站测试已复现拒绝。未修改代码、STRM 或服务配置；待上游直链权益恢复后复验媒体请求和真机播放。

## 复查
- 原 5 个样本依然返回 HTTP 403，但 123 CDN 的响应已全部变为业务码 `1023`（路径不存在），不是此前的套餐或直链流量提示；不能据此确认余额或套餐状态。
- 《苍天有泪》原 STRM 指向 `tv/苍天有泪.1998`；刷新 `/123pan/tv/苍天有泪.1998` 返回 `object not found`。文件是否移动、改名或删除仍未知。
- ADB 在线，Emby 在前台，没有捕获新的播放结果。复查未修改任何媒体文件或线上设置。
