# web-disk-managerment — 项目上下文（跨电脑共享）

> 本文件由本机 Trae 的 18 条历史会话记忆与项目记忆（`project_memory.md`、`topics.md`）汇总而成，
> 目的是在多台电脑上保持一致的 AI 上下文。Trae 会自动加载仓库根目录的 `AGENTS.md`；
> 若使用其它 AI 工具，也可直接读取本文件。内容与 `.trae/rules/project_rules.md` 保持一致，维护其一即可。

## 项目概述

- Total Commander 风格的双栏 Web 文件管理器，通过 **OpenList** 统一管理腾讯云 COS / Cloudflare R2 / 阿里云 OSS 以及百度网盘、夸克、115 等国内网盘。
- 前端：React + Redux Toolkit（RTK）+ Vite；后端：Express 代理（`server/index.mjs`），仅做 OpenList API 代理（避免 CORS、隐藏令牌）。
- 核心交互：左右双栏独立浏览，跨栏 **复制 / 移动 / 重命名 / 删除 / 新建目录 / 新建文件 / 上传（含拖拽）**。

## 硬性约束（Hard Constraints）

- 必须在 `.env` 中配置 `OPENLIST_TOKEN` 才能访问挂载管理 API。
- 后端 Express 代理是前端与 OpenList 通信的唯一入口。
- 远程部署环境：Vultr VPS (45.32.56.92)，使用宝塔面板管理；另有一台阿里云 VPS (139.196.121.33) 用于 OpenList 8080 入口与上传测速。
- 域名配置：`wdm.laybackzzz.com` → 本系统 (3001)；`openlist.laybackzzz.com` → OpenList (5244)。
- SSL 约束：源站仅开放 80 端口，Cloudflare 必须设置为 "Flexible" 模式。
- **域名备案与 Emby 播放入口（截至 2026-12-05）**：`laybackzzz.com` 暂无 ICP 备案计划，不将备案作为当前播放方案的前置条件；本项目使用的 Emby 客户端不支持以 IP 字面量作为播放地址，`.strm` 和客户端可见的播放跳转必须使用域名。服务器之间使用 IP 回源不等于向客户端提供 IP 播放地址。
- **123 云盘上传约束**：禁止使用海外节点进行 123 云盘的大文件中转上传。
- **123 CDN 出口约束**：Vultr 禁止直连 123 CDN；由 Vultr 发起的 CDN 访问（含下载、播放源校验、`HEAD`、`Range`、测速和诊断）一律经已核验的 DMIT 中转，由 DMIT 发起实际 CDN 连接，只中转、不落盘。DMIT 不可用即停止，禁止回退直连。Vultr 可经现有受信接入调用 123 官方 API 解析直链，但不得直接连接返回的 CDN 地址；此规则不改变 123 云盘上传约束。
- **123 云盘 API 限制**：开放平台 API 对新文件上传有 10GB 上限；若 MD5 命中实现秒传，则不受此限制。
- **秒传功能约束**：前端 `Panel.tsx` 仅在对侧驱动为 `123 Open` 时启用秒传按钮；对侧为 115 Cloud 等其它驱动时禁用并提示原因。
- **腾讯云 COS 挂载约束**：Endpoint 必须使用 API 域名而非 Website 域名；`force_path_style` 必须设为 `false`。

## 技术规范（Guidelines）

- 架构：React + RTK + Express，Vite 构建。
- OpenList (v4.2.10) 通过 systemd 托管；Web 管理器通过 pm2 托管。
- Nginx 配置需包含 WebSocket 升级支持、`client_max_body_size 2048m` 及 3600s 长超时。
- 115 扫码登录：使用串行长轮询，必须绕过前端缓存以获取最新二维码。
- 123 云盘上传：遵循官方开放平台链路；分片大小逻辑 `<128MB` 用 16MB/片，`≥128MB` 用 32MB/片。
- 错误处理规范：前端应优先透出后端返回的具体错误原因，避免使用模糊的兜底文案。

## 经验教训（Lessons Learned）

- 因 Mac 性能不足，已彻底卸载本地 Docker 环境，转向 VPS 部署架构。
- **123 云盘秒传逻辑**：秒传通过直接操作 123 平台绕过了 OpenList 写入流，因此必须在成功后主动调用 OpenList 的 `/api/fs/list` 并带 `refresh: true` 刷新目录缓存，否则前端会显示目录为空。
- 秒传失败原因：目标目录已存在同名文件 (502)；123 云盘侧无该 MD5 副本且文件超过 10GB 限制 (409/502)。
- **123 云盘性能结论**：阿里云国内节点远优于本机家宽及海外 VPS；增加并发对提升速度作用有限。
- **COS 目录为空问题**：通常由错误的 Endpoint 或 `force_path_style` 设置引起；前端 `MountManager.tsx` 默认设置可能存在误导。

## 关键历史决策（来自 18 条会话）

- **架构选型**（11-19）：以 OpenList 为中枢，Express 代理 + React 双栏 UI。
- **Docker 阶段**：曾引入 `Dockerfile` / `docker-compose.yml` / `.dockerignore`；后因 Docker 环境损坏（`bbolt/meta.db` 只读、断言失败）及 Mac 性能问题，放弃本地 Docker，改 VPS 部署。
- **部署落地**：宝塔面板 + Nginx 反向代理；`wdm.laybackzzz.com`(3001)、`openlist.laybackzzz.com`(5244)；解决 Cloudflare DNS 与 Flexible SSL。
- **115 网盘**：实现扫码登录（后端代理二维码获取 + 长轮询）；修复 RTK Query 缓存导致二维码过期、长轮询请求堆积的并发缺陷。
- **百度网盘**：授权参数缺失源于 Cookie 跨域丢失 → 改为前端直接打开 `api.oplist.org`，成功获取 `refresh_token` 并完成挂载。
- **夸克网盘**：`QuarkOpen` 驱动需 `AppID`+`SignKey` 本地签名，而官方授权页仅提供令牌导致校验失败 → 弃用，改用基于 Cookie 的 `Quark` 驱动。
- **新建挂载下拉显示 `[object Object]`**：OpenList 驱动列表 API 返回结构与前端解析不匹配，已修复。
- **OpenList 8080 直连**：阿里云服务器新增 `/etc/nginx/conf.d/01-openlist-8080.conf`，8080 → 5244（含 WebSocket 升级 + 3600s 超时）。
- **123 云盘测速**：新增脚本 `scripts/123pan-upload-speed.mjs`（官方开放平台 API 分片上传：获取 Token → 创建文件 → PUT 分片 → 合并）；结果：阿里云 23–25 MB/s、本机 2–4 MB/s、Vultr 东京起步 4–5 后衰减至 <1 MB/s。
- **多 Agent 协同**：GPT 作主 Agent 负责指挥与审核，DeepSeek 作子 Agent 负责执行；高度耦合任务用单窗口多 Task 共享上下文，相互独立任务用多窗口隔离，由主窗口最终整合审计。
- **COS 目录为空修复**（11-22）：Endpoint 修正为 API 域名 `cos.ap-hongkong.myqcloud.com`，`force_path_style` 改为 `false`，修复后目录正常列出 13 项。
- **123 云盘秒传 UI/缓存优化**（11-22）：`Panel.tsx` 增加驱动类型校验；`server/index.mjs` 秒传成功后主动刷新 OpenList 目录缓存（需重启后端 Node 进程生效）。

## 远端环境速查

| 项目 | 值 |
|---|---|
| Web 管理器 | `wdm.laybackzzz.com`（端口 3001，pm2 托管） |
| OpenList 主站 | `openlist.laybackzzz.com`（端口 5244，systemd 托管） |
| OpenList 直连入口 | 阿里云 `139.196.121.33:8080` → 5244 |
| Emby 主站 | `emby.laybackzzz.com`（Vultr nginx :80 → 阿里云 `139.196.121.33:5177`；回源 Host 固定为 IP 以绕过阿里云 ICP 拦截） |
| Emby 控制面板 | 生产 Web 管理器内「Emby」Tab（Vultr `45.32.56.92`，跨机访问阿里云 Emby + SSH） |
| 主要 VPS | Vultr `45.32.56.92`（宝塔）；阿里云 `139.196.121.33` |
| 环境变量 | `OPENLIST_URL`、`OPENLIST_TOKEN`、`PORT=3001` |

## 项目资产（docs/）

- **进度与提交检查点**：播放入口改造使用 `docs/123直链鉴权缓存-进度.md`，由执行者逐文件更新未开始、进行中、已完成状态及已定约定（文件名、编号、节号）；实现及验证完成后作为提交检查点，仅在用户明确同意时提交。若使用多 Agent，任务单元之间不共享上下文，每个单元须有书面任务说明及交接物。

- [docs/emby-strm-123-direct-link.md](docs/emby-strm-123-direct-link.md)：Emby + strm + 123 云盘直链 + COS 集成方案（讨论结论归档）。涵盖 strm 本质、链路可行性、直链安全防护与流量代价、接口间接层模式、IP 白名单纠正、与 `server/index.mjs` 现有能力的衔接及待办。
- [docs/emby-knowledge-base.md](docs/emby-knowledge-base.md)：跨仓库 Emby 知识库（§0 来源索引～§15 参考来源）。汇总 web-disk-managerment / batch-upload-HLS-to-R2 / pt-download / vidday 各项目中与 Emby 相关的文档与配置（用户指定排除 `ai-emby`）。涵盖 strm 基础规则、Emby 两种播放模式、123 直链硬约束与 URL 鉴权签名、IP 白名单纠正、核心权衡、泄露途径、签名更新与重扫、COS 桶权限取舍、接口间接层、本项目代码衔接、跨项目素材、阿里云 Emby 部署实况（含封面本地化落盘路径与图片上传接口）及待办。
- [docs/strm-123直链-COS-方案评估.md](docs/strm-123直链-COS-方案评估.md)：Emby STRM × 123 直链 × COS 方案评估。涵盖 STRM 与直链基本规则、目标方案、技术链路可行性、硬性前提、直链过期风险、安全分析（STRM/直链泄露途径）、建议落地形态与待确认项。
- [docs/文件定位-索引方案.md](docs/文件定位-索引方案.md)：123 云盘「文件定位」索引方案（供其它任务读取）。涵盖目标与边界、SQLite 数据模型与索引域 scope id、操作语义（全量替换/按子树增量/原子发布/串行队列）、查询与 HTTP 契约（`GET/POST /api/file-location`）、复制删除移动的自动刷新触发、成本与限速、硬性约束与已知限制及环境变量。
