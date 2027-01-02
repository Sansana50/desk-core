#!/bin/sh
# =========================================================================
# Desk Core · Termux 一键安装与升级引导脚本 (scripts/install-termux.sh)
# 适用：闲置旧安卓平板（Termux + Termux:Boot），幂等可重复执行。
# 用法：
#   curl -fsSL https://raw.githubusercontent.com/Sansana50/desk-core/main/scripts/install-termux.sh | sh
# 可选环境变量覆盖：
#   DESK_CORE_REPO   自定义仓库地址（默认 https://github.com/Sansana50/desk-core.git）
#   DESK_CORE_BRANCH 分支名（默认 main）
#   DESK_CORE_DIR    安装目录（默认 $HOME/desk-core）
# =========================================================================

set -eu

REPO_URL="${DESK_CORE_REPO:-https://github.com/Sansana50/desk-core.git}"
BRANCH="${DESK_CORE_BRANCH:-main}"
APP_DIR="${DESK_CORE_DIR:-$HOME/desk-core}"
BOOT_DIR="$HOME/.termux/boot"

echo "=================================================="
echo "  Desk Core · Termux 一键安装 / 升级引导"
echo "=================================================="

# 1. 检测环境并按需安装 nodejs-lts 与 git
if command -v pkg >/dev/null 2>&1; then
  NEED_PKGS=""
  command -v node >/dev/null 2>&1 || NEED_PKGS="$NEED_PKGS nodejs-lts"
  command -v git >/dev/null 2>&1 || NEED_PKGS="$NEED_PKGS git"
  if [ -n "$NEED_PKGS" ]; then
    echo "[1/5] 正在安装缺少的 Termux 依赖:$NEED_PKGS ..."
    pkg update -y
    # shellcheck disable=SC2086
    pkg install -y $NEED_PKGS
  else
    echo "[1/5] Node ($(node -v)) 与 Git 已就绪，跳过安装。"
  fi
else
  echo "[1/5] 未检测到 Termux pkg（当前可能为通用 Linux/macOS），直接检测 node 与 git ..."
  command -v node >/dev/null 2>&1 || { echo "[ERROR] 请先安装 Node.js >= 20"; exit 1; }
  command -v git >/dev/null 2>&1 || { echo "[ERROR] 请先安装 git"; exit 1; }
fi
NODE_MAJOR=$(node -p "parseInt(process.versions.node.split('.')[0], 10)" 2>/dev/null || echo 0)
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "[ERROR] 需要 Node.js >= 20，当前版本: $(node -v 2>/dev/null || echo unknown)"
  exit 1
fi

# 2. 拉取或平滑升级仓库
if [ -d "$APP_DIR/.git" ]; then
  echo "[2/5] 检测到已有安装 ($APP_DIR)，执行快进升级 ..."
  git -C "$APP_DIR" fetch origin "$BRANCH"
  git -C "$APP_DIR" checkout "$BRANCH"
  git -C "$APP_DIR" pull --ff-only origin "$BRANCH"
else
  echo "[2/5] 正在克隆仓库到 $APP_DIR ..."
  git clone --branch "$BRANCH" --depth 1 "$REPO_URL" "$APP_DIR"
fi

# 3. 赋权并配置 Termux:Boot 开机自启
echo "[3/5] 配置启动脚本与 Termux:Boot 开机自启 ..."
chmod 755 "$APP_DIR/start-termux.sh" "$APP_DIR/boot-termux.sh" 2>/dev/null || true
chmod 755 "$APP_DIR/scripts/install-termux.sh" "$APP_DIR/scripts/soak-monitor-pad.sh" 2>/dev/null || true
if [ -d "$HOME/.termux" ] || command -v pkg >/dev/null 2>&1; then
  mkdir -p "$BOOT_DIR"
  cp "$APP_DIR/boot-termux.sh" "$BOOT_DIR/start-desk-core.sh"
  chmod 755 "$BOOT_DIR/start-desk-core.sh"
fi

# 4. 启动或热重启 Desk Core 24h 中枢（幂等停旧启新，避免 EADDRINUSE）
echo "[4/5] 启动 Desk Core 后台中枢 ..."
if command -v pkg >/dev/null 2>&1 && [ -x "$APP_DIR/start-termux.sh" ]; then
  sh "$APP_DIR/start-termux.sh"
else
  mkdir -p "$APP_DIR/data"
  if [ -f "$APP_DIR/stop-termux.sh" ]; then
    sh "$APP_DIR/stop-termux.sh" >/dev/null 2>&1 || true
    sleep 1
  fi
  nohup node "$APP_DIR/server.js" > "$APP_DIR/data/core.log" 2>&1 < /dev/null &
  echo $! > "$APP_DIR/data/desk-core.pid"
  echo "Desk Core started (PID=$!) -> http://127.0.0.1:8890/"
fi

# 5. 等待就绪并自动运行内置 doctor 一键体检
echo "[5/5] 等待服务就绪并运行内置体检 (npm run doctor) ..."
sleep 2
node "$APP_DIR/scripts/doctor.js" || true

echo ""
echo "✅ 完成！后续步骤："
echo "   1) 在平板浏览器（推荐 Via 全屏）打开 http://127.0.0.1:8890/"
echo "   2) 其他手机/电脑可打开本机 http://127.0.0.1:8890/qr 扫码零输入配对"
echo "   3) 请在系统电池设置中将 Termux 与 Termux:Boot 设为「不受限制」"
