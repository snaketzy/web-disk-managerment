# Emby + strm + 123 云盘直链 + COS 集成方案（项目资产）

> 归档日期：2026-11-30　｜　维护人：AI（Trae）
> 性质：技术讨论结论归档（项目资产）。内容为可行性评估与防护链路分析，非已上线功能说明。
> 关联代码：[server/index.mjs](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/server/index.mjs)、[scripts/123pan-upload-dir.mjs](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/scripts/123pan-upload-dir.mjs)

---

## 一、背景与目标

围绕「用 Emby 播放 123 云盘里的影片」这一需求，讨论了一条链路：

```
123 云盘（真实文件）
   └─ OpenList 获取「带签名直链」
        └─ 生成 .strm 指针文件（内容 = 直链）
             └─ 复制到 COS（作为 Emby 的媒体库数据源）
                  └─ Emby 读取 strm → 解析出直链 → 交给客户端播放
```

本文件归档该链路的**本质、可行性、安全防护代价、运维负担**等结论，供后续实现与踩坑时参考。

---

## 二、strm 文件的本质

- strm 是**纯文本文件**，内容只有一行：一个 URL，或一个本地路径。
- **一个 strm 对应一个地址**，不存在「一个 strm 放多个链接」的官方用法。
- 同一部影片的多版本，靠**文件名区分**，例如：
  - `电影名 - 1080p.strm`
  - `电影名 - 4K.strm`
- Emby 把 strm 当作**指针文件**：播放时读取其中内容，得到真实地址。

### Emby 的两种播放模式（决定了流量与地址落在谁手里）

| 模式 | 行为 | 流量经过 |
|---|---|---|
| **Direct Play（直连）** | Emby 把 strm 里的 URL **交给客户端**，由客户端自行连接 | 客户端 ↔ 源站，**不经过 Emby Server** |
| **代理播放** | Emby Server 拉取媒体再转发给客户端 | 全部**经过 Emby Server** |

> 关键结论：Direct Play 下，「请求来自哪里」取决于**客户端**，而不是 Emby Server 的 IP。

---

## 三、可行性评估：遍历 123 直链目录 → 递归生成 strm → cp 到 COS

**结论：技术可行。** 现有代码已具备大部分能力。

链路拆解与对应能力：

1. **遍历 123 直链目录** → 复用 `pan123List` / `pan123ResolveParent`（逐级解析目录）。
2. **递归生成所有文件直链** → 复用 `pan123CredsForPath`（按最长挂载路径匹配凭据）+ `pan123FileId`（逐级拿 fileID）+ `pan123DirectLink`（取直链）。
3. **生成 strm** → 纯文本写入，成本极低。
4. **cp 到 COS** → 走 OpenList 的 `/api/fs/put`（或 COS SDK）。

参考现有脚本风格（`--dry-run` / 跳过已存在 / 失败明细 / `parseArgs` / `human()` / `rate()`）：
[scripts/123pan-upload-dir.mjs](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/scripts/123pan-upload-dir.mjs)

### 前置硬约束（123 开放平台直链）

- 账号需 **VIP**。
- 目标文件夹需**「启用直链空间」**；**根目录（ID=0）不支持直链**。
- 直链会**消耗直链流量包**（按量计费）。
- 直链**带时效**，不是永久地址。

---

## 四、直链安全与防护链路（纵深追问）

> 核心矛盾：**「strm 长期有效」与「直链防滥用」互斥**；
> **「隐藏真实地址」与「不耗服务器流量」互斥**。

### 4.1 strm 会被拿到吗？

会。strm 本质是明文，一旦落到客户端/媒体库，泄露途径很多（见 4.5）。

### 4.2 COS 私有桶 + 挂载读：凭证谁配？

- COS 桶设为**私有**，Emby 通过挂载读取（rclone / OpenList WebDAV + 密钥）。
- **只需服务端配置一次**：Emby Server 挂载好 COS 后，**客户端无需再配密钥**。
- 客户端看到的只是 Emby 的媒体库条目，拿不到 COS 凭证。

### 4.3 用 Nginx 反代「保护直链」可行吗？

