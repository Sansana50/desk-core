#!/bin/sh
# =========================================================================
# Desk Core · 平板端 72 小时内存与常驻稳定性压测监控脚本 (scripts/soak-monitor-pad.sh)
# 适用于 Android Termux / Linux SBC（零外部依赖，仅用 POSIX sh + /proc + curl/node）
#
# 用法：
#   sh ~/desk-core/scripts/soak-monitor-pad.sh --once                 # 立即体检一次并打印摘要
#   sh ~/desk-core/scripts/soak-monitor-pad.sh                        # 默认每 5 分钟采样，持续 72 小时
#   sh ~/desk-core/scripts/soak-monitor-pad.sh --hours 72 --interval 300
#   sh ~/desk-core/scripts/soak-monitor-pad.sh --summary              # 查看已记录 CSV 的汇总报告
# 后台常驻启动（Termux）：
#   nohup sh ~/desk-core/scripts/soak-monitor-pad.sh > ~/desk-core/data/soak.out 2>&1 &
# =========================================================================

set -u

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
ROOT_DIR="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
DATA_DIR="${DESK_CORE_DATA_DIR:-$ROOT_DIR/data}"
PORT="${DESK_CORE_PORT:-8890}"
CSV_FILE="$DATA_DIR/soak-metrics.csv"
EVENT_LOG="$DATA_DIR/soak-events.log"

HOURS=72
INTERVAL=300
MODE="run"

while [ $# -gt 0 ]; do
  case "$1" in
    --once) MODE="once" ;;
    --summary) MODE="summary" ;;
    --hours) shift; HOURS="${1:-72}" ;;
    --interval) shift; INTERVAL="${1:-300}" ;;
    --port) shift; PORT="${1:-8890}" ;;
    *) echo "Unknown arg: $1" >&2; exit 2 ;;
  esac
  shift
done

mkdir -p "$DATA_DIR"

print_summary() {
  if [ ! -f "$CSV_FILE" ]; then
    echo "[soak] 未找到采样文件: $CSV_FILE"
    exit 1
  fi
  node -e '
    const fs = require("fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").trim().split(/\r?\n/);
    if (lines.length <= 1) { console.log("[soak] 尚无采样记录"); process.exit(0); }
    const rows = lines.slice(1).map(l => l.split(","));
    const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };
    const avail = rows.map(r => num(r[3])).filter(v => v !== null);
    const pct = rows.map(r => num(r[5])).filter(v => v !== null);
    const rss = rows.map(r => num(r[9])).filter(v => v !== null);
    const httpFails = rows.filter(r => r[11] !== "1").length;
    const pids = [...new Set(rows.map(r => r[8]).filter(v => v && v !== "-"))];
    const last = rows[rows.length - 1];
    const first = rows[0];
    const rssDelta = rss.length >= 2 ? (rss[rss.length - 1] - rss[0]).toFixed(1) : "0.0";
    const minAvail = avail.length ? Math.min(...avail).toFixed(1) : "-";
    const maxPct = pct.length ? Math.max(...pct).toFixed(1) : "-";
    const maxRss = rss.length ? Math.max(...rss).toFixed(1) : "-";
    const verdict = (httpFails === 0 && pids.length <= 1 && (avail.length === 0 || Math.min(...avail) >= 250))
      ? "PASS"
      : (pids.length > 1 || httpFails > 0 ? "FAIL (detected restart/downtime)" : "WARN (low MemAvailable < 250MB)");
    console.log("=== Desk Core 72h Soak Summary ===");
    console.log("Range       :", first[0], "->", last[0], "(" + rows.length + " samples)");
    console.log("Min AvailMB :", minAvail, "MB  | Max RealUsed% :", maxPct + "%");
    console.log("Node RSS MB :", (rss[0] ?? "-") + " -> " + (rss[rss.length - 1] ?? "-") + " (max " + maxRss + " MB, delta " + rssDelta + " MB)");
    console.log("Node PIDs   :", pids.join(", ") || "none", "(unique=" + pids.length + ")");
    console.log("HTTP Fails  :", httpFails, "| Last Mode:", last[12], "| Uptime(s):", last[10]);
    console.log("Verdict     :", verdict);
  ' "$CSV_FILE"
}

if [ "$MODE" = "summary" ]; then
  print_summary
  exit 0
fi

if [ ! -f "$CSV_FILE" ]; then
  echo "timestamp,mem_total_mb,mem_free_mb,mem_avail_mb,mem_cache_mb,real_used_pct,swap_total_mb,swap_used_mb,node_pid,node_rss_mb,core_uptime_sec,core_http_ok,core_mode,battery_temp_c,battery_pct" > "$CSV_FILE"
fi

PREV_PID=""
PREV_UPTIME=-1

