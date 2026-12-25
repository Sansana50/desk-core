#!/data/data/com.termux/files/usr/bin/sh
export PREFIX=/data/data/com.termux/files/usr
export HOME=/data/data/com.termux/files/home
export PATH=$PREFIX/bin:$PATH
export LD_LIBRARY_PATH=$PREFIX/lib
export TMPDIR=$PREFIX/tmp

APP_DIR="$HOME/desk-core"
PID_FILE="$APP_DIR/data/core.pid"
LOG_FILE="$APP_DIR/data/core.log"

mkdir -p "$APP_DIR/data"

# 申请唤醒锁，保持 Termux 前台服务常驻
command -v termux-wake-lock >/dev/null 2>&1 && termux-wake-lock

# 如已有旧进程先清理
if [ -f "$PID_FILE" ]; then
  OLD_PID=$(cat "$PID_FILE" 2>/dev/null)
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    kill "$OLD_PID" 2>/dev/null
    sleep 1
  fi
fi

# 记录当前会话 PID 并用 exec 直接托管 node 进程，让 TermuxService 持续保活
echo $$ > "$PID_FILE"
cd "$APP_DIR" || exit 1
exec "$PREFIX/bin/node" "$APP_DIR/server.js" > "$LOG_FILE" 2>&1