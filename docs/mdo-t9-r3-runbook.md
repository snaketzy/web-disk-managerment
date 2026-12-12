# T-9 R3：WDM 回环实例、DMIT 验证与切版

本手册交付构件、候选端点和启停命令，不授权部署或真实写入。第 2 次通过并另行批准 R3 后才可在 Vultr 执行实机验收。只使用新隔离目录、专用账本及本轮令牌，不复用第 1 或第 2 次的运行资源。

## 构件

按表原相对路径复制至本轮校验过的 WDM 源码目录，只取九份运行文件，不打包整棵工作树、`.env`、凭据或依赖目录。Vultr 需要 Linux、Node 24（含 `node:sqlite`）、OpenSSH；DMIT 需要 `/usr/bin/python3` 和 `/usr/bin/timeout`；无 npm 运行依赖。启动器不导入 `server/index.mjs`，只调用只读快照协议和既有 STRM 任务／产物服务，不启主 Web、扫描、通知或静态服务。

| 相对路径 | SHA-256 |
| --- | --- |
| `scripts/mdo-t9-r3-wdm.mjs` | `73b80fe57cb36a0c0f676df1b5bae0e0c8b9a47fd33b85b1a54ff94955700070` |
| `scripts/mdo-t9-r3-verifier.mjs` | `1271e677096da029ed1c2221a9eb163e37369c219c48a296500987614d4f47a3` |
| `scripts/mdo-t9-r3-dmit-probe.py` | `99aff98bb0260a2a67b5cb7e956049144a6e86abf50324c49b8218e4c38d5d95` |
| `scripts/mdo-t9-r2-run.mjs` | `85ae52eec20bed554fddebfbc7f887db8259192ee49ddf17e25703b149ef735b` |
| `scripts/mdo-t9-r2-policy.mjs` | `d7a61c78591ea062a1d1fa0b087badd4acf3b476437562cc8ac338a361554a5c` |
| `scripts/mdo-pan123-tv-mock.mjs` | `6ffc74a854a0f5a33e3a3b821d793cf705569ba1f15a010391c80992d9f907f7` |
| `server/mdo-strm-http.mjs` | `caa27949876fc9711356bc5708f120ee0090734996a3b41c2989d68940e3265b` |
| `server/mdo-strm-jobs.mjs` | `8c95e1d4e5ad326560eccc124eadc26f06c0f937043bab2bab760c3f6b2a1c2c` |
| `server/mdo-strm-artifact.mjs` | `a34b608365c2111f31478a2f0a8a5068837614c93739e551d35d198d83251516` |

| WDM 实例 | 本轮候选端点 | 运行身份 |
| --- | --- | --- |
| 单条固定快照 | `http://127.0.0.1:43132/api/internal/mdo/pan123-tv`，仅 latest、items、resolve | Vultr `wdm-t9`，`994:992` |
| 私有 STRM 任务 | `http://127.0.0.1:43129/api/internal/mdo/strm/v1/jobs/<jobId>`，仅 PUT、GET | 同上；与快照分离进程、分离令牌 |
| 源验证器 | 无 TCP；`$ROOT/verify.sock`（任务）及 `$CONTROL/recheck.sock`（值守复验） | Vultr 受信 root，独立于 WDM/MDO 回环命名空间 |

正式前由值守在同一个仅回环的网络命名空间内运行 WDM 与 MDO，核对命名空间不是宿主，`ip -br link` 只见 `lo`、`ip -4 route show table all` 和 `ip -6 route show table all` 无默认路由、候选端口均空闲，不发布至宿主。必须先验构件摘要、Node 24 和运行身份，再启动。宿主另行复查候选端口无监听。

## 输入与开关

`ROOT` 为专用规范绝对路径，属主 `994:992`、`0700`。固定版与独立审批分别交 `snapshot.json` 和 `approval.json`，另交 `snapshot.token` 与 `strm.token`，均为该身份所有、独立单链接 `0600` 文件，两令牌不得同值。审批字段沿用 MDO 契约，系列与单集为数字 `25/1043`；启动器同时核对摘要、账号、单条 ID 与精确目标。`state/` 和 `artifacts/` 为空、同设备、`0700`；待 R3-04 核对实际路径不与生产、挂载或扫描根重叠。启动器不原地重启非空实例；异常停机保留对账材料，不清空后擅自重跑。

正式前的目录复查：`realpath "$ROOT"` 必须为本轮核准路径；`stat -c '%a %u:%g %d' "$ROOT" "$ROOT/state" "$ROOT/artifacts"` 核对 `0700`、`994:992`、同设备；`findmnt -T "$ROOT/artifacts"` 与生产根、扫描根及挂载清单逐一比对。`find "$ROOT/state" "$ROOT/artifacts" -mindepth 1 -print` 必须无输出。进窗后初始化会创建 `jobs.sqlite` 与 `.t9-stage`；空基线只在首次启动前认定，不能删产物后重新开跑。