可以，但代价明确：

- 需要在反代层**伪造 Referer** 绕过 123 防盗链。
- 需要**透传 Range**（否则拖动进度条/seek 会失效）。
- 需要**处理 302 跳转**（123 直链常是重定向）。
- **照样耗 VPS 流量**（因为流经你的反代服务器）。

### 4.4 什么是「OpenList 带 token 直链」？

形如：

```
https://openlist.laybackzzz.com/d/电影/xxx.mkv?sign=<签名>
```

- `sign` 是由**站点 token 派生**的 HMAC 签名。
- 特性：**带时效、可吊销**——只要更换站点 token，所有旧 `sign` 立即失效。

### 4.5 这条 /d/ 直链也要耗 VPS 流量吗？

要区分两种模式：

| 模式 | 行为 | 是否耗服务器流量 | 是否暴露真实地址 |
|---|---|---|---|
| **Web 代理** | OpenList 自己拉流并转发 | **耗** | 隐藏 |
| **302 重定向** | 重定向到 123 真实地址 | **不耗** | 暴露 |

> 即：OpenList 默认 `/d/` 直链多为 302，**不耗带宽但暴露**；改 Web 代理则相反。

---

## 五、免抓包的直链泄露途径（Emby 客户端侧）

即使不做抓包，用户仍可通过以下方式拿到真实地址：

1. **直接下载 strm**：strm 是纯文本，打开即见 URL。
2. **读 Emby PlaybackInfo**：`POST /Items/{Id}/PlaybackInfo`，返回 `MediaSources[].Path` 即为 strm 里的 URL（`Protocol: Http`、`IsRemote: true`）。

> 这是「用 Emby 就藏不住真实地址」的根本原因。

---

## 六、若 Emby 只允许客户端访问，怎么下载 strm？

- **Direct Play 下**：客户端本来就会拿到 strm 内容（地址），无需「下载」这一动作，播放即等于拿到了地址。
- **代理播放下**：Emby Server 也持有该地址，PlaybackInfo 会回吐。
- 结论：**只要用 strm 方案，真实地址必然会被客户端/服务端之一持有**，无法只靠「客户端隔离」隐藏。

---

## 七、直链签名更新后，怎么更新 strm / Emby 是否要重扫？

- **只需覆盖 strm 文件内容**（把旧 URL 换成新 URL）。
- **Emby 无需重扫**，前提是**文件名与目录结构不变**。
- 重新扫描仅在**改名 / 改目录结构**时才需要。
- 痛点：一旦签名为全站统一且集中过期，就要**全库重刷 strm** → 运维负担大。**这正是引入「接口间接层」的动机。**

---

## 八、接口间接层（Indirection Layer）模式

**思路**：strm 里不放真实直链，而放**一个稳定的接口地址**；接口在**每次被请求时**动态生成最新直链并返回。

```
strm 内容：https://your-api/resolve?path=电影/xxx.mkv
     ↓ 请求时
接口：取最新 123 直链 → 返回 302，或直接代理流
```

- **业界先例**：Real-Debrid / AllDebrid、cast-magnet-link、pley302、Debryfin 均用此法。
- **硬约束**：接口**必须返回 302 或媒体流**，**不能返回 JSON**（Emby 客户端只认能直接播的响应）。
- **收益**：签名过期**无需全库重刷 strm**，只需接口内部拿到最新直链即可。

### 8.1 播放入口约束（截至 2026-12-05）

- **备案现状**：`laybackzzz.com` 暂无 ICP 备案计划。阿里云播放入口选型不能以该域名完成备案、可直接在中国大陆公网回源为前提。
- **客户端限制**：本项目使用的 Emby 客户端不支持 IP 形式的播放地址。`.strm` 内的播放入口，以及 `302 Location` 等客户端可见的跳转地址，均须使用域名；不能用阿里云公网 IP 作为播放地址或故障回退地址。服务器之间的内部回源地址不受此客户端限制。
- **阿里云灰度**：保留 `https://wdm.laybackzzz.com/api/stream/pan123/39887046` 作为第一集的域名入口。Cloudflare Worker 与 Tunnel 是待验证方案：客户端看到的仍是域名，阿里云只返回 CDN 跳转；上线前须核对云服务与备案要求，并用实际 Emby 客户端验收。目前公网路由仍走 Vultr。

