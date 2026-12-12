# MDO 剧集索引：阶段 A 联调指南

本入口直接使用 WDM 的 `server/index.mjs` 和 `server/file-location.mjs`，不是 `scripts/mdo-pan123-tv-mock.mjs`。它默认关闭；启用后，三条只读路由只监听 `127.0.0.1` 的专用端口，不注册在主 Web 服务。通知、DMIT 和生产启用不属于阶段 A。

## 1. 无真实凭据的复现方式

在 WDM 根目录，用 Node.js 22 和项目现有依赖运行：

```sh
node --test server/mdo-tv-integration.test.mjs
```

测试启动实际 WDM 子进程，以临时 SQLite 文件作为定位索引及独立版本账本，由两个隔离回环上游返回 OpenList 和 123 OpenAPI 的测试数据。测试通过现有文件定位入口触发真实扫描，再用专用 Bearer 调用三条 MDO 接口；不调用 mock 服务，不使用真实云盘、生产数据或凭据。

全套回归：

```sh
node --test server/mdo-tv-snapshot.test.mjs server/mdo-tv-source.test.mjs \
  server/mdo-tv-http.test.mjs server/mdo-tv-integration.test.mjs \
  server/file-location.test.mjs scripts/mdo-pan123-tv-mock.test.mjs
```

## 2. 手动启动及初始化

仅在隔离工作目录配置获准的测试 OpenList 与 123 账号。OpenList 必须有一个启用的 `/123pan`、驱动为 `123 Open` 的挂载，且 `/123pan/tv` 本身不是另一个挂载。准备该测试挂载的 `ClientID` 和 `root_folder_id`（根目录用字符串 `0`）；以下输入只用于计算来源指纹，不要填 `ClientSecret`。`OPENLIST_TOKEN` 使用隔离 OpenList 的令牌，由操作者通过环境注入。

```sh
STATE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/wdm-mdo-index.XXXXXX")"
LEDGER_DIR="$(mktemp -d "${TMPDIR:-/tmp}/wdm-mdo-ledger.XXXXXX")"
export FILE_LOCATION_DB_FILE="$STATE_DIR/file-location.sqlite"
export WDM_MDO_TV_SYNC_LEDGER_FILE="$LEDGER_DIR/version-ledger.sqlite"
export WDM_MDO_TV_SYNC_TOKEN_FILE="$STATE_DIR/mdo-token"
export WDM_MDO_TV_SYNC_ACCOUNT_KEY='isolated-123'
export WDM_MDO_TV_SYNC_PORT=43123

(umask 077; openssl rand -hex 32 > "$WDM_MDO_TV_SYNC_TOKEN_FILE")
printf '隔离 123 挂载 ClientID: '; IFS= read -r TV_CLIENT_ID
printf '隔离 123 挂载 root_folder_id: '; IFS= read -r TV_ROOT_ID
export WDM_MDO_TV_SYNC_SOURCE_SHA256="$(
  node -e 'const {createHash}=require("node:crypto"); process.stdout.write(createHash("sha256").update(JSON.stringify(process.argv.slice(1))).digest("hex"))' \
    "$TV_CLIENT_ID" "$TV_ROOT_ID"
)"
unset TV_CLIENT_ID TV_ROOT_ID

node --input-type=module -e '
  import { initializeTvSnapshotLedger } from "./server/mdo-tv-snapshot.mjs";
  initializeTvSnapshotLedger({
    ledgerFile: process.env.WDM_MDO_TV_SYNC_LEDGER_FILE,
    accountKey: process.env.WDM_MDO_TV_SYNC_ACCOUNT_KEY,
    sourceKey: process.env.WDM_MDO_TV_SYNC_SOURCE_SHA256,
  });
'

NODE_ENV=test PORT=43124 OPENLIST_URL=http://127.0.0.1:5244 \
  OPENLIST_ORIGIN= OPENLIST_HOST= WDM_MDO_TV_SYNC_TEST_123_URL= \
  FILE_LOCATION_REQUIRE_ACCESS=0 WDM_HOT_COLLECT_ENABLED=0 \
  WDM_HOT_DB_PATH="$STATE_DIR/hot.sqlite" \
  PAN123_PLAYBACK_DB_FILE="$STATE_DIR/playback.sqlite" \
  PAN123_PLAYBACK_CACHE_FILE="$STATE_DIR/playback.json" \
  node server/index.mjs
```

上例假设隔离 OpenList 在 `127.0.0.1:5244`。`NODE_ENV=test` 使主服务也只绑回环并关闭热榜调度；上例未替换 123 端点，因此会读取获准账号的真实目录。不要在生产使用上述启动方式。