本轮 STRM 使用 Jerry 已确认的隔离验签：`playback-origin` 固定为保留域 `https://r3-offline.invalid`，`playback-signing-key` 为本轮独立材料，都为单链接 `0600`。不发布或请求该域名，也不启用或改动现有播放入口。`verify.sock` 属主为 `994:992`、`0600`，只接受 `POST /r3/verify` 的单字段 `fileId`，只能使用批准 ID 且限一次；不成功即退出验收，拒绝第二次任务核验。`CONTROL` 为 root 所有的 `0700` 独立目录，`recheck.sock` 为 root `0600`，只接受空对象；首次成功且切版对账后由值守主动触发一次。复验确认相同 File ID 的源仍可读，不代表 STRM 可播放。

验证器复用 Vultr 的受信官方解析，从已配对 E13 取地址；严格校验 `KNOWN`（已核验的 DMIT 主机密钥文件，root 单链接 `0600`），只用 Vultr 既有 DMIT 专用 SSH 身份。签名地址只经 SSH 标准输入；DMIT 每次仅发 `bytes=0-0`，校验证书、`206`、与固定大小一致的 `Content-Range` 和 1 字节正文，无跳转、无重试、无落盘。两次最多各一次官方解析和 CDN Range；须在 R3 申请写明，不复用 R2 授权。DMIT 不可用即失败，没有 Vultr 直连或其它出口。历史 R2 CLI 的直连模式已移除，保留无上游冒烟和供验证器调用的官方解析。

## 启停步骤

`NODE` 为已核验的 Node 24 绝对路径，`CODE` 为九份源码的顶层目录。值守先在 **Vultr 受信宿主网络** 启动验证器，由宿主监管 shell 记录 PID。`ROOT` 必须和隔离命名空间共享同一个文件系统路径，不使用会遮盖它的绑定挂载。此步只读固定证据并创建 Unix socket，收到已批准 ID 后才访问上游。

```bash
env -i "$NODE" "$CODE/scripts/mdo-t9-r3-verifier.mjs" \
  --approved-r3 "$ROOT" "$CONTROL" "$KNOWN" &
verifier_pid=$!
# 看到 T9_R3_VERIFIER_READY dmit-only=1，再启动隔离进程。
```

下列进程在值守已建好的获批回环命名空间中启动；用同一监管 shell 跟踪两个 PID。准备好停用命令后再启动，接到中止即先停止 MDO 派发。

```bash
run_wdm() {
  exec setpriv --reuid=994 --regid=992 --clear-groups --no-new-privs \
    --bounding-set=-all --inh-caps=-all --ambient-caps=-all \
    /usr/bin/env -i "$NODE" "$CODE/scripts/mdo-t9-r3-wdm.mjs" "$1" --approved-r3 "$ROOT"
}
(run_wdm snapshot) & snapshot_pid=$!
# 等 T9_R3_READY role=snapshot；用私有令牌从同命名空间确认 fixed latest/items。
(run_wdm strm) & strm_pid=$!
# 等 T9_R3_READY role=strm；用私有令牌做 GET，确认不存在的任务返回 404。
# 两实例均就绪后，MDO 才可打开派发。
```

切版与复验：MDO 先证明版 `1` 已达 `1/1/1`；WDM 记录精确产物的设备号、inode、摘要。只向 **快照 PID** 发送 `kill -USR2 "$snapshot_pid"`，确认 `T9_R3_CUTOVER version=2`。启动器拒绝在私有产物不存在时切版，并只成功切一次。版 `2` 固定将 `-r3-moved` 插到文件扩展名前，保持账号、ID、大小、目标不动；旧固定页不被覆盖，不改动真实网盘。MDO 只认可该同 ID 路径变体作为已核验移动，再次查绑定、任务、关联都不增长。WDM 核对原产物设备号、inode、摘要不变，再由宿主值守运行一次：

```bash
env -i "$NODE" "$CODE/scripts/mdo-t9-r3-verifier.mjs" --recheck "$CONTROL"
```

首版任务完成且暂存清理后、切版前，以 WDM UID 执行下方离线验签；切版对账后、第二次源验证前再验一次。完整内容或 HMAC 不符即停止。验签器从本地仓库经 SSH 标准输入交付，不改变已验九份远端构件：

```bash
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes root@45.32.56.92 \
  'exec setpriv --reuid=994 --regid=992 --clear-groups --no-new-privs --bounding-set=-all --inh-caps=-all --ambient-caps=-all /usr/bin/env -i /usr/bin/python3 -B - verify-artifact /var/tmp/wdm-t9-r3-prep.KI275ZH1/wdm' \
  < scripts/mdo-t9-r3-offline-signing.py
```

