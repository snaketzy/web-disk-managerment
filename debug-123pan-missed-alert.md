# 123 云盘漏报排查

- 状态：[OPEN]
- progress_status: analyzed
- 复现：阿里云以匿名浏览器访问会员页，对比可见页面、采集结果及服务日志。
- 外部证据目录：`/tmp/web-disk-managerment-123pan-missed-alert`
- HTTP 日志和环境文件预留路径：上述目录下 `trae-debug-log-123pan-missed-alert.ndjson` 和 `123pan-missed-alert.env`。

| 假设 | 验证信号 | 状态 |
| --- | --- | --- |
| 当前匿名页面不显示目标套餐 | HTTP 200，正文和 62 张采集卡片均无 6PB，100TB 项均为流量 | CONFIRMED |
| 当前匿名页面有套餐但未进快照 | 页面正文同样没有 6PB | REJECTED |
| 历史上针对该套餐发了邮件但未送达 | 状态快照无目标，历史日志仅记商品计数，不保留历史商品详情或投递回执 | INCONCLUSIVE |

证据来源：阿里云同环境 Chromium 匿名页面探测、`/var/lib/123pan-monitor/status.json` 与 `journalctl -u 123pan-monitor.service`。北京时间 12 月 4 日 03:00，服务成功检查 62 张卡片，无变化。当前无法复现用户看到的页面，需用其购买入口对照；未改动线上配置、快照或发信状态。