首次运行在主服务的文件定位页更新索引，或向 `http://127.0.0.1:43124/api/file-location` 发送 `POST` JSON `{"mount":"/123pan","action":"initialize"}`；已有索引改用 `update`。在 `GET /api/file-location?mount=%2F123pan` 查看 `busy/error`，成功后再查专用端口的 `latest`。MDO 令牌不授予主服务管理权限；上例为了本机验收关闭了主服务的文件定位访问校验，不要转发这个主端口。

## 3. 三条路由及样例

接入前缀：`http://127.0.0.1:43123/api/internal/mdo/pan123-tv`；专用 Bearer 从 `WDM_MDO_TV_SYNC_TOKEN_FILE` 对应文件读取，MDO 侧设置 `MDO_WDM_TV_SYNC_TOKEN_FILE`。

| 方法和相对路径 | 脱敏样例与行为 |
| --- | --- |
| `GET /snapshots/latest` | `{"accountKey":"isolated-123","scope":"/123pan/tv/","snapshotVersion":"1","updatedAt":"2026-01-01T00:00:00.000Z","coverage":{"kind":"full"}}` |
| `GET /snapshots/1/items?limit=200` | 响应为 `{snapshotVersion, items, nextCursor}`；继续访问相同版本，传上一页签名游标，直到 `null`。默认 `200`，最大 `500`。 |
| `POST /resolve` | 请求 `{"snapshotVersion":"1","paths":["/123pan/tv/Example/S01E01.mkv"]}`；响应为 `{snapshotVersion, results}`；最多 `100` 路径。 |

分页和解析中的版本、非空字节数和文件 ID 均为十进制字符串。解析结果依次返回 `resolved`、`not_found`、`temporary_failure` 或 `snapshot_mismatch` 之一；只有 `resolved` 带可绑定 ID。`not_found` 仅指在完整目录读完后当前路径未找到，不是旧对象删除证明。整批协议错误形如 `{"code":"SNAPSHOT_EXPIRED"}`；`429` 带 `Retry-After`。

也可在 MDO 根目录用 `node apps/api/src/scripts/wdm-tv-sync-preview.mjs --base-url http://127.0.0.1:43123 --account-key isolated-123 --path '<快照中的文件路径>'` 预览；令牌文件同上。该预览单请求超时三秒，针对较慢上游或多个不同父目录，先用少量样本验证，正式消费者的重试和超时另验。

## 4. 发布、覆盖及恢复

- 在定位索引提交事务中发布 TV 快照。TV 内对象证据来自同一条 123 OpenAPI v2 目录记录，旧记录的空 ID 不用实时路径倒填。普通挂载继续使用原 OpenList 路径；嵌套挂载不纳入 TV 授权。上游一次扫描不是云盘跨目录全局事务；覆盖字段只声明本次成功核验的范围。
- 解析按父目录复用完整游标分页；单页最多 100 项，单目录最多 1,000 页，超限或协议不完整时失败，不报告空目录。当前启用共享 123 请求节流；批量涉及多目录时可能较慢。
- 最新成功快照常驻，旧快照正常情况下自被替换起至少保留 72 小时。停止 WDM 再恢复定位 SQLite 备份，保留独立版本账本的最新状态；不可将账本作为索引备份的一部分一起回滚。账本与账号代号、来源指纹绑定，只允许首次显式初始化，账本丢失或来源不匹配时不可重建同一来源的计数器来绕过停发。
- 恢复旧索引且账本领先时，`latest` 返回 `503`，固定版本暂不可读可返回 `410`；对同一来源完成一次成功重扫后发出更高版本。如果账本缺失或无法核验，继续停发。两份库同时回滚不在恢复保证内。

本指南的自动化证据使用测试数据；没有使用获准的真实云盘样本实测，也未连接生产、改动 DMIT 或启用通知。

## 5. W1 真实样本验收准备

先确认获准的隔离 123 账号、OpenList `/123pan` 映射根与可遍历的目录范围。MDO 的 12 条既有样本白名单可作选样参考，但不自动授权本次 WDM 扫描。§2 的 `initialize` 与 `update` 会扫描挂载范围，`resolve` 也会完整枚举目标的父目录；若只获准访问单个文件或部分目录，不要对原挂载运行上述命令。应使用只包含获准范围的隔离挂载，保持相对 `tv/` 结构；不能隔离时，先约定受限扫描方式。

保留独立令牌、SQLite 和账本，关闭通知。验收至少包括一条普通文件、一条位于父目录第二页的文件，以及一组跨父目录批量解析。使用同一固定版本完成翻页与解析；核对覆盖声明与实际扫描一致，检查 `fileId`、字节数保持十进制字符串且未被取整。如实登记缺失的样本场景，禁止为制造场景增删、移动、改名或试播真实文件。

交回脱敏记录：已批准范围、版本、覆盖类型、页数与样本数、解析状态计数、同父和跨父批次耗时、限流或失败情况。不要归档原始令牌、完整路径清单、播放链接或未经批准的文件 ID。当前尚未取得本轮 WDM 测试账号与目录范围批准，未执行真实读取。

## 6. W2 通知回环联调

默认关闭。先按 §2 配好隔离只读索引，再为本地联调进程显式设置：

| 配置 | 说明 |
| --- | --- |
| `WDM_MDO_TV_NOTIFY_URL` | MDO 回环接收地址，例如 `http://127.0.0.1:43125/api/internal/wdm/pan123-tv/index-updated`。不填公网地址、查询参数或凭据。 |
| `WDM_MDO_TV_NOTIFY_TOKEN_FILE` | 通知专用 Bearer 文件，内容与 MDO 侧 `MDO_WDM_TV_NOTIFY_TOKEN_FILE` 一致，且与拉取令牌不同。 |

取消通知配置并重启隔离 WDM 即可关闭；配置无效时不发送。已提交索引及三条只读接口不受通知失败影响。发送走回环，不跟随重定向，不回退到跨云直连。

