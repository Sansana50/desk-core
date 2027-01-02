#!/data/data/com.termux/files/usr/bin/sh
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
MAX_LOG_BYTES=2097152
NODE_BIN="$PREFIX/bin/node"
[ -x "$NODE_BIN" ] || NODE_BIN="$(command -v node)"
CHILD_PID=""

mkdir -p "$APP_DIR/data"

# 申请唤醒锁，保持 Termux 前台服务常驻
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock

# 如已有旧守护/服务进程先清理
if [ -f "$PID_FILE" ]; then
  OLD_PID=$(cat "$PID_FILE" 2>/dev/null)
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    kill "$OLD_PID" 2>/dev/null
    sleep 1
  fi
fi

cleanup_watchdog() {
  if [ -n "$CHILD_PID" ] && kill -0 "$CHILD_PID" 2>/dev/null; then
    kill "$CHILD_PID" 2>/dev/null
    wait "$CHILD_PID" 2>/dev/null
  fi
  rm -f "$PID_FILE"
  exit 0
}
trap cleanup_watchdog TERM INT HUP

echo $$ > "$PID_FILE"
cd "$APP_DIR" || exit 1

BACKOFF=1
while true; do
  # 超过 2MB 自动轮转旧日志，防止 72h+ 常驻写爆存储
  if [ -f "$LOG_FILE" ]; then
    SZ=$(wc -c < "$LOG_FILE" 2>/dev/null || echo 0)
    if [ "$SZ" -gt "$MAX_LOG_BYTES" ]; then
      mv -f "$LOG_FILE" "$LOG_FILE.1" 2>/dev/null || : > "$LOG_FILE"
    fi
  fi
  START_TS=$(date +%s)
  "$NODE_BIN" "$APP_DIR/server.js" >> "$LOG_FILE" 2>&1 &
  CHILD_PID=$!
  wait "$CHILD_PID"
  EXIT_CODE=$?
  CHILD_PID=""
  NOW_TS=$(date +%s)
  UP_SEC=$((NOW_TS - START_TS))
  # 正常收到停止信号直接退出；运行超 60s 视为稳定后重置退避
  if [ "$EXIT_CODE" -eq 0 ] || [ "$EXIT_CODE" -eq 143 ] || [ "$EXIT_CODE" -eq 130 ]; then
    break
  fi
  if [ "$UP_SEC" -ge 60 ]; then
    BACKOFF=1
  fi
  echo "[DeskCore-Watchdog] exited with code=$EXIT_CODE after ${UP_SEC}s, restarting in ${BACKOFF}s..." >> "$LOG_FILE"
  sleep "$BACKOFF"
  BACKOFF=$((BACKOFF * 2))
  if [ "$BACKOFF" -gt 15 ]; then BACKOFF=15; fi
done
rm -f "$PID_FILE"
