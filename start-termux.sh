#!/data/data/com.termux/files/usr/bin/sh
# 启动 Desk Core 24 小时独立中枢壳（Mi Pad 4 Termux 后台常驻版）
export PREFIX=/data/data/com.termux/files/usr
export HOME=/data/data/com.termux/files/home
export PATH=$PREFIX/bin:$PATH
export LD_LIBRARY_PATH=$PREFIX/lib
export TMPDIR=$PREFIX/tmp

APP_DIR="$HOME/desk-core"
PID_FILE="$APP_DIR/data/core.pid"
LOG_FILE="$APP_DIR/data/core.log"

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
nohup "$PREFIX/bin/node" "$APP_DIR/server.js" > "$LOG_FILE" 2>&1 < /dev/null &
NEW_PID=$!
echo "$NEW_PID" > "$PID_FILE"
echo "Desk Core started (PID=$NEW_PID) -> http://127.0.0.1:8890/"
