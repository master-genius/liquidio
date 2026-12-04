#!/bin/sh
# 一键跑探针：P6（WebGL 位移场折射）/ P7（壁纸生成耗时）
#
# 用法：
#   ./canary/run.sh p6      # 测 lensing 可行性
#   ./canary/run.sh p7      # 测四个生成器耗时
#
# 前置：
#   - webkit2gtk-4.1 的 MiniBrowser（目标引擎，不要用 chromium 代替）
#   - 一个可用的 X display（本机无 WM 也能跑：结果靠页面 POST 回传，
#     不依赖窗口可见性 —— `import -window` 那种截图法在这里是取不到内容的）
#
# 结果：canary/probe-result.json
set -u

WHICH=${1:-}
case "$WHICH" in
  p6) GEN=gen_p6.py; PAGE=p6-lens.html ;;
  p7) GEN=gen_p7.py; PAGE=p7-bench.html ;;
  p10) GEN=gen_p10.py; PAGE=p10-anim.html ;;
  p16) GEN=gen_p16.py; PAGE=p16-wallpaper.html ;;
  p17) GEN=gen_p17.py; PAGE=p17-smil.html ;;
  *) echo "用法: $0 {p6|p7|p10|p16|p17}" >&2; exit 2 ;;
esac

DIR=$(cd "$(dirname "$0")" && pwd)
cd "$DIR" || exit 1

MB=/usr/lib/x86_64-linux-gnu/webkit2gtk-4.1/MiniBrowser
[ -x "$MB" ] || { echo "找不到 MiniBrowser: $MB" >&2; exit 1; }

: "${DISPLAY:=:1}"
export DISPLAY GDK_BACKEND=${GDK_BACKEND:-x11}

rm -f probe-result.json
python3 "$GEN" || exit 1

# 起接收服务（后台），拿到结果后自行退出
python3 serve.py > serve.log 2>&1 &
SERVE_PID=$!
sleep 1

echo "[run] $PAGE @ DISPLAY=$DISPLAY"
"$MB" "http://127.0.0.1:8971/$PAGE" > mb.log 2>&1 &
MB_PID=$!

# 最多等 180 秒
i=0
while [ $i -lt 180 ]; do
  [ -f probe-result.json ] && break
  sleep 1
  i=$((i + 1))
done

kill "$MB_PID" 2>/dev/null
kill "$SERVE_PID" 2>/dev/null
pkill -f "MiniBrowser http://127.0.0.1:8971" 2>/dev/null

echo
if [ -f probe-result.json ]; then
  echo "===== 结果 ====="
  python3 -m json.tool probe-result.json
else
  echo "!! 超时未收到结果；看 mb.log / serve.log" >&2
  tail -20 mb.log serve.log 2>/dev/null >&2
  exit 1
fi