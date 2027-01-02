#!/data/data/com.termux/files/usr/bin/sh
# 启动 Desk Core 24 小时独立中枢壳（Mi Pad 4 Termux 后台常驻版）
export PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
export HOME="${HOME:-/data/data/com.termux/files/home}"
export PATH="$PREFIX/bin:$PATH"
export LD_LIBRARY_PATH="$PREFIX/lib"
export TMPDIR="${TMPDIR:-$PREFIX/tmp}"

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd)
if [ -n "${DESK_CORE_DIR:-}" ]; then
  APP_DIR="$DESK_CORE_DIR"
elif [ -f "$SCRIPT_DIR/server.js" ]; then
  APP_DIR="$SCRIPT_DIR"
else
  APP_DIR="$HOME/desk-core"
fi

PID_FILE="$APP_DIR/data/core.pid"
LOG_FILE="$APP_DIR/data/core.log"
NODE_BIN="$PREFIX/bin/node"
[ -x "$NODE_BIN" ] || NODE_BIN="$(command -v node)"

mkdir -p "$APP_DIR/data"

# 申请 Termux 轻量唤醒锁（防止休眠杀死 Node.js 中枢进程）
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock

# 如已有旧进程先优雅停止
if [ -f "$PID_FILE" ]; then
  OLD_PID=$(cat "$PID_FILE" 2>/dev/null)
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    kill "$OLD_PID" 2>/dev/null
    sleep 1
  fi
fi

cd "$APP_DIR" || exit 1
nohup "$NODE_BIN" "$APP_DIR/server.js" > "$LOG_FILE" 2>&1 < /dev/null &
NEW_PID=$!
echo "$NEW_PID" > "$PID_FILE"
echo "Desk Core started (PID=$NEW_PID) -> http://127.0.0.1:8890/"
