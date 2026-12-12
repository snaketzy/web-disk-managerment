# Emby 知识库（跨项目汇总）

> 收集日期：2026-12-02 ｜ 维护：AI（Trae）
> 范围：`/Users/jerry/Working/芮智联睿/Repositories` 下**各项目中与 Emby 相关的文档与配置**信息汇总。
> 排除：`ai-emby` 项目（系独立的 Emby 兼容服务端，按用户要求忽略）。
> 整合说明：本项目既有的两份文档 [emby-strm-123-direct-link.md](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/docs/emby-strm-123-direct-link.md) 与 [strm-123直链-COS-方案评估.md](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/docs/strm-123直链-COS-方案评估.md) 的内容已并入本文件，原文件保留、不改动。

---

## 0. 来源索引

**当前生产 STRM 存储：** 已从 COS 迁至阿里云 `/home/admin/strm`，WDM 通过 `/Emby-strm` 读写；容器内仍使用 `/media/emby-cos`。部署、验证和回滚以 [STRM 阿里云本地存储](strm-aliyun-storage.md) 为准。本知识库中的旧 COS 主库挂载描述及旧方案文档保留作历史对照，独立 CDN 库不变。

| 项目 | 文件 | 主题 |
|---|---|---|
| web-disk-managerment | [docs/strm-aliyun-storage.md](strm-aliyun-storage.md) | 当前生产 STRM 路径、WDM 生成与分类、巡检和回滚 |
| web-disk-managerment | [docs/emby-strm-123-direct-link.md](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/docs/emby-strm-123-direct-link.md) | Emby + strm + 123 直链 + COS 集成方案（结论归档） |
| web-disk-managerment | [docs/strm-123直链-COS-方案评估.md](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/docs/strm-123直链-COS-方案评估.md) | 同上：可行性评估与安全暴露分析 |
| web-disk-managerment | [server/index.mjs](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/server/index.mjs) | `GET /api/stream/resolve`（302 间接层）、`/api/pan123/direct-link`、`pan123SignDirectLink`（URL 鉴权签名） |
| web-disk-managerment | [PROGRESS.md](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/PROGRESS.md) | 302 实测结论、签名落地与生产验证记录 |
| web-disk-managerment | [PROGRESS.md](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/PROGRESS.md)（「已探明的 Emby 连接信息」）/ [server/index.mjs](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/server/index.mjs) | 阿里云 Emby 部署实况（版本/标识、Docker `5177→8096`、2 个媒体库、rclone/systemd 服务、`/api/emby/*` 端点） |
| web-disk-managerment | [PROGRESS.md](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/PROGRESS.md)（「修复记录 — Emby 远端封面批量本地化」）/ [scripts/emby-fix-covers.sh](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/scripts/emby-fix-covers.sh) | 封面本地化：落盘路径、命名规律、Images 上传接口（Base64） |
| web-disk-managerment | [AGENTS.md](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/AGENTS.md) | 项目上下文（含 Emby 相关链路与 COS 约束） |
| batch-upload-HLS-to-R2 | [README.md](file:///Users/jerry/Working/芮智联睿/Repositories/batch-upload-HLS-to-R2/README.md) | 上传 R2 时自动生成 Emby `.strm` |
| batch-upload-HLS-to-R2 | [debug-emby-slow-playback.md](file:///Users/jerry/Working/芮智联睿/Repositories/batch-upload-HLS-to-R2/debug-emby-slow-playback.md) | Emby 挂载 R2 库后播放慢的调试结论 |
| batch-upload-HLS-to-R2 | [server/src/emby.ts](file:///Users/jerry/Working/芮智联睿/Repositories/batch-upload-HLS-to-R2/server/src/emby.ts) / [emby-backfill.ts](file:///Users/jerry/Working/芮智联睿/Repositories/batch-upload-HLS-to-R2/server/src/emby-backfill.ts) | `.strm` 同步与回填实现 |
| pt-download | [docs/download-lifecycle-tracking-design.md](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/docs/download-lifecycle-tracking-design.md) | 影片下载生命周期追踪（含 Emby 入库环节 `dest_emby_path`） |
| vidday | [docs/android-playback-prior-art.md](file:///Users/jerry/Working/芮智联睿/Repositories/vidday/docs/android-playback-prior-art.md) | Android / TV 播放与 PGS 位图字幕对照（含 Emby Android TV） |

---

## 1. strm 基础规则

- strm 是**纯文本文件**，内容只有一行：一个 URL 或一个本地路径。Emby 把它当**指针文件**，播放时读取其内容得到真实地址。
- **一个 strm 对应一个地址**，不存在「一个 strm 放多个链接」的官方用法；写多行时通常只有第一条有效。
- 同一影片的多版本/多源，靠**文件名区分**（如 `影片 (2020) - 1080p.strm`、`影片 (2020) - 4K.strm`），放在同一目录，用 Emby 多版本命名规范。
- 文件内**只写 URL**，不要 BOM、不要多余空行/注释；末尾换行一般无碍。
- 地址必须是 Emby 服务端/客户端能直连的直链。

---

## 2. Emby 的两种播放模式（决定流量落在谁手里）

| 模式 | 行为 | 流量经过 |
|---|---|---|
| **Direct Play（直连）** | Emby 把 strm 里的 URL **交给客户端**，由客户端自行连接 | 客户端 ↔ 源站，**不经过 Emby Server** |
| **代理播放** | Emby Server 拉取媒体再转发给客户端 | 全部**经过 Emby Server** |

> 关键结论：Direct Play 下，「请求来自哪里」取决于**客户端**，而不是 Emby Server 的 IP。这一点直接推翻「用 IP 白名单只允许 Emby server 请求」的想法（见 §5）。

---

## 3. 123 直链的硬约束与坑

用于 strm 的 123 直链，业务前提如下：

- 账号需 **VIP**，且目标文件夹需在 123 官网**「启用直链空间」**（右键文件夹开启）。
- **根目录（ID=0）不支持直链** → 挂载点/遍历起点必须是已启用直链的**子目录**。
- 直链**消耗直链流量包**，播放即计费；量大时存在成本。
- 直链**带时效**，不是永久地址（是否长效取决于 URL 鉴权开关，见 §4）。
- **命名与结构**：保留作品及分集目录结构；文件名符合 Emby 刮削规则。本项目生产目标是 `/Emby-strm`，不是 COS。
- **性能坑**：现有 `pan123FileId` 是「每次从根逐级 list」，对 N 个文件是 O(N×深度) 次调用，上万文件很慢且易触发限流。落地应改为**一次递归 list 直接拿 fileID**（123 `file/list` 返回里带 `fileID`），可不经 OpenList。
- **限流**：逐文件调 `direct-link/url` 要加**节流 + 重试 + 断点续跑**（结果落盘）。
- **运行节点**：按项目测速结论，**用阿里云国内节点**跑 123 API 最稳。

### 3.1 直链应指向「接口」而非「裸链」（本项目形态 A）

- 若 strm 内直接放 123 直链，则**鉴权信息一变，全库 strm 都要重刷**（运维负担大）。
- 本项目改为：strm 内放**自建接口地址** `https://wdm.laybackzzz.com/api/stream/resolve?path=<路径>&sign=<签名>`；接口每次请求时**现取最新直链**并 302 重定向。strm 无需随鉴权变化重刷，且 VPS 不承担播放流量。

---

## 4. 123 直链 URL 鉴权与签名（本项目已落地）

### 4.1 鉴权开关的两面

在 123 网页版「直链 → 基础功能配置 → URL鉴权」中设置**鉴权密钥**并打开**鉴权状态**开关：

| 鉴权开关 | 直链形态 | strm 后果 |
|---|---|---|
| **关闭** | 稳定长期 CDN 直链（裸链） | strm 长期有效；但谁拿到都能刷直链流量 |
| **开启** | 带签名 + 过期时间的直链 | 泄漏了也很快失效；但签名会过期，须动态续签 |

### 4.2 关键发现：签名需调用方自行计算

开启鉴权后，开放平台 API `/api/v1/direct-link/url` 返回的直链**仍不带 `auth_key`**——123 只给基础 URL，**签名必须由调用方按算法追加**，否则裸链请求 CDN → **403**（`{"code":1026,"message":"鉴权失败,未发现 auth_key"}`）。

### 4.3 签名算法（实测确认）

```
auth_key = <expire>-<rand>-<uid>-<md5(解码后的URL路径-expire-rand-uid-鉴权密钥)>
```

- `uid` = 直链路径首段（= 账号 UID）。
- `expire` = unix 时间戳（秒），过期即失效。
- **路径必须用 URL 解码后的**：用 percent-encoded 路径签名会 403；去掉 uid 前缀也会 403。

### 4.4 本项目实现

- 位置：[server/index.mjs](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/server/index.mjs) 的 `pan123SignDirectLink()`，在 `pan123DirectLink()` 返回前签名；常量 `PAN123_AUTH_KEY`（缺省则不签名，向后兼容）、`PAN123_AUTH_TTL`（默认 21600s / 6 小时）。
- 配置：`.env` 增加 `PAN123_AUTH_KEY`（可选 `PAN123_AUTH_TTL`）。
- 生产实测（`https://wdm.laybackzzz.com`）：`/api/pan123/direct-link` 返回带 `auth_key`；签名直链 `Range` → **206**；`/api/stream/resolve` → **302**（Location 带 `auth_key`）→ 跟随 `Range` → **206**；坏签名 → **403**。详见 [PROGRESS.md](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/PROGRESS.md)。

## 5. IP 白名单：「只允许 Emby server 请求」理解纠正

- **仅在强制 Emby 代理播放时成立**：此时请求确实来自 Emby Server IP。
- **Direct Play 下不成立**：请求来自**各客户端**（家庭网络、外网、手机等），IP 五花八门，白名单会误伤。
- 正确的访问控制主力是：**token / sign 签名 + 限流**；IP 白名单只能作为**辅助**。

---

## 6. 核心权衡：「隐藏 / 省流量 / 免维护」三者不可兼得

| 目标 | 实现方式 | 代价 |
|---|---|---|
| **隐藏真实地址** | OpenList Web 代理 / Nginx 反代 / 接口间接层代理流 | 耗服务器流量 |
| **节省服务器流量** | 302 直连真实地址 | 暴露真实地址 |
| **免维护** | 接口间接层（动态生成直链） | 需自建稳定接口服务 |

> **最多同时满足两项。** 选型时须先明确：这台 VPS 的带宽与流量是否可接受被播放流量打满。

补充：OpenList 的 `/d/` 直链本身也分两态——**302 重定向**（不耗带宽、暴露地址）与 **Web 代理流**（耗带宽、隐藏地址），默认多为 302。

---

## 7. 免抓包的直链泄露途径（客户端侧）

即使不做抓包，用户仍可通过以下方式拿到真实地址：

1. **直接下载/打开 strm**：strm 是纯文本，打开即见 URL。
2. **读 Emby PlaybackInfo**：`POST /Items/{Id}/PlaybackInfo`，返回 `MediaSources[].Path` 即为 strm 里的 URL（`Protocol: Http`、`IsRemote: true`）。

> 这是「用 Emby 就藏不住真实地址」的根本原因：**只要用 strm 方案，真实地址必然被客户端或服务端之一持有**，无法靠「客户端隔离」隐藏。

---

## 8. 直链签名更新后，怎么更新 strm / Emby 是否要重扫

- **只需覆盖 strm 文件内容**（把旧 URL 换成新 URL）。
- **Emby 无需重扫**，前提是**文件名与目录结构不变**。
- 重新扫描仅在**改名 / 改目录结构**时才需要。
- 痛点：若签名全站统一且集中过期，就要**全库重刷 strm** → 运维负担大。**这正是引入「接口间接层」（见 §10）的动机**；本项目已改为 strm 指向自建接口（见 §3.1、§11.2），从而规避全库重刷。

---

## 9. COS 桶权限与「长期有效 vs 防泄漏」取舍

要区分两层：**「strm 文件会不会被拿到」** 与 **「直链会不会被拿到」**——真正值钱的是里面的**直链**，strm 只是装它的盒子。

**strm 存放方式与被拿到概率：**

| strm 存放 / 访问方式 | 被拿到的可能 |
|---|---|
| COS 桶**公共读**（对象 URL 可猜 / 可枚举） | 高，任何人下载 strm 即得直链 |
| COS 桶**私有**，Emby 通过挂载（rclone / OpenList WebDAV）+ 密钥读 | 低，外部拿不到文件 |
| COS 开**公共列举**（list bucket） | 极高，可批量枚举全部 strm |

**防护取舍（「长期有效」与「防泄漏」互斥，二选一）：**

- **A. 要 strm 长期稳定（推荐给自用 Emby）**：COS 桶设**私有** + Emby 挂载读取、别开公共列举；123 侧开**防盗链（Referer 白名单）**；直链流量包只买够用量，把泄漏损失封顶。
- **B. 要防泄漏（链接可随时失效）**：123 开 **URL 鉴权**（直链带短过期签名）；但 strm 不能一劳永逸 → 要么定期重跑脚本刷新 strm，要么让 strm 指向**自建接口**（可随时吊销，见 §10/§11）。

> 结论：防 strm 意义有限，该防的是**直链**（取决于 123 直链鉴权 + 防盗链）；COS 私有桶 + 挂载读只需**服务端配一次**密钥，客户端无需再配，也拿不到 COS 凭证。

---

## 10. 接口间接层（Indirection Layer）模式与业界先例

**思路**：strm 里不放真实直链，而放**一个稳定的接口地址**；接口在**每次被请求时**动态生成最新直链并返回。

```
strm 内容：https://your-api/resolve?path=电影/xxx.mkv
     ↓ 请求时
接口：取最新 123 直链 → 返回 302，或直接代理流
```

- **业界先例**：Real-Debrid / AllDebrid、cast-magnet-link、pley302、Debryfin 均用此法。
- **硬约束**：接口**必须返回 302 或媒体流**，**不能返回 JSON**（Emby 客户端只认能直接播的响应）；代理流形态须**透传 Range**（否则 seek 失效）。
- **收益**：签名过期**无需全库重刷 strm**，只需接口内部拿到最新直链即可。

---

## 11. 与本项目（web-disk-managerment）代码的衔接

### 11.1 现有能力（[server/index.mjs](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/server/index.mjs)）

| 能力 | 位置/说明 |
|---|---|
| 取 123 直链 | `pan123DirectLink(filePath)` → 调 `https://open-api.123pan.com/api/v1/direct-link/url?fileID=` |
| 逐级解析 fileID | `pan123FileId(token, segments)` |
| 按路径匹配凭据 | `pan123CredsForPath(filePath)`（最长挂载路径匹配 ClientID/ClientSecret） |
| 对外端点 | `GET /api/pan123/direct-link?path=` → 返回 `{ url }`（带 `auth_key` 签名，见 §4） |
| 秒传 | `reuseToPan123(...)` → 成功后带 `refresh: true` 刷新 OpenList 缓存 |
| 目录/令牌 | `pan123ResolveParent` / `pan123List` / `pan123Token` |
| fs 代理 | `/api/fs/put`、`/api/fs/list`、`/api/fs/get`（返回 `raw_url`） |

### 11.2 已落地：`GET /api/stream/resolve`（形态 A：302）

```
GET /api/stream/resolve?path=<文件路径>&sign=<签名>
  1) 校验 sign（HMAC-SHA256，前 16 位十六进制，可吊销）
  2) 复用 pan123DirectLink(path) 取「最新」直链（并做 auth_key 签名）
  3) res.redirect(302, realUrl)      // 形态 A：省流量，暴露真实地址
```

- 生产实测（`https://wdm.laybackzzz.com`）：`/api/pan123/direct-link` 返回带 `auth_key`；签名直链 `Range` → **206**；`/api/stream/resolve` → **302**（Location 带 `auth_key`）→ 跟随 `Range` → **206**；坏签名 → **403**。
- 相关代码：`pan123SignDirectLink()`、`strmSign(filePath)`、常量 `PAN123_AUTH_KEY` / `PAN123_AUTH_TTL`（默认 21600s）。
- 形态 B（反向代理流、透传 Range、隐藏地址、耗 VPS 流量）为备选，尚未启用。

### 11.3 建议新增脚本（未实现）

- 目标：**遍历 123 直链目录 → 递归生成 strm → 上传 COS**。
- 要点（见 §3 的坑）：一次递归 list 直接拿 fileID（避免 O(N×深度)）；逐文件取直链需**节流 + 重试 + 断点续跑**（结果落盘）；strm 内容指向接口地址（§11.2），镜像目录结构、文件名符合刮削规则。
- 风格对齐：[scripts/123pan-upload-dir.mjs](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/scripts/123pan-upload-dir.mjs)（`--dry-run` / 跳过已存在 / 失败明细 / `parseArgs` / `human()` / `rate()`）。

---

## 12. 跨项目素材（`Repositories` 下其它仓库的 Emby 相关信息）

### 12.1 batch-upload-HLS-to-R2：上传 R2 时自动生成 Emby `.strm`

来源：[README.md](file:///Users/jerry/Working/芮智联睿/Repositories/batch-upload-HLS-to-R2/README.md)、[server/src/emby.ts](file:///Users/jerry/Working/芮智联睿/Repositories/batch-upload-HLS-to-R2/server/src/emby.ts)、[server/src/emby-backfill.ts](file:///Users/jerry/Working/芮智联睿/Repositories/batch-upload-HLS-to-R2/server/src/emby-backfill.ts)。

- **触发规则**：上传到 R2 且目标为 `HLS/<电影目录>/` 时，自动生成 `Emby/<电影目录>/<电影目录>.strm`；内容指向该电影**优先 `H264/master.m3u8`**（缺失则 `master.m3u8`）的公开 HTTPS 地址，末尾换行，`ContentType: text/plain; charset=utf-8`、`CacheControl: no-cache`。
- **片名解析**：目录名若形如 `tt\d+`，走 IMDb suggestion API（`v2.sg.media-imdb.com/suggestion/x/`）解析为 `片名 (年份)`，否则直接清洗目录名；并存一份 legacy 名做兼容清理。
- **联动**：R2 端对 `HLS/<电影目录>` 的**删除 / 改名自动联动** `Emby/<电影目录>`（删除旧前缀、改名先建新再删旧；改名时若目标目录已有对象会报错拦截）。
- **历史回填**：[emby-backfill.ts](file:///Users/jerry/Working/芮智联睿/Repositories/batch-upload-HLS-to-R2/server/src/emby-backfill.ts) 列出 `HLS/` 下电影前缀，以并发 8 调 `syncEmbyFromR2()` 补齐存量 `.strm`。
- **启用前提**：须配置 `CLOUDFLARE_R2_PUBLIC_DOMAIN`，且该域名能公开访问 `master.m3u8` 与分片；Emby 挂载 `Emby/` 前缀即可建库。

### 12.2 batch-upload-HLS-to-R2：Emby 挂载 R2 库后播放慢的调试结论

来源：[debug-emby-slow-playback.md](file:///Users/jerry/Working/芮智联睿/Repositories/batch-upload-HLS-to-R2/debug-emby-slow-playback.md)。

- **根因**：主要是**服务端对远程 HLS 输入的转码启动延迟**，**不是** R2 挂载目录列举延迟。
- **触发**：Android 原生客户端 `MaxStreamingBitrate=1000001`（约 1 Mbps）导致 `TranscodeReasons=ContainerBitrateExceedsLimit`，即使源本身已是 HLS 也被强制转码。
- **现象**：首个分片生成慢（`500 Time: 15215ms`、随后 `200 Time: 9966ms`/`7828ms`），首片就绪后续片快（`7ms`–`1443ms`）；播放请求显式关闭 direct play/stream。
- **假设结论**：A 转码启动延迟 CONFIRMED；B rclone 挂载参数 REJECTED（非主因）；C VPS 到源站延迟 REJECTED；D 库形态探测 INCONCLUSIVE；E 客户端协商 CONFIRMED（部分）；F Android 低码率上限 CONFIRMED。
- **简化 manifest 实验**：把 `.strm` 换成去掉字幕组/多余 variant 的 wrapper manifest 后，Emby 重建为 `SupportsDirectStream: true`，但主机/容器侧 wrapper 在 Emby ffmpeg 探测下不稳定，实验后已回滚，未能稳定落地（Emby 4.10）。

### 12.3 pt-download：Emby 入库作为下载生命周期的环节

来源：[docs/download-lifecycle-tracking-design.md](file:///Users/jerry/Working/芮智联睿/Repositories/pt-download/docs/download-lifecycle-tracking-design.md)。

- 设计中的 `download_lifecycle` 主表含**最终去向**字段，其中 `dest_emby_path`（Emby 挂载点）是去向之一（另有 `dest_r2_prefix` / `dest_cos_prefix` / `dest_play_url` / `dest_movie_id`）。
- 阶段词表 `downloaded → upload_123 → extract → encode_hls → rename_imdb → upload_remote → library_sync → cleanup` 中，`library_sync`（入库 mdo / **Emby**）是闭环的最后一环，成功即置 `state='completed'`。
- 现状：**部分实现**，追踪/上报/删除状态机均未落地（`dest_emby_path` 仅为设计字段）。

### 12.4 vidday：Emby Android TV 的 PGS 位图字幕能力对照

来源：[docs/android-playback-prior-art.md](file:///Users/jerry/Working/芮智联睿/Repositories/vidday/docs/android-playback-prior-art.md)。

- Emby Android TV **官方兼容表**把 PGS 列入 Direct Play；但**历史论坛答复**曾称不支持外挂 `.sup`。
- 关键边界：**PGS Direct Play ≠ 服务器能识别并分发独立 `.sup`**；历史答复不能当作当前版本不支持的证据。对照时须记录实际 Direct Play / Direct Stream / 转码路径。

---

## 13. 阿里云 Emby 部署实况（本项目同机部署）

来源：[PROGRESS.md](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/PROGRESS.md)（「已探明的 Emby 连接信息」）、[server/index.mjs](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/server/index.mjs)（`/api/emby/*` 代理实现）。

- **部署形态**：Docker 容器 `emby`（镜像 `linuxserver/emby:latest`），与 OpenList、Web 管理器**同机**部署于阿里云 `139.196.121.33`；容器端口映射 `5177→8096`。
- **访问地址**：对外 `http://139.196.121.33:5177`；服务器本机 `http://127.0.0.1:5177`（后端 `.env` 走本机回环，避免暴露公网端口）。
- **版本 / 标识**：`Version=4.10.2.0`、`ServerName=XieZHEba`、`ServerId=42bbaa80eecd431e89020c55581e8546`。
- **API Key**：存放于 `.env` 的 `EMBY_API_KEY`（取自容器内 `authentication.db` 的 `Tokens_2` 表，`AppName=trae`、`UserId=NULL`），已实测有效；**明文不记入本文档**。
- **现有媒体库（3 个，2026-12-02 实测）**：

  | 名称 | 类型 | 路径 | itemId |
  |---|---|---|---|
  | `电影` | movies | `/media/cos-emby/电影` | 805 |
  | `剧集` | tvshows | `/media/cos-emby/剧集` | 804 |
  | `Emby-cdn` | movies | `/media/emby-cdn` | 380 |

  > 原 `COS Emby`（movies，`/media/cos-emby`，248）已于 2026-12-02 删除：其扫描根覆盖了子目录 `/media/cos-emby/剧集`，同一批 strm 被登记为 Movie，导致 TV 库无法产出 Series；Emby 库路径不支持排除子目录，只能删库改由 `/电影`、`/剧集` 分库接管（磁盘文件未动）。

- **系统层 rclone 挂载（systemd，均 active/running）**：
  - `rclone-emby.service`：`cos:tencent-cloud-bucket-hk-1532038098/Emby` → `/srv/emby-cos`
  - `rclone-emby-cdn.service`：`Emby-cdn` → `/srv/emby-cdn`
  - `emby-tmdb-hosts.service`：**Type=oneshot（static）**，把 TMDB/TVDB 域名写进 Emby 容器 `/etc/hosts`；由 `emby-tmdb-hosts.timer`（enabled，`OnBootSec=60s` + `OnUnitActiveSec=300s`）周期驱动，运行后显示 `inactive` 属正常。
- **主部署机托管**：阿里云 `139.196.121.33` 上由 systemd `web-disk-manager.service` 托管（**非 pm2**）。
- **凭据存放**：Emby 地址、API Key 与系统层 SSH 凭据写入 `.env` / `.env.development`（空占位模板见 `.env.example`）；后端读取口径见 `server/index.mjs` 的 `EMBY_*` 段。
- **后端代理端点（`/api/emby/*`，10 个）**：`GET /config`、`GET /info`、`GET /libraries`、`POST /libraries`、`DELETE /libraries`、`POST /libraries/paths`、`DELETE /libraries/paths`、`POST /refresh`、`GET /system/status`、`POST /system/restart`。
- **运维要点（2026-12-02 实测）**：
  - 删除媒体库 `DELETE /Library/VirtualFolders` **只认 `Id`**，传 `name` 会 500 `Object reference not set to an instance of an object.`；本项目 `DELETE /api/emby/libraries?name=` 已改为先按名查 `ItemId` 再按 `Id` 删除。
  - 新建库必须带默认 `LibraryOptions`（`TypeOptions` 抓取器 + `PreferredMetadataLanguage=zh-CN` + `MetadataCountryCode=CN`），否则会建出「空配置」库扫不出条目；本项目 `POST /api/emby/libraries` 已从 `/Libraries/AvailableOptions` 自动补齐。
  - 元数据抓取依赖外网：TMDB/TVDB 在阿里云直连不可达，靠 **Vultr 隧道**代理——`tmdb-tunnel.service`（SSH 隧道 → `45.32.56.92`，本地端口 15443/15444/15445/15446）+ `tmdb-bridge.service`（`tcp-relay.py` 监听 `172.17.99.100/101/102/103:443` → Vultr / 本机隧道）+ `emby-tmdb-hosts.timer`（周期把域名映射写进容器 `/etc/hosts`）；三个 unit 均 **enabled + active**。
  - **映射表（2026-12-02「方案1」后，四路齐备）**：`172.17.99.100 api.themoviedb.org`、`172.17.99.101 image.tmdb.org`（→ 直连 Vultr:443）；`172.17.99.102 api4.thetvdb.com`、`172.17.99.103 artworks.thetvdb.com`（→ 本机隧道 15445/15446 → Vultr）。`hosts-patch.sh` 已改为**逐行缺失即补**（原脚本以 `api.themoviedb.org` 是否存在的单一 guard，会导致新增域名在已打过补丁的容器里不会被写入）。
  - **实测（2026-12-02）**：容器内 `api.themoviedb.org`→301、`image.tmdb.org`→404、`api4.thetvdb.com`→404、`artworks.thetvdb.com`→403，均约 1s；**实际取图** `https://artworks.thetvdb.com/banners/posters/250740-1.jpg` → **200 / 1.64s / 423587B**（修复前此 URL 因 DNS 污染 `timed out` 22s → Emby 每张海报 20s 超时后 500）。

### 13.1 封面（图片）本地化：落盘路径与上传接口（2026-12-02 实测）

来源：[PROGRESS.md](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/PROGRESS.md)（「修复记录 — Emby 远端封面批量本地化」）、[scripts/emby-fix-covers.sh](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/scripts/emby-fix-covers.sh)。

- **落盘位置**：图片写入 Emby 条目对应的**本地元数据目录**——容器内 `/config/metadata/library/<xx>/<hash>/`；宿主对应 docker volume `emby-config`，即 `/var/lib/docker/volumes/emby-config/_data/metadata/library/<xx>/<hash>/`（卷挂载 `.../_data → /config`）。属主 `abc:abc`。**不占 COS/123 空间、不经 OpenList。**
- **文件命名规律**：`Primary→poster.jpg`、`Backdrop→fanart.jpg`、`Logo→clearlogo.png`、`Thumb→landscape.jpg`。
- **目录哈希 ≠ md5(Path)**：实测 `md5("/media/cos-emby/剧集/走向共和 (2003) {tmdb-66498}") = 7dc754da38b2b3940c9e5a41460d6b2b`，而实际目录为 `aa37cfcf285312c343eefb089b9d733b`，两者不符；**不可用路径反推目录**，必须取 `GET /Items/{id}/Images` 返回的 `Path`。
- **远端 / 本地判别**：`Image.Path` 以 `http` 开头 = 仍指向远端（如 `https://artworks.thetvdb.com/...`）；以 `/config/metadata/library/...` 开头 = 已本地化。**注**：2026-12-02「方案1」后阿里云已可达 `artworks.thetvdb.com`（经 Vultr 隧道），远端图不再必然 500；本地化仍可省外网往返（见 §13 运维要点）。
- **上传接口（关键坑）**：`POST /Items/{id}/Images/{Type}/{index}?api_key=…`，**body 必须是 Base64 编码**——直接传 raw 二进制会返回 500 `The input is not a valid Base-64 string ...`（先 `base64 -w0` 再 `--data-binary @file.b64`）；`Content-Type` 按扩展名（png/webp/其它 jpeg）。删除用 `DELETE /Items/{id}/Images/{Type}/{index}`。
- **典型落盘结果**（2026-12-02，804/805 均已 `local=200`，剩余远端封面数 = 0）：

  | 条目 | 本地目录（`/config/metadata/library/` 下） | 文件 |
  |---|---|---|
  | 817 走向共和 | `aa/aa37cfcf285312c343eefb089b9d733b/` | poster.jpg, clearlogo.png, backdrop.jpg |
  | 815 猎杀U-571 | `bf/bf0a3916aab4785e189b2613cc6ba29c/` | poster.jpg, fanart.jpg, clearlogo.png, landscape.jpg |
  | 816 Top Gun: Maverick | `d8/d82c082677b5d78e5ec0c7cdfc290e98/` | poster.jpg, fanart.jpg, clearlogo.png, landscape.jpg |

- **修复脚本**：[scripts/emby-fix-covers.sh](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/scripts/emby-fix-covers.sh)（在阿里云运行，**阿里云↔Vultr 免密直连、不经家宽**）：① 审计 804/805 中 `Image.Path` 以 `http` 开头的图；② Vultr（可达 thetvdb）下载；③ 阿里云直连 Vultr `scp` 拉回；④ `DELETE` 远端条目 + Base64 `POST` 写本地 → `GET` 校验 200；⑤ 清理 + 复核。用法：`EMBY_KEY=<api_key> bash emby-fix-covers.sh`。

---

## 14. 待办与开放问题

- [ ] 选定形态 A（302 省流量）还是形态 B（代理隐藏），取决于 VPS 流量预算（当前已落地 A）。
- [x] 实现 `GET /api/stream/resolve`（含 `sign` 校验 + 302）。（已落地，见 §11.2）
- [ ] 实现「遍历直链目录 → 生成 strm → 上传 COS」脚本（§11.3）。
- [ ] 确认 123 直链流量包套餐与计费口径。
- [ ] 回归验证：strm 内指向接口地址后，Emby 客户端 seek（Range 透传）正常。

---

## 15. 参考来源

- [123 Open - OpenList Docs](https://doc.oplist.org.cn/guide/drivers/123_open)
- [123 Open (Open Platform) | AList Docs](https://alistgo.com/guide/drivers/123_open.html)
- [123网盘 / 分享 / 直链 | Webos私有云](https://os.tenfell.cn/doc/guide/Universaldrive/123.html)
- [wojiaoyishang/123pan（直链鉴权签名与过期）](https://github.com/wojiaoyishang/123pan)
- Emby Android TV 兼容与 PGS 讨论：<https://emby.media/support/articles/Android-TV.html>、<https://emby.media/community/topic/113248-does-it-support-external-pgs-sup-subtitles/>

<!-- 汇总完成：2026-12-02 -->