退出：先停 MDO 派发，再按下列顺序停 WDM，随后在宿主发送 `kill -TERM "$verifier_pid"` 并等待它与 SSH 结束、撤销本轮权限（含删除本轮签名密钥），最后停 MDO 专用库。没有 `READY`、端点不符、检查失败或超时均不启 MDO 派发；对已启动的角色仍执行退出。值守监控每个 `wait`；退出卡住则在预定停机时限内结束本轮进程组，独立复查，不自动重启。

```bash
kill -TERM "$strm_pid"
wait "$strm_pid"
kill -TERM "$snapshot_pid"
wait "$snapshot_pid"
ss -H -ltn '( sport = :43129 or sport = :43132 )'
```

复查：端口无监听，`verify.sock`、`recheck.sock` 均不再存在，验证器、DMIT 限时探针和 MDO 专用库已停止，命名空间及试跑进程归零；不公开或自动删除私有产物和账本。只交接执行件摘要、端点、身份、启停状态及脱敏结果，不记录令牌、签名地址、真实 ID 或正文。

## 本地证据

`node --test scripts/mdo-t9-r3-wdm.test.mjs scripts/mdo-t9-r2-policy.test.mjs scripts/mdo-pan123-tv-mock.test.mjs` **31/31**；`python3 -B scripts/mdo-t9-r3-dmit-probe.test.py` **5/5**。使用合成清单、令牌和假 DMIT：双回环启停、断链无重试或回退、无产物时拒绝切版、生成后仅切一次、同个 STRM 的 inode 和内容不变、改路径后只允许一次受控复验。Python 用假连接核对 TLS 主机名、精确一字节校验和跳转拒绝。未上 Vultr/DMIT 或访问真实上游。

**双端合成更新（MDO §6.81）：** `scripts/mdo-t9-r3-joint.test.mjs` **1/1**。实际 WDM 双回环进程、MDO 入口和全新 MySQL 5.7.44 一起执行 `seed → dispatch → resume → move`；版 `2` 不新增任务、产物或关联，设备号、inode、SHA-256 一致。联合验收与独立清理均通过，无真实上游访问。复跑须使用全新仅回环 Linux/MySQL 隔离库，按 MDO §6.78.1 设置五个 `MDO_T9_SPLIT_*` 变量，另以 `MDO_T9_JOINT_ROOT` 指定含已安装依赖的 MDO 绝对目录，再执行 `node --test scripts/mdo-t9-r3-joint.test.mjs`；不得使用正式或历史库。正式目录、凭据、排期及批准仍待确认。

## Vultr 窗前暂存（MDO §6.83）

本轮专用目录为 `/var/tmp/wdm-t9-r3-prep.KI275ZH1`；父目录为 root 所有 `0711`。`CODE` 对应 `code/`，`ROOT` 对应 `wdm/`，`CONTROL` 对应 `control/`，`KNOWN` 为 `control/dmit-known_hosts`。九份源码实机摘要一致，Node `v24.22.1` 可由 `994:992` 运行；`wdm/state/` 和 `wdm/artifacts/` 是同一 ext4 设备上的空 `0700` 目录，无嵌套挂载，位于已知生产／扫描目录之外。候选端口无监听，临时网络命名空间只启 `lo`、无双栈默认路由，检查后随进程退出；正式值守仍须在正式隔离实例上重验。

MDO 的 `995:993` 私有交接为同根下 `mdo-handoff/`：`snapshot-v1.json`、`snapshot-v2.json`、`snapshot.token` 和 `strm.token`，均为单链接 `0600`。两枚令牌随机、用途分离，WDM 与 MDO 仅各读自己目录下的副本。WDM `approval.json` 只是首版原有独立配对的私有副本，不是本轮执行授权；新独立配对和版 `2` 审批清单由 MDO 负责，WDM 未代签。末窗清理：先停 MDO 派发和 WDM 实例，再由值守删除 `wdm/` 与 `mdo-handoff/` 内各自两枚试跑令牌，MDO 同步删除其另存副本；确认 socket 和专用 SSH 子进程消失，保留私有账本和产物。不得撤销生产凭据或修改长期 SSH 授权。

隔离签名材料已就绪（MDO §6.86）：以 `994:992` 在 Vultr 私有目录制备，独立 Node 与 Python 离线计算一致，输出 `R3_OFFLINE_SIGNING_PREP_PASS`。实机独立检查两文件为 `0600`、单链接、MDO UID 不可读，状态和产物仍为空，端口与 socket 无残留。`scripts/mdo-t9-r3-offline-signing.py` SHA-256 为 `f3f137cc391d0832b3ef3b6a1aa19e15e6b6845b0303650fbb3962b44549bd59`。本地合成产物验签和篡改拒绝都通过。未使用生产配置或 OpenList 管理令牌。

MDO §6.84 已确认实机构件及空目录；实际 SQL 空基线在获批启库后核验。当前仍等 MDO 回填两版配对、次版独立清单及共同值守时段，再合并申请第五窗。未启动正式服务、未创建实际 STRM、未连官方 123 API 或 CDN，仍为 4/5。
