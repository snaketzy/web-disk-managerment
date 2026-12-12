# T-9 只读联调：历史 Vultr 直连与现行 DMIT 出口

**现行硬约束（MDO 交接稿 §6.77）：Vultr 禁止直连 123 CDN。** Vultr 只可经受信接入调用 123 官方 API 解析；CDN 的 DNS、TCP、TLS 和 HTTP 请求均在已核验的 DMIT 上执行。DMIT 不可用即停止，不回退，不落盘。旧的 `--run-approved-window` 和 `--run-approved-1mib` 直连 CLI 已从当前源码移除，历史构件不得运行；`--smoke-no-upstream` 不接触真实上游，仍可用于隔离验证，当前构件摘要见 [R3 手册](mdo-t9-r3-runbook.md)。

只针对已配对的《繁花》E13（`T9-R2-01`）。本文件不是上机或真实访问授权。无上游冒烟与真正的 30 分钟窗口分开，不做生产变更，不启动 MySQL、WDM Web 或 MDO 派发。窗口开始后失败也计一次；不重试、不换样本。按 MDO 交接稿 §6.67，本轮 Jerry 已预授权官方解析返回的唯一合规完整主机，WDM 值守核对并原样输入，脚本校验不变，无需再次向 Jerry 确认。

## 历史执行件和出口

| 文件 | SHA-256 |
| --- | --- |
| `scripts/mdo-t9-r2-policy.mjs` | `d7a61c78591ea062a1d1fa0b087badd4acf3b476437562cc8ac338a361554a5c` |
| `scripts/mdo-t9-r2-run.mjs` | `d8b3ade7988a3761039c98f430df4e6332e82ac17d2f410d933f75eb6285989d` |

依赖：Vultr Linux、Node 24、systemd、util-linux `unshare`/`setpriv`/`lsns`、iproute2 `ip`/`ss`；无 npm 依赖。运行参数为 `--smoke-no-upstream`、`--run-approved-window`（1 字节）或 `--run-approved-1mib`（首 1 MiB，须单独批准），不能传 ID、URL 或代理地址。受信 WDM 代理使用 root，是为了读原记录和现有 `0600` WDM 配置；实际探针用 `wdm-t9`（`994:992`），无附加组和能力、`no-new-privs`。探针只见 `0600` Unix socket，只有 `lo`、无双栈默认路由，不监听宿主 TCP。代理没有 TCP 监听，不提供 CONNECT、升级或通用转发。

| 顺序 | 允许的实际访问 |
| --- | --- |
| 1. Jerry 已批准窗口，输入 `RESOLVE T9-R2-01` | 只读三份私有证据，核对独立审批摘要、账号和唯一 E13；受信进程通过 Vultr `127.0.0.1:5244` 的既有 OpenList 挂载接口读取凭据，校验 `/123pan` 唯一且来源指纹匹配。不打印、不导出，不交给探针。 |
| 2. 官方解析 | 仅 `https://open-api.123pan.com` 的 `POST /api/v1/access_token` 和 `GET /api/v1/direct-link/url`，后者只带已配对 ID、只解析一次。无目录扫描、不跟跳转。 |
| 3. 核对精确主机 | SSH 私有终端只显示返回的完整 HTTPS 主机，不显示 URL。本轮由 WDM 值守按 §6.67 输入完全相同的主机名；此前不查 CDN DNS、不连 CDN，不允许后缀通配。 |
| 4. 单次下载 | 受信代理只对该 HTTPS URL 发一次 `Range: bytes=0-0`，不转发 API 授权头、无跳转或重试。若既有 WDM 配置含 CDN 签名密钥，则在内存按现有规则签名。仅 `206`、`Content-Range: bytes 0-0/<固定版大小>`、正文恰好 1 字节通过。只回报状态，不存 URL 或正文。 |

历史直连执行件使用系统 DNS 的 A 记录，拒绝非公开 IPv4，并以原始主机名验证证书；未设置宿主防火墙过滤。此直连做法已停用，不得将旧构件用作现行真实出口。

## 上机前与无上游冒烟

