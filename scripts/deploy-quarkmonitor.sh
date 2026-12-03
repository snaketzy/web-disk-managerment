#!/usr/bin/env bash
# 部署夸克网盘价格监控到阿里云 139.196.121.33（与 115pan-monitor / 123pan-monitor 同款：systemd + DirectMail 邮件）
#
# 内容：上传脚本 → 复用 123 依赖与 SMTP 凭据 → 安装 systemd 单元 → 启用 timer → 立即试跑
# 说明：SSH 密码在运行时从 .env 按 `ip=` 分组读取，脚本内不含明文，也不打印密码。
#
# 用法:
#   bash scripts/deploy-quarkmonitor.sh            # 部署并启用 timer
#   bash scripts/deploy-quarkmonitor.sh state      # 查看远端状态文件
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT/.env"
SCRIPTS="$ROOT/scripts"

HOST_IP="139.196.121.33"
REMOTE_DIR="/opt/quarkpan-monitor"
ETC_DIR="/etc/quarkpan-monitor"
SVC="quarkpan-monitor"

ACTION="${1:-deploy}"

die() { echo "✗ $*" >&2; exit 1; }

[[ -f "$ENV_FILE" ]] || die "找不到 $ENV_FILE"
if [[ "$ACTION" == deploy ]]; then
  [[ -f "$SCRIPTS/$SVC.mjs" && -f "$SCRIPTS/$SVC.service" && -f "$SCRIPTS/$SVC.timer" ]] \
    || die "缺少 $SVC.{mjs,service,timer}"
fi

pw_for() {
  awk -v want="$1" '
    /^ip=/ { cur = substr($0, 4); next }
    /^password=/ && cur == want { print substr($0, 10); exit }
  ' "$ENV_FILE"
}

HOST_PW="$(pw_for "$HOST_IP")"
[[ -n "$HOST_PW" ]] || die ".env 未找到 $HOST_IP 的密码"

ASKPASS="$(mktemp -t wdm-askpass)"
trap 'rm -f "$ASKPASS"' EXIT
chmod 700 "$ASKPASS"
cat >"$ASKPASS" <<EOF
#!/usr/bin/env bash
case "\$1" in
  *$HOST_IP*) printf '%s\n' "$HOST_PW" ;;
  *) printf '\n' ;;
esac
EOF

export SSH_ASKPASS="$ASKPASS" SSH_ASKPASS_REQUIRE=force
SSH_OPTS=(-o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null
          -o ConnectTimeout=20 -o PreferredAuthentications=password
          -o PubkeyAuthentication=no -o LogLevel=ERROR -o ServerAliveInterval=15
          -o NumberOfPasswordPrompts=1)

ssh_do() { ssh "${SSH_OPTS[@]}" "root@$HOST_IP" "$@"; }

if [[ "$ACTION" == state ]]; then
  echo "==> 状态文件 (${SVC})"
  ssh_do "cat /var/lib/${SVC}/status.json 2>/dev/null || echo '(尚无状态文件)'"
  exit 0
fi

echo "==> 1/3 上传脚本与 systemd 单元"
ssh_do 'mkdir -p /tmp/wdm-quarkmonitor'
for f in "$SVC.mjs" "$SVC.service" "$SVC.timer"; do
  ssh_do "cat > /tmp/wdm-quarkmonitor/$f" < "$SCRIPTS/$f"
done

echo "==> 2/3 安装到 $REMOTE_DIR 与 systemd"
ssh_do 'bash -s' <<REMOTE
set -e
mkdir -p "${REMOTE_DIR}" "${ETC_DIR}"

# 脚本本体
install -m 0644 "/tmp/wdm-quarkmonitor/${SVC}.mjs" "${REMOTE_DIR}/${SVC}.mjs"

# 依赖：优先复用 123pan-monitor 已装的 node_modules，避免重复下载
if [ -d /opt/123pan-monitor/node_modules ]; then
  rm -rf "${REMOTE_DIR}/node_modules"
  ln -s /opt/123pan-monitor/node_modules "${REMOTE_DIR}/node_modules"
  echo "deps: 复用 /opt/123pan-monitor/node_modules"
else
  if [ ! -f "${REMOTE_DIR}/package.json" ]; then
    cat > "${REMOTE_DIR}/package.json" <<'JSON'
{
  "name": "quarkpan-monitor",
  "private": true,
  "type": "module",
  "dependencies": {
    "nodemailer": "^6.9.0",
    "playwright-core": "^1.40.0"
  }
}
JSON
  fi
  (cd "${REMOTE_DIR}" && npm install --omit=dev --no-audit --no-fund 2>&1 | tail -3)
fi

# SMTP 凭据：复用 123 监控已写入的密码
if [ -f /etc/123pan-monitor/smtp-password ]; then
  install -m 0600 /etc/123pan-monitor/smtp-password "${ETC_DIR}/smtp-password"
  echo "cred: 复用 /etc/123pan-monitor/smtp-password"
else
  echo "cred: 警告——未找到 /etc/123pan-monitor/smtp-password，需手动写入 ${ETC_DIR}/smtp-password" >&2
fi

# systemd 单元
install -m 0644 "/tmp/wdm-quarkmonitor/${SVC}.service" "/etc/systemd/system/${SVC}.service"
install -m 0644 "/tmp/wdm-quarkmonitor/${SVC}.timer" "/etc/systemd/system/${SVC}.timer"
systemctl daemon-reload
systemd-analyze verify "/etc/systemd/system/${SVC}.service" || true
systemd-analyze verify "/etc/systemd/system/${SVC}.timer" || true

echo "==> 3/3 启用 timer 并立即试跑一次"
systemctl enable --now "${SVC}.timer"
systemctl start "${SVC}.service" || true
sleep 1
echo "--- service 结果 ---"
systemctl show "${SVC}.service" -p Result -p ExecMainStatus -p ActiveState
echo "--- 最近日志 ---"
journalctl -u "${SVC}.service" -n 20 --no-pager || true
echo "--- timer 状态 ---"
systemctl list-timers "${SVC}.timer" --no-pager || true

rm -rf /tmp/wdm-quarkmonitor
REMOTE

echo "✅ 完成：$SVC.timer 已启用（北京时间每小时整点运行）"
