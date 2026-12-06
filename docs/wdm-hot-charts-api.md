# WDM 热搜榜 API v1

WDM 是热搜榜的数据提供方。JVE 和其他项目通过本接口读取榜单，不直接访问 SQLite，也不在查询时请求各榜单的上游。

## 请求

| 项目 | 值 |
| --- | --- |
| 方法及路径 | `GET /api/v1/hot-charts` |
| 生产目标域名 | `https://wdm.laybackzzz.com`（本次提交不包含生产部署） |
| 本地开发 | `http://127.0.0.1:6177` |
| 鉴权 | `Authorization: Bearer <token>`；WDM 服务端设置 `WDM_HOT_API_TOKEN`，调用方在服务端保存同一凭证 |
| 查询参数 | `source`，可选，默认 `all`。一次传一个值，不接受重复参数 |
| 缓存 | `Cache-Control: no-store`。请求只读已采集的快照，不触发采集 |

本接口用于服务端之间调用。不要把凭证放进前端、URL、日志或仓库。WDM 自己的页面使用 `/api/pansou/hot`，它沿用页面原有访问边界，不作为跨项目 API。

| `source` | 内容 |
| --- | --- |
| `all` | 去重后的总榜，无排名 |
| `pan168` | 绿洲 9 号 |
| `iqiyi` | 爱奇艺 |
| `tencent` | 腾讯视频 |
| `youku` | 优酷电视剧热度榜；当前只覆盖频道可见名次 |
| `bilibili` | 哔哩哔哩番剧排行 |
| `maoyan` | 猫眼全网热度榜 |
| `baidu` | 百度热搜电视剧榜 |

## 响应

成功返回 HTTP `200` 和 `{ "code": 200, "message": "success", "data": { ... } }`。

| `data` 字段 | 含义 |
| --- | --- |
| `source` / `sourceKey` | 展示名称 / 请求的来源标识 |
| `collectedAt` | ISO 8601 UTC 采集时间；总榜返回已纳入快照中的最新时间，不代表所有来源同一时间采集 |
| `stale` | 单源表示上次成功快照已过期；总榜表示至少一个已纳入的快照过期 |
| `unavailableSources` | 仅总榜返回。列出没有可用快照、未纳入总榜的来源；和 `stale` 是独立状态 |
| `charts` | 榜单数组。每项包含 `key`、`name`、`category`、`type`、`entries` 和兼容字段 `titles`。上游明确提供榜单日期时可能包含 `sourceDate` |

`category` 可为 `movie`、`tv`、`variety`、`anime`、`documentary`、`children` 或 `null`（未分类）。原榜 `type` 分为 `playback`（播放热度）、`search`（搜索热度）、`resource`（资源榜）、`overall_heat`（综合热度）。总榜固定提供上述六个分类，空分类仍返回，`type` 为 `overall_heat`，但没有综合热度分数或排名。

- **原榜条目**：`text` 为片名或热词，`rank` 为原榜名次；`rankInferred: true` 表示按上游原始顺序推导。`category`、`kind`、`sourceItemId`、`workId`、`year`、`url`、`metricKind`、`metricValue`、`metricRaw` 视上游数据而定，调用方须允许缺失。热度指标不能跨来源直接比较。
- **总榜条目**：含 `text`、`category`、`kind`，可能含 `year`；**不含 `rank`**。`memberships[]` 列出该作品入选的所有原榜，每项含 `source`（来源标识）、`chartKey`、`chartName`、`stale`。不要将数组顺序当成排名。
- `titles` 是同一榜单 `entries[].text` 的兼容视图。新接入优先读取 `entries`。

总榜条目示例（示例数据）：

```json
{
  "text": "示例电视剧",
  "category": "tv",
  "kind": "work",
  "year": 2026,
  "memberships": [
    {"source": "pan168", "chartKey": "pan168-domestic-tv", "chartName": "国产剧榜", "stale": false},
    {"source": "iqiyi", "chartKey": "iqiyi-tv", "chartName": "电视剧热播榜", "stale": false}
  ]
}
```

## 错误与时效

错误响应格式为 `{ "code": <HTTP 状态码>, "message": "<原因>", "data": null }`。

| HTTP | 含义 |
| --- | --- |
| `400` | 来源未知或参数重复 |
| `401` | Bearer 凭证缺失或无效；响应带 `WWW-Authenticate: Bearer` |
| `503` | WDM 未配置接口凭证、尚未取得有效快照或数据暂不可读；按 `message` 区分 |

WDM 默认每天北京时间 04:00 采集。采集失败但仍有上次成功的快照时，返回 `200` 和 `stale: true`；无快照时才报告不可用。总榜中的个别来源不可用不会让整个总榜失败。

## 服务端调用示例

下面使用 Node.js 从环境读取凭证。`.env` 仅放在调用方服务端，不提交到仓库。

```bash
node --env-file=.env --input-type=module <<'JS'
const token = process.env.WDM_HOT_API_TOKEN
if (!token) throw new Error('WDM_HOT_API_TOKEN is not configured')
const url = new URL('/api/v1/hot-charts', process.env.WDM_HOT_BASE_URL || 'http://127.0.0.1:6177')
url.searchParams.set('source', 'all')
const response = await fetch(url, {
  headers: { Authorization: `Bearer ${token}` },
  signal: AbortSignal.timeout(5000),
})
const result = await response.json()
if (!response.ok) throw new Error(`HTTP ${response.status}: ${result.message}`)
console.log(result.data.charts.map(({ name, entries }) => ({ name, count: entries.length })))
JS
```

采集和总榜规则见[跨项目调用约定](jve-hot-charts-integration.md)。维护进度及提交检查点见 [`PROGRESS.md`](../PROGRESS.md) 的「WDM 热搜榜入库与跨项目查询」一节。
