#!/data/data/com.termux/files/usr/bin/sh
export HOME=/data/data/com.termux/files/home
PID_FILE="$HOME/desk-core/data/core.pid"
if [ -f "$PID_FILE" ]; then
  PID=$(cat "$PID_FILE" 2>/dev/null)
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID"
    echo "Desk Core stopped (PID=$PID)"
  fi
  rm -f "$PID_FILE"
fi
