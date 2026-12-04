#!/usr/bin/env bash
# 批量修复 Emby 远端封面（阿里云 Emby 拉不到 artworks.thetvdb.com → 封面 500）
#
# 设计：在**阿里云**上运行（本机访问 Emby 127.0.0.1:5177）。
#   1) 审计：列出剧集库/电影库所有条目中 Image 的 Path 仍以 http 开头（远端）的图；
#   2) 让 **Vultr** 免密 SSH 下载这些远端图到 /tmp/emby-cov（Vultr 可达 thetvdb）；
#   3) 阿里云**直连 Vultr** scp 拉回（不经家宽）；
#   4) 用 Emby 图片上传接口写成本地图：DELETE 残留远端条目 → POST 本地文件 → GET 校验 200。
#
# 用法（在阿里云上）：
#   EMBY_KEY=<api_key> bash emby-fix-covers.sh
# 可选环境变量：EMBY_BASE / EMBY_UID / LIB_IDS / VULTR_HOST / VULTR_KEY
set -uo pipefail

EMBY_BASE="${EMBY_BASE:-http://127.0.0.1:5177}"
EMBY_UID="${EMBY_UID:-dda0fb209baa43b5b5a332c4f287b0dc}"
EMBY_KEY="${EMBY_KEY:?必须通过环境变量 EMBY_KEY 提供 Emby API Key}"
# 需要审计的媒体库：剧集(804) / 电影(805)
LIB_IDS="${LIB_IDS:-804 805}"

VULTR_HOST="${VULTR_HOST:-45.32.56.92}"
VULTR_KEY="${VULTR_KEY:-/root/.ssh/id_ed25519_vultr}"

VSSH=(ssh -i "$VULTR_KEY" -n -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
      -o ConnectTimeout=15 -o PreferredAuthentications=publickey -o LogLevel=ERROR)
VSCP=(scp -i "$VULTR_KEY" -O -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null \
      -o ConnectTimeout=15 -o PreferredAuthentications=publickey -o LogLevel=ERROR)

WORK=/tmp/emby-cov
mkdir -p "$WORK"
BROKEN="$WORK/broken.tsv"

echo "==> 1/5 审计：找出仍指向远端(http)的封面条目"
python3 - "$EMBY_BASE" "$EMBY_KEY" "$EMBY_UID" $LIB_IDS >"$BROKEN" <<'PY'
import sys, json, urllib.request
base, key, uid = sys.argv[1], sys.argv[2], sys.argv[3]
libs = sys.argv[4:]
def get(path):
    sep = "&" if "?" in path else "?"
    with urllib.request.urlopen(base + path + sep + "api_key=" + key, timeout=30) as r:
        return json.load(r)
for lib in libs:
    try:
        d = get(f"/Users/{uid}/Items?ParentId={lib}&Recursive=true&IncludeItemTypes=Series,Movie&Fields=Path")
    except Exception as e:
        print("ERR", lib, e, file=sys.stderr); continue
    for it in d.get("Items", []):
        iid = str(it.get("Id"))
        try:
            imgs = get(f"/Items/{iid}/Images")
        except Exception:
            continue
        for x in imgs:
            p = (x.get("Path") or "")
            if p.startswith("http"):
                itype = x.get("ImageType")
                idx = x.get("ImageIndex")
                idx = 0 if idx is None else idx
                print(f"{iid}\t{it.get('Type')}\t{itype}\t{idx}\t{p}")
PY

cnt=$(grep -c . "$BROKEN" 2>/dev/null || echo 0)
echo "发现 $cnt 张远端封面待修"
[ "$cnt" -eq 0 ] && { echo "无待修项，结束。"; exit 0; }
cat "$BROKEN"

echo "==> 2/5 让 Vultr 下载远端图"
"${VSSH[@]}" root@"$VULTR_HOST" 'mkdir -p /tmp/emby-cov && rm -f /tmp/emby-cov/*' </dev/null
ok_dl=0
while IFS=$'\t' read -r id typ itype idx url; do
  [ -z "$id" ] && continue
  name="${id}_${itype}"
  if "${VSSH[@]}" root@"$VULTR_HOST" "curl -sS -m 60 -o /tmp/emby-cov/${name}.bin '${url}' && stat -c '%s' /tmp/emby-cov/${name}.bin" </dev/null; then
    ok_dl=$((ok_dl+1))
  else
    echo "  DL_FAIL $name $url"
  fi
done < "$BROKEN"
echo "Vultr 下载完成：$ok_dl 项"

echo "==> 3/5 阿里云直连 Vultr 拉回（scp）"
ok_cp=0
while IFS=$'\t' read -r id typ itype idx url; do
  [ -z "$id" ] && continue
  name="${id}_${itype}"
  if "${VSCP[@]}" root@"$VULTR_HOST":/tmp/emby-cov/${name}.bin "$WORK/${name}.bin" </dev/null >/dev/null 2>&1; then
    ok_cp=$((ok_cp+1))
  else
    echo "  SCP_FAIL $name"
  fi
done < "$BROKEN"
echo "拉回完成：$ok_cp 项"; ls -l "$WORK"/*.bin 2>/dev/null

echo "==> 4/5 写入 Emby（DELETE 远端条目 → POST 本地文件 → GET 校验）"
while IFS=$'\t' read -r id typ itype idx url; do
  [ -z "$id" ] && continue
  name="${id}_${itype}"
  f="$WORK/${name}.bin"
  if [ ! -s "$f" ]; then echo "  SKIP $name（本地无文件）"; continue; fi
  ext="${url##*.}"; ext="${ext%%\?*}"
  case "$ext" in
    png)  ct=image/png ;;
    webp) ct=image/webp ;;
    *)    ct=image/jpeg ;;
  esac
  # 注意：Emby 图片上传接口要求 body 为 **Base64 编码**（直接传二进制会 500：
  # "The input is not a valid Base-64 string..."），故先 base64 -w0 再 --data-binary。
  b64="$WORK/${name}.b64"; base64 -w0 "$f" > "$b64"
  dc=$(curl -s -o /dev/null -w '%{http_code}' -X DELETE "$EMBY_BASE/Items/$id/Images/$itype/$idx?api_key=$EMBY_KEY")
  pc=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$EMBY_BASE/Items/$id/Images/$itype/$idx?api_key=$EMBY_KEY" -H "Content-Type: $ct" --data-binary @"$b64")
  vc=$(curl -s -o /dev/null -w '%{http_code}' "$EMBY_BASE/Items/$id/Images/$itype/$idx?api_key=$EMBY_KEY")
  echo "  $id $itype#$idx -> DELETE=$dc POST=$pc VERIFY=$vc ($ct, $(stat -c '%s' "$f")B)"
done < "$BROKEN"

echo "==> 5/5 清理 Vultr 临时文件 + 复核"
"${VSSH[@]}" root@"$VULTR_HOST" 'rm -rf /tmp/emby-cov' </dev/null

python3 - "$EMBY_BASE" "$EMBY_KEY" "$EMBY_UID" $LIB_IDS <<'PY'
import sys, json, urllib.request
base, key, uid = sys.argv[1], sys.argv[2], sys.argv[3]
libs = sys.argv[4:]
def get(path):
    sep = "&" if "?" in path else "?"
    with urllib.request.urlopen(base + path + sep + "api_key=" + key, timeout=30) as r:
        return json.load(r)
left = 0
for lib in libs:
    d = get(f"/Users/{uid}/Items?ParentId={lib}&Recursive=true&IncludeItemTypes=Series,Movie&Fields=Path")
    for it in d.get("Items", []):
        imgs = get(f"/Items/{it.get('Id')}/Images")
        for x in imgs:
            if (x.get("Path") or "").startswith("http"):
                left += 1
                print("STILL_REMOTE", it.get("Id"), it.get("Name"), x.get("ImageType"), x.get("Path"))
print("复核：剩余远端封面数 =", left)
PY
echo "DONE"