MDO 设置 `MDO_WDM_TV_OBSERVE_ENABLED=1` 后才启动观察运行时。配置 `MDO_WDM_TV_ACCOUNT_KEY`、回环 `MDO_WDM_TV_BASE_URL` 和拉取令牌文件；同时配置 `MDO_WDM_TV_NOTIFY_PORT` 和通知令牌文件时，才启动独立回环接收端，不在主 API 路由公开。最高通知版本持久化后返回 `204`，同版或旧版请求同样返回 `204`，但不再次触发观察；存储失败返回 `503 INTENT_STORE_UNAVAILABLE`。启动立即拉取，通知成功后唤醒同一串行观察器，无通知时每轮完成后默认间隔 30 分钟。`204` 不代表已观察或已入库。隔离验收证据见 [MDO 交接文档 §14–§15](../../moive-database-op/docs/WDM-123PAN-TV-SYNC.md#14-mdo-w2-接收回执与回环联调)。

请求使用 `POST`、`Authorization: Bearer <通知专用令牌>` 和 `Content-Type: application/json`；正文仅三个字段：

```json
{"scope":"/123pan/tv/","snapshotVersion":"1","updatedAt":"2026-01-01T00:00:00.000Z"}
```

每次尝试最多 2 秒；`429`、`5xx`、超时或指定临时网络错误最多再试两次，分别等待 250 毫秒和 1 秒。重试使用同一正文；一个版本发送中最多保留一个最高待发版本。没有重启补发，漏通知由 MDO 轮询兜底。通知不代表 MDO 已拉取或已入库。

隔离复现：在 WDM 根目录执行 `node --test server/mdo-tv-notify.test.mjs`。MDO 通知与轮询已通过隔离验收。W3 仍须等 W1 完成并确认联调窗口；不使用本地示例启用生产。

## 7. W3 双向验收准备

按 MDO 交接 §22，本次在实际部署机做同机双向回环验收，不经过 DMIT，不增加公网监听。该裁决不改变其他跨云链路的中转规则。以下是验收顺序，不是执行授权。

1. **先验拉取（MDO → WDM）。** 保持 WDM 通知关闭。记录 MDO 经 WDM 回环入口读取 `latest`、固定版本翻页与小批量解析的状态、版本和耗时，确认观察版本一致。隔离入口不可用时不回退其他端点，也不推进观察版本。
2. **再验通知（WDM → MDO）。** 用隔离索引发布新版本，记录提交后通知结果、MDO 意图版本和自动观察版本。对隔离接收端重放同版与旧版提示，确认不重复触发、不回退；`204` 与观察成功分别记录。
3. **验证漏发与恢复。** 关闭 WDM 发端，令隔离索引再发布一个版本。验证 MDO 由轮询发现并保存观察结果，记录实际间隔；用隔离入口暂不可用验证不推进和恢复后补拉。验收失败或结束后关闭通知并停止隔离进程。

回执记录各方向结论、版本、状态、耗时及恢复结果，不写令牌、原始路径或播放链接。只记为同机 W3 验收，不记作跨云验收或生产启用。

### W3 开窗确认（交接 §22）

MDO 已接收 W1 完整通过的证据，无需另约窗口重验。W3 窗口内使用 `wdm-mdo`、原 `tv` 根及 §18 获准的三个父目录重新发布隔离快照。WDM 使用新的私有 SQLite 和账本，MDO 使用配套的隔离意图与观察状态；不混用 W1 的版本 `1` 或既有消费状态，窗口内重启保持本次账本与范围。

不要求 `03:00` 准点启动；实际开始以交接 §22 为准。原批准窗口 `2026-12-10 03:00–04:30` 内须留足默认 30 分钟轮询及其他验收和收尾时间，不足另约，不自动启动或顺延。双方开窗前一次确认：

- 实际部署端的 WDM 受限入口及依赖可用，双方独立状态目录和数据存储不指向生产；记录值守及停用责任。开发机离线检查不替代部署端确认。
- 两个隔离进程共享可互通的回环网络命名空间；同宿主机不等于回环可达。分别实查端口可用，WDM 快照候选 `127.0.0.1:43123`，MDO 通知候选 `127.0.0.1:43125`；不增加转发端口。
- 账号代号一致，拉取和通知分别使用不同的专用 Bearer，存放在受限文件，不写入文档。MDO 意图和观察使用隔离 MySQL；季集业务应用另验，不阻塞本次只读链路。

窗口内 WDM 仅启动 §8 的独立入口。基线启动时须移除两项通知环境变量；随后停止该实例，使用同一状态和配置带通知变量重启，启动自带扫描，无须再发一次 `SIGHUP`。确认通知与自动观察后，再以同一状态、移除通知变量重启发布下一版本。观察漏发补拉时不重启 MDO、不手工唤醒观察器。不可用演练只影响本次 WDM 隔离入口。收尾停止两个隔离进程并核对无残留监听；不改主服务。

## 8. W1 受限扫描

负责人已批准最小受限改造。仅在实际只读账号、根和父目录获批后启动独立进程，不使用 §2 的全量初始化，也不修改主 WDM 服务。配置文件绝对路径通过 `--config` 传入；以下仅为结构示例，不代表授权：

```json
{
  "accountKey": "wdm-tv-joint-01",
  "rootFolderId": "123",
  "rootIsTv": false,
  "allowedParents": ["/123pan/tv/ApprovedA", "/123pan/tv/ApprovedB"],
  "stateDir": "/absolute/private/w1-state",
  "credentialsFile": "/absolute/private/123-readonly.json",
  "pullTokenFile": "/absolute/private/w1-pull-token",
  "port": 43123
}
```

凭据 JSON 仅在本机提供 `clientID`、`clientSecret`；拉取令牌另放文件。首次用专用空状态目录，保持目录私有；每个状态目录仅运行一个进程，不能指向正式库。复用该状态时，账号、123 应用、根和父目录清单不能改变；改范围需另开状态和账号标识，避免混淆快照版本。

`rootIsTv` 默认 `false`，表示实际 ID 指向 `tv` 的上一级。如果实际 ID 已经指向 `tv`，设置 `true`，直接映射到逻辑 `/123pan/tv`，不会枚举上一级。两种映射模式不共用状态。当前批准的 `wdm-mdo` 使用 `rootFolderId: "39667367"` 和 `rootIsTv: true`；父目录清单以交接 §18 最新批准为准。任一批准目录无法精确定位时，本轮不发布快照，不替换为近似名称，也不自行缩减范围。

```sh
node server/mdo-tv-restricted.mjs --config /absolute/private/w1.json
node --test server/mdo-tv-restricted.test.mjs
```

实际入口启动后刷新一次，`kill -HUP <pid>` 触发同范围重刷；只监听 `127.0.0.1`。沿用 §3 的三条接口。祖先目录只为定位而枚举；仅直属文件入快照，不递归子目录。非空覆盖使用 `partial.paths` 和空 `prefixes`，无可报告路径时用 `unknown`。刷新失败时保留旧版；首次无可读快照时按既有 `503` 契约处理。

W1 启动时保持 §6 两个通知环境变量均未设置。只有批准范围实际验收通过（包括符合有限通过条件）且窗口确认后，才进入 W3；届时可用相同状态目录和 §6 的通知变量重启独立入口，不改主 WDM 服务。若获准范围没有真实第二页视频，且真实普通文件、固定版本分页、跨父目录解析均通过，可记「有限通过」，注明「真实父目录第二页未验」，真实长目录留作上线前补验；不得用隔离模拟冒充真实结果。