sample_once() {
  TS="$(date '+%Y-%m-%dT%H:%M:%S%z')"

  # 1) /proc/meminfo 真实内存指标 (MB)
  MEM_LINE="$(awk '
    /^MemTotal:/     { tot=$2 }
    /^MemFree:/      { fre=$2 }
    /^MemAvailable:/ { av=$2 }
    /^Buffers:/      { buf=$2 }
    /^Cached:/       { cac=$2 }
    /^SReclaimable:/ { sr=$2 }
    /^SwapTotal:/    { st=$2 }
    /^SwapFree:/     { sf=$2 }
    END {
      reclaim = buf + cac + sr;
      if (av <= 0) av = fre + reclaim;
      used = tot - av;
      if (used < 0) used = 0;
      pct = (tot > 0) ? (used * 100.0 / tot) : 0;
      su = (st > sf) ? (st - sf) : 0;
      printf "%.1f,%.1f,%.1f,%.1f,%.1f,%.1f,%.1f", tot/1024, fre/1024, av/1024, reclaim/1024, pct, st/1024, su/1024;
    }
  ' /proc/meminfo 2>/dev/null)"
  [ -z "$MEM_LINE" ] && MEM_LINE="-,-,-,-,-,-,-"

  # 2) 查找运行 desk-core/server.js 的 Node 进程 PID 与 VmRSS
  NODE_PID="-"
  NODE_RSS="-"
  for p in /proc/[0-9]*; do
    pid="${p#/proc/}"
    if [ -r "$p/cmdline" ]; then
      cmd="$(tr '\0' ' ' < "$p/cmdline" 2>/dev/null)"
      case "$cmd" in
        *node*server.js*)
          NODE_PID="$pid"
          rss_kb="$(awk '/^VmRSS:/ { print $2; exit }' "$p/status" 2>/dev/null)"
          if [ -n "$rss_kb" ]; then
            NODE_RSS="$(awk -v k="$rss_kb" 'BEGIN { printf "%.1f", k/1024 }')"
          fi
          break
          ;;
      esac
    fi
  done

  # 3) HTTP 健康探测（避免外部依赖，使用 node 内置 fetch）
  HTTP_INFO="$(node -e '
    const p = process.argv[1];
    const c = new AbortController();
    setTimeout(() => c.abort(), 3000);
    fetch("http://127.0.0.1:" + p + "/api/health", { signal: c.signal })
      .then(r => r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status)))
      .then(d => console.log((d.uptimeSec ?? -1) + ",1," + (d.mode || "unknown")))
      .catch(() => console.log("-1,0,down"));
  ' "$PORT" 2>/dev/null)"
  [ -z "$HTTP_INFO" ] && HTTP_INFO="-1,0,down"

  CUR_UPTIME="$(echo "$HTTP_INFO" | cut -d',' -f1)"
  CUR_OK="$(echo "$HTTP_INFO" | cut -d',' -f2)"

  # 4) 电池温度与电量（无权限时记 -）
  BAT_TEMP="-"
  BAT_PCT="-"
  if [ -r /sys/class/power_supply/battery/temp ]; then
    raw_t="$(cat /sys/class/power_supply/battery/temp 2>/dev/null)"
    [ -n "$raw_t" ] && BAT_TEMP="$(awk -v t="$raw_t" 'BEGIN { printf "%.1f", t/10.0 }')"
  fi
  if [ -r /sys/class/power_supply/battery/capacity ]; then
    BAT_PCT="$(cat /sys/class/power_supply/battery/capacity 2>/dev/null | tr -d '\r\n')"
  fi

  ROW="$TS,$MEM_LINE,$NODE_PID,$NODE_RSS,$HTTP_INFO,$BAT_TEMP,$BAT_PCT"
  echo "$ROW" >> "$CSV_FILE"

  # 异常事件检测（PID 变动、uptime 倒退、HTTP 失败、可用内存 < 250MB）
  if [ -n "$PREV_PID" ] && [ "$NODE_PID" != "$PREV_PID" ]; then
    echo "[$TS] ALERT: Node PID changed ($PREV_PID -> $NODE_PID) - possible lmkd kill or restart" >> "$EVENT_LOG"
  fi
  if [ "$PREV_UPTIME" -gt 0 ] && [ "$CUR_UPTIME" -ge 0 ] && [ "$CUR_UPTIME" -lt "$PREV_UPTIME" ]; then
    echo "[$TS] ALERT: Desk Core uptime dropped ($PREV_UPTIME -> $CUR_UPTIME)" >> "$EVENT_LOG"
  fi
  if [ "$CUR_OK" != "1" ]; then
    echo "[$TS] ALERT: Desk Core HTTP health check failed on port $PORT" >> "$EVENT_LOG"
  fi

  PREV_PID="$NODE_PID"
  PREV_UPTIME="$CUR_UPTIME"
  echo "[soak] $ROW"
}

if [ "$MODE" = "once" ]; then
  sample_once
  print_summary
  exit 0
fi

TOTAL_SAMPLES=$(( (HOURS * 3600) / INTERVAL ))
[ "$TOTAL_SAMPLES" -lt 1 ] && TOTAL_SAMPLES=1
echo "[soak] Starting ${HOURS}h soak monitor (interval=${INTERVAL}s, samples=${TOTAL_SAMPLES}, csv=${CSV_FILE})"

i=1
while [ "$i" -le "$TOTAL_SAMPLES" ]; do
  sample_once
  if [ "$i" -lt "$TOTAL_SAMPLES" ]; then
    sleep "$INTERVAL"
  fi
  i=$((i + 1))
done

print_summary