获得上机冒烟批准后，WDM 值守用私有 SSH 终端执行。先用 `id wdm-t9`、`ps -U 994 -o pid,comm`、`ss -lnt` 和 `lsns -t net` 记录基线；UID 994 必须空闲，`/run/wdm-t9-r2`、`/run/wdm-t9-r2-code` 与 `wdm-t9-r2.service` 不得存在。确认 `node --version` 为 Node 24，`command -v node` 给出的绝对路径可由 `994:992` 通过 `setpriv` 执行；不使用 `/root` 下的 Node。对照交接记录，只查三份私有证据的位置和权限，不打印内容。

从值守核验过的暂存点上传上述两份源码，使用 `mkdir -m 0700 /run/wdm-t9-r2-code` 后以 `install -o root -g root -m 0600` 各复制一份。用 `sha256sum /run/wdm-t9-r2-code/*.mjs` 与上表逐一核对。以下命令在 **Vultr root 的私有交互终端**运行；先把 `NODE` 设为上述已核验路径：

```bash
NODE="$(command -v node)"
systemd-run --pty --collect --unit=wdm-t9-r2 \
  -p RuntimeDirectory=wdm-t9-r2 -p RuntimeDirectoryMode=0711 \
  -p RuntimeMaxSec=12min -p TimeoutStopSec=5s -p KillMode=control-group \
  -p UMask=0077 -p PrivateNetwork=yes \
  /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin RUNTIME_DIRECTORY=/run/wdm-t9-r2 \
  "$NODE" /run/wdm-t9-r2-code/mdo-t9-r2-run.mjs --smoke-no-upstream
```

该模式不打开配置或证据，不使用 DNS，不访问 OpenList 或 123。成功应见 `T9_R2_PROBE isolated=1 net:[...]` 和 `T9_R2_SMOKE_PASS no-upstream=1 socket=removed`。在第二个 SSH 会话执行退出复查（源码可等候值守短时保留，正式窗口前须再校验摘要）。失败则无窗，不拿正式窗口调试。

## 现行正式窗口与退出

第 4 个窗口已验证 Vultr 用既有专用 SSH 身份和已核验的主机密钥接入 DMIT，再由 DMIT 对同一精确 CDN 主机发一次获批的 Range（MDO §6.76）；临时地址通过 SSH 标准输入交接，不落盘，不传 API 授权头，不跟跳转或重试。该次授权不进入后续 R3；R3 专用验证器已完成本地验证，实盘仍须独立批准。无获批的 DMIT 执行件、身份核验失败或出口不可用均不开窗，不启动历史直连构件。

旧构件无上游冒烟退出时程序回收 socket，systemd 回收运行目录和整个进程组。要主动中止冒烟或主终端断开，由第二个独立 SSH 会话执行：

```bash
systemctl stop wdm-t9-r2.service
systemctl is-active wdm-t9-r2.service
test ! -e /run/wdm-t9-r2
ps -U 994 -o pid,comm
lsns -t net -o NS,PID,NPROCS
ss -lnt
```

复查要求：unit 已停或已回收、运行目录与 socket 不存在、UID 994 无进程、输出中记录的探针网络命名空间消失、宿主监听与基线一致。没有新增防火墙或出站权限需要恢复；终止代理即终止本轮本地操作许可和进程内凭据副本。未实现 123 服务端令牌作废，官方短期 token 按原有效期到期；不撤销长期生产凭据。若窗口审批要求服务端主动作废，须先有受支持的撤销方式，否则不开窗。最后确认是本轮源码目录后仅移除两份源码并 `rmdir /run/wdm-t9-r2-code`，不碰 E13 证据和生产配置。若发现残留，保留脱敏证据并报告，不标记通过。

回填 MDO：窗口起止/时区、源码摘要核验、是否只解析一次、完整主机核对、DNS/TCP/TLS 结果、Range 操作次数及通过状态、退出独立复查；失败只报阶段和原因类别。不要保存私有终端的完整输出或签名 URL。§6.63 为旧构件无上游冒烟；§6.72、§6.73 为实际窗口，均未验收读取。§6.73 的 1 MiB 构件是上表版本，本地 14/14，真实结果为 DNS/TCP 成功、TLS 8 秒内未完成、无 HTTP 响应、独立清理通过。暂存已移除，不授权再次启动。