---

## 九、IP 白名单：「只允许 Emby server 请求」理解纠正

- **仅在强制 Emby 代理播放时成立**：此时请求确实来自 Emby Server IP。
- **Direct Play 下不成立**：请求来自**各客户端**（家庭网络、外网、手机等），IP 五花八门，白名单会误伤。
- 正确的访问控制主力是：**token / sign 签名 + 限流**；IP 白名单只能作为**辅助**。

---

## 十、核心权衡：「隐藏 / 省流量 / 免维护」三者不可兼得

| 目标 | 实现方式 | 代价 |
|---|---|---|
| **隐藏真实地址** | OpenList Web 代理 / Nginx 反代 / 接口间接层代理流 | 耗服务器流量 |
| **节省服务器流量** | 302 直连真实地址 | 暴露真实地址 |
| **免维护** | 接口间接层（动态生成直链） | 需自建稳定接口服务 |

> **最多同时满足两项。** 选型时须先明确：这台 VPS 的带宽与流量是否可接受被播放流量打满。

---

## 十一、与现有代码的衔接

### 11.1 现有能力（[server/index.mjs](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/server/index.mjs)）

| 能力 | 位置/说明 |
|---|---|
| 取 123 直链 | `pan123DirectLink(filePath)` → 调 `https://open-api.123pan.com/api/v1/direct-link/url?fileID=` |
| 逐级解析 fileID | `pan123FileId(token, segments)` |
| 按路径匹配凭据 | `pan123CredsForPath(filePath)`（最长挂载路径匹配 ClientID/ClientSecret） |
| 对外端点 | `GET /api/pan123/direct-link?path=` → 返回 `{ url }` |
| 秒传 | `reuseToPan123(...)` → 成功后带 `refresh: true` 刷新 OpenList 缓存 |
| 目录/令牌 | `pan123ResolveParent` / `pan123List` / `pan123Token` |
| fs 代理 | `/api/fs/put`、`/api/fs/list`、`/api/fs/get`（返回 `raw_url`） |

### 11.2 建议新增端点（讨论产物，**尚未实现**）

```
GET /api/stream/resolve?path=<文件路径>&sign=<签名>
  1) 校验 sign（HMAC，可吊销）
  2) 复用 pan123DirectLink(path) 取「最新」直链
  3) 形态 A：res.redirect(302, realUrl)      // 省流量，暴露真实地址
     形态 B：反向代理流（透传 Range）        // 隐藏真实地址，耗服务器流量
```

> 这是「接口间接层」在本项目中的落地形态，对应第八节。

### 11.3 建议新增脚本（从未实现）

- 目标：**遍历 123 直链目录 → 递归生成 strm → 上传 COS**。
- 对齐现有脚本风格：`--dry-run`、跳过已存在、失败明细、`parseArgs` / `human()` / `rate()`。
- 参考：[scripts/123pan-upload-dir.mjs](file:///Users/jerry/Working/芮智联睿/Repositories/web-disk-managerment/scripts/123pan-upload-dir.mjs)

---

## 十二、待办与开放问题

- [ ] 选定形态 A（302 省流量）还是形态 B（代理隐藏），取决于 VPS 流量预算。
- [ ] 实现 `GET /api/stream/resolve`（含 `sign` 校验）。
- [ ] 实现「遍历直链目录 → 生成 strm → 上传 COS」脚本。
- [ ] 确认 123 直链流量包套餐与计费口径。
- [ ] 若走接口间接层：strm 内改放接口地址后，需回归验证 Emby 客户端可正常 seek（Range 透传）。

---

## 附：一句话结论

> **用 strm 就意味着真实地址必然暴露给持有 strm 的一方；**
> **要既隐藏地址又省流量，只能上「自建接口间接层」，代价是自担服务器流量与运维。**

<!-- 归档完成 -->
