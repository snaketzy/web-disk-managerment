#!/bin/bash
set -euo pipefail
umask 077
[[ $# = 5 && $(id -u) = 0 ]]
base=$1 start=$2 end=$3 mdo_unit=$4 mdo_pid=$5
[[ "$base" =~ ^/var/tmp/wdm-t9-r3-prep\.[a-zA-Z0-9]{8}$ && "$(realpath "$base")" = "$base" ]]
[[ "$start" =~ ^[0-9]{10}$ && "$end" =~ ^[0-9]{10}$ && "$mdo_pid" =~ ^[1-9][0-9]*$ ]]
[[ "$mdo_unit" =~ ^mdo-t9-[A-Za-z0-9_-]+\.service$ ]]
ctl=$base/control root=$base/wdm code=$base/code
run=$ctl/window7 out=$ctl/handoff ns=t9-r3-live-${base##*.}
cap=$((end - 180))
now=$(date +%s)
(( now >= start && now < start + 120 && cap > now + 120 ))
[[ "$(stat -c %u:%g:%a "$ctl")" = 0:0:700 && ! -e "$run" && ! -e "$out" && ! -e "/run/netns/$ns" ]]
[[ "$(systemctl show "$mdo_unit" -p SubState --value)" = running &&
   "$(systemctl show "$mdo_unit" -p MainPID --value)" = "$mdo_pid" ]]
journalctl --no-pager -o cat "_SYSTEMD_UNIT=$mdo_unit" "_PID=$mdo_pid" |
  grep -Fx "MDO_JOINT_WAITING root=$base deadline=$((start + 120))" >/dev/null
[[ -z "$(find "$root/state" "$root/artifacts" -mindepth 1 -print -quit)" &&
   ! -S "$root/verify.sock" && ! -S "$ctl/recheck.sock" ]]
ports='( sport = :43129 or sport = :43132 or sport = :43307 )'
[[ -z "$(ss -H -ltn "$ports")" ]]
( cd "$code" && sha256sum --quiet -c SHA256SUMS )
( cd "$ctl" && sha256sum --quiet -c WINDOW7.sha256 )
node=(/usr/bin/env -i /usr/bin/node --disable-warning=ExperimentalWarning)
receipt() { /usr/bin/timeout 5s "${node[@]}" "$code/scripts/mdo-t9-r3-receipt.mjs" --live "$base" "$1"; }
receipt preflight
mkdir "$run" "$out"

mark() {
  local dir=$1 name=$2 body=$3
  printf '%s\n' "$body" > "$dir/.$name.tmp"
  mv -T -- "$dir/.$name.tmp" "$dir/$name"
}
note() { mark "$out" "$1" "$1 $(date -u -Is)"; }
phase=network
opened=0
verifier=
children=()
cleanup() {
  local rc=$? pid i
  trap - EXIT
  trap '' INT HUP TERM
  set +e
  if (( rc != 0 )); then
    mark "$out" wdm-handoff-failed "$phase rc=$rc"
    for ((i=0; i<20; i++)); do
      [[ -f "$run/mdo-dispatch-stopped" ]] && break
      sleep .25
    done
  fi
  if ((${#children[@]})); then
    kill -TERM "${children[@]}" 2>/dev/null
    if [[ -n "$verifier" ]]; then kill -TERM -- "-$verifier" 2>/dev/null; fi
    for ((i=0; i<25; i++)); do
      local alive=0
      for pid in "${children[@]}"; do
        if kill -0 "$pid" 2>/dev/null; then alive=1; fi
      done
      ((alive)) || break
      sleep .2
    done
    kill -KILL "${children[@]}" 2>/dev/null
    if [[ -n "$verifier" ]]; then kill -KILL -- "-$verifier" 2>/dev/null; fi
    wait "${children[@]}" 2>/dev/null
  fi
  rm -f -- "$root"/{snapshot.token,strm.token,playback-signing-key} \
    "$base/mdo-handoff"/{snapshot.token,strm.token} || rc=1
  [[ ! -S "$root/verify.sock" && ! -S "$ctl/recheck.sock" ]] || rc=1
  if ((opened)) && [[ -z "$(ip netns pids "$ns")" ]]; then
    ip netns del "$ns" || rc=1
  fi
  mark "$run" stopped "WDM_R3_WINDOW7_STOPPED rc=$rc"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 124' HUP INT TERM
active() {
  (( $(date +%s) < cap )) && [[ ! -e "$run/mdo-dispatch-stopped" ]] || return 124
  if ((${#children[@]})); then kill -0 "${children[@]}"; fi
}
await_marker() {
  local name=$1 deadline=$2
  until [[ -f "$run/$name" && ! -L "$run/$name" ]]; do
    active
    (( $(date +%s) < deadline )) || return 124
    sleep .25
  done
  active
  (( $(date +%s) < deadline ))
}
ready() {
  local log=$1 pattern=$2 i
  for ((i=0; i<40; i++)); do
    active
    if grep -Fxq "$pattern" "$run/$log"; then return 0; fi
    sleep .25
  done
  return 124
}

note armed
ip netns add "$ns"
opened=1
ip -n "$ns" link set lo up
[[ "$(ip -n "$ns" -o link show | wc -l)" -eq 1 ]]
for family in -4 -6; do
  [[ -z "$(ip -n "$ns" "$family" route show table all type unicast)" ]]
done
[[ -z "$(ip netns exec "$ns" ss -H -ltn)" ]]
mark "$run" network-ready "WDM_R3_WINDOW7_NETWORK_READY ns=$ns"
phase=sql
await_marker mdo-sql-ready "$((start + 165))"
[[ "$(ip netns exec "$ns" ss -H -ltn '( sport = :43307 )' | awk '{print $4}')" = 127.0.0.1:43307 &&
   -z "$(ss -H -ltn "$ports")" ]]
phase=services
/usr/bin/setsid "${node[@]}" "$code/scripts/mdo-t9-r3-verifier.mjs" --approved-r3 "$root" "$ctl" "$ctl/dmit-known_hosts" \
  > "$run/verifier.log" 2>&1 &
verifier=$!
children+=("$verifier")
ready verifier.log 'T9_R3_VERIFIER_READY dmit-only=1'
worker=(/usr/bin/setpriv --reuid=994 --regid=992 --clear-groups --no-new-privs
  --bounding-set=-all --inh-caps=-all --ambient-caps=-all)
for role in snapshot strm; do
  ip netns exec "$ns" "${worker[@]}" "${node[@]}" "$code/scripts/mdo-t9-r3-wdm.mjs" \
    "$role" --approved-r3 "$root" > "$run/$role.log" 2>&1 &
  children+=("$!")
  if [[ "$role" = snapshot ]]; then snapshot=$!; fi
  ready "$role.log" "T9_R3_READY role=$role loopback=1 mode=approved"
done
(( $(date +%s) < start + 178 ))
[[ -z "$(ss -H -ltn "$ports")" ]]
mark "$run" ready "WDM_R3_WINDOW7_READY ns=$ns"

verify() {
  /usr/bin/timeout 5s "${worker[@]}" /usr/bin/env -i /usr/bin/python3 -B \
    "$code/mdo-t9-r3-offline-signing.py" verify-artifact "$root"
}
phase=linked
await_marker mdo-linked "$(($(date +%s) + 180))"
linked=$(receipt linked)
[[ $(grep -cFx 'T9_R3_VERIFY phase=initial result=passed' "$run/verifier.log") = 1 ]]
note wdm-linked-ack
verify
before=$(receipt fingerprint)
mark "$out" artifact-before "$before"
phase=cutover
active
kill -USR2 "$snapshot"
ready snapshot.log 'T9_R3_CUTOVER version=2 records=1 identity=unchanged'
note wdm-cutover-done
phase=moved
await_marker mdo-moved "$(($(date +%s) + 90))"
[[ "$linked" = "$(receipt moved)" ]]
note wdm-moved-ack
verify
[[ "$before" = "$(receipt fingerprint)" ]]
phase=recheck
active
budget=$((cap - $(date +%s)))
((budget >= 66))
/usr/bin/timeout 66s "${node[@]}" "$code/scripts/mdo-t9-r3-verifier.mjs" --recheck "$ctl"
[[ $(grep -cFx 'T9_R3_VERIFY phase=recheck result=passed' "$run/verifier.log") = 1 ]]
active
note wdm-recheck-done
phase=stop
deadline=$((end - 120))
until [[ -f "$run/mdo-dispatch-stopped" && ! -L "$run/mdo-dispatch-stopped" ]]; do
  (( $(date +%s) < deadline )) || exit 124
  kill -0 "${children[@]}"
  sleep .25
done
