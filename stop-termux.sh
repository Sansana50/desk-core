#!/data/data/com.termux/files/usr/bin/sh
export HOME="${HOME:-/data/data/com.termux/files/home}"
SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd)
if [ -n "${DESK_CORE_DIR:-}" ]; then
  APP_DIR="$DESK_CORE_DIR"
elif [ -f "$SCRIPT_DIR/server.js" ]; then
  APP_DIR="$SCRIPT_DIR"
else
  APP_DIR="$HOME/desk-core"
fi
PID_FILE="$APP_DIR/data/core.pid"
if [ -f "$PID_FILE" ]; then
  PID=$(cat "$PID_FILE" 2>/dev/null)
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID"
    echo "Desk Core stopped (PID=$PID)"
  fi
  rm -f "$PID_FILE"
fi
