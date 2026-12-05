# 线上 Emby 打开缓慢

- 会话：`emby-slow-load`
- 状态：[OPEN]
- progress_status: analyzed（仅定位，未修复）
- 范围：仅定位，不修改生产。
- 证据来源：分段 HTTP 探测和现有生产日志（如可只读访问）。
- 外部证据目录：`/tmp/web-disk-managerment-emby-slow-load`（预留）
- 预留日志：`/tmp/web-disk-managerment-emby-slow-load/trae-debug-log-emby-slow-load.ndjson`
- 预留环境文件：`/tmp/web-disk-managerment-emby-slow-load/emby-slow-load.env`

| 编号 | 假设 | 判定信号 |
| --- | --- | --- |
| A | 客户端 DNS、TCP 或 TLS 是主要瓶颈 | REJECTED：本地 TLS 约 0.29–0.91 秒；独立阿里云探针和绕过 Cloudflare 后同样观测到慢传输。 |
| B | Cloudflare 或 Vultr 转发链路慢 | CONFIRMED：绕过 Cloudflare 直连 Vultr 仍超时；Vultr 直接拉上游明显慢于 Emby 本机。各网络段波动占比及 Nginx 配置影响仍 INCONCLUSIVE。 |
| C | 阿里云 Emby 对本次探测的页面、资源或公共接口响应慢 | REJECTED：阿里云宿主机 `127.0.0.1:5177` 的同类请求完整返回耗时 2.7–16.0 毫秒，容器 healthy。未覆盖登录后媒体库查询。 |
| D | Web 资源拖慢首屏 | CONFIRMED：浏览器冷加载首次有内容绘制耗时 139.7 秒；最慢 CSS 耗时 137.8 秒，最慢 JS 耗时 131.8 秒。样本 CSS/JS 为 `Cache-Control: no-store`、Cloudflare `BYPASS`。 |

## 运行时证据

- 浏览器 Navigation/Resource Timing：`DOMContentLoaded` 139.6 秒，总加载 142.9 秒；`files-naming.css` 137.8 秒、`scraper-admin.js` 131.8 秒、`azure.css` 46.6 秒、`cloud-transfers.js` 27.5 秒、`hls.min.js` 23.7 秒。
- 阿里云宿主机直读：主页 16.0 毫秒，公共接口 10.3 毫秒，`cloud-transfers.js` 2.7 毫秒，`hls.min.js` 10.8 毫秒。
- Vultr 本机直接访问阿里云上游（使用 IP Host）：主页 446 毫秒、公共接口 440 毫秒、`hls.min.js` 2.41 秒。Vultr 本机经 Nginx 访问同一脚本，5 秒超时，仅收到 199,324 / 619,692 字节。
- 后台补测通过 `nginx -T` 确认生产代理上游为 `139.196.121.33:5177`。Vultr 不经 Nginx 直连同一上游，主页 TCP 建连 3.31 秒、总耗时 7.53 秒；`hls.min.js` TCP 建连 2.27 秒、8 秒时仅收到 90,972 / 619,692 字节。该结果说明 Vultr 到阿里云这段本身就会出现明显波动，不需要经过 Cloudflare 或 Vultr Nginx 才复现。
- 阿里云绕过 Cloudflare 直接访问 Vultr Nginx：主页 0.92 秒，公共接口 1.02 秒，`hls.min.js` 8 秒超时，仅收到 11,332 / 619,692 字节。
- 阿里云访问 Cloudflare 公网入口：主页 3.59 秒，公共接口 1.63 秒，`hls.min.js` 8 秒超时。该脚本、`base.css`、`cloud-transfers.js` 均观察到 `BYPASS`。
- 本地 `--resolve` 尝试直连仍带 `CF-Ray`，不作为隔离 Cloudflare 的证据；采用了阿里云宿主机上的直连结果。

## 结论

已定位到 Vultr 跨境回源和公网代理路径的传输延迟，被首屏大量不缓存的静态资源放大。Cloudflare 不是必要触发条件；当前样本不足以量化其额外影响，也不足以归因到具体运营商、丢包点或 Nginx 参数。未改代码、生产配置或缓存规则，未做修复后对照。
