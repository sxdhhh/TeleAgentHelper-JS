#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════
#  TeleAgent 号池服务 · Linux / macOS 一键启动
#
#  用法:
#    ./start.sh                 本机启动（只听 127.0.0.1）
#    ./start.sh lan             局域网启动（自动生成 token）
#    ./start.sh lan 9000        局域网 + 指定端口
#    ./start.sh stop            停止后台服务
#    ./start.sh status          查看后台服务状态
# ═══════════════════════════════════════════════════════════════

set -euo pipefail

cd "$(dirname "$0")"

PID_FILE=".teleagent.pid"
LOG_FILE=".teleagent.out"

# ── 颜色（非 tty 时自动关掉）─────────────────────────────────────
if [ -t 1 ]; then
  C_RESET=$'\033[0m'; C_RED=$'\033[31m'; C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'; C_DIM=$'\033[2m'; C_BOLD=$'\033[1m'
else
  C_RESET=''; C_RED=''; C_GREEN=''; C_YELLOW=''; C_DIM=''; C_BOLD=''
fi

info()  { printf '%s\n' "$*"; }
ok()    { printf '%s%s%s\n' "$C_GREEN" "$*" "$C_RESET"; }
warn()  { printf '%s%s%s\n' "$C_YELLOW" "$*" "$C_RESET"; }
die()   { printf '%s%s%s\n' "$C_RED" "$*" "$C_RESET" >&2; exit 1; }

# ── 子命令: stop / status ───────────────────────────────────────
if [ "${1:-}" = "stop" ]; then
  if [ -f "$PID_FILE" ]; then
    PID=$(cat "$PID_FILE")
    if kill -0 "$PID" 2>/dev/null; then
      kill "$PID" 2>/dev/null || true
      # 给 5 秒优雅退出，还不走就强杀。
      for _ in $(seq 1 25); do
        kill -0 "$PID" 2>/dev/null || break
        sleep 0.2
      done
      kill -0 "$PID" 2>/dev/null && kill -9 "$PID" 2>/dev/null || true
      ok "已停止 (PID $PID)"
    else
      warn "进程 $PID 已不在运行"
    fi
    rm -f "$PID_FILE"
  else
    warn "没有找到 PID 文件，服务可能没在跑"
  fi
  exit 0
fi

if [ "${1:-}" = "status" ]; then
  if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    ok "运行中 (PID $(cat "$PID_FILE"))"
    [ -f "$LOG_FILE" ] && info "日志: $LOG_FILE"
  else
    warn "未运行"
    exit 1
  fi
  exit 0
fi

# ── 定位 Node ───────────────────────────────────────────────────
# 发布包里自带 runtime/node，优先用它，用户不需要另外装 Node。
# 找不到自带的才回退到系统 node（开发时直接用仓库跑就是这种情形）。

NODE_BIN=""
NODE_SOURCE=""

if [ -x "./runtime/node" ]; then
  NODE_BIN="./runtime/node"
  NODE_SOURCE="内置运行时"
elif command -v node >/dev/null 2>&1; then
  NODE_BIN="node"
  NODE_SOURCE="系统安装"
fi

if [ -z "$NODE_BIN" ]; then
  cat >&2 <<'MSG'

  没找到可用的 Node.js 运行时。

  这个服务需要 Node.js 20 或更新版本。两种办法：

    1. 使用官方发布包（自带运行时，解压即可用）
       https://github.com/sxdhhh/TeleAgentHelper-JS/releases

    2. 自己装 Node.js
       https://nodejs.org/

MSG
  exit 1
fi

NODE_VER=$("$NODE_BIN" -v 2>/dev/null || echo "?")
NODE_MAJOR=$(printf '%s' "$NODE_VER" | sed 's/^v//' | cut -d. -f1)
case "$NODE_MAJOR" in
  ''|*[!0-9]*) die "Node 版本识别失败：$NODE_VER" ;;
esac
[ "$NODE_MAJOR" -ge 20 ] || die "Node.js 版本太低（需要 20+，当前 $NODE_VER）"

info "${C_DIM}Node 版本: $NODE_VER（$NODE_SOURCE）${C_RESET}"

# ── 参数 ───────────────────────────────────────────────────────
MODE="${1:-local}"
PORT="${2:-8799}"

ARGS=(--port "$PORT")

case "$MODE" in
  lan|remote)
    if [ -z "${TELEAGENT_TOKEN:-}" ]; then
      info ""
      info "  正在生成访问令牌…"
      TOKEN=$("$NODE_BIN" -e "console.log(require('crypto').randomBytes(24).toString('base64url'))")
      info ""
      printf '%s\n' "${C_BOLD}  ┌────────────────────────────────────────────────┐${C_RESET}"
      printf '%s\n' "${C_BOLD}  │  访问令牌（打开面板时需要输入）                │${C_RESET}"
      printf '%s\n' "${C_BOLD}  └────────────────────────────────────────────────┘${C_RESET}"
      info ""
      printf '  %s%s%s\n' "$C_BOLD$C_GREEN" "$TOKEN" "$C_RESET"
      info ""
      info "  ${C_DIM}下次想复用同一个令牌：export TELEAGENT_TOKEN=$TOKEN${C_RESET}"
      info ""
    else
      TOKEN="$TELEAGENT_TOKEN"
      info "  使用环境变量 TELEAGENT_TOKEN"
    fi
    ARGS+=(--host 0.0.0.0 --token "$TOKEN")
    ;;
  local)
    info "  模式: 仅本机访问"
    ;;
  *)
    die "未知模式: $MODE（可用: local / lan / stop / status）"
    ;;
esac

# 凭据口令（用于自动重登）
if [ -n "${TELEAGENT_PASSPHRASE:-}" ]; then
  ARGS+=(--passphrase "$TELEAGENT_PASSPHRASE")
  info "  已配置凭据口令（可自动重登）"
fi

# ── 启动 ───────────────────────────────────────────────────────
info ""
info "  正在启动服务…"
info ""

# 用 exec 让 node 接管当前进程（前台模式，Ctrl+C 直接停）。
# 想要后台跑就加 nohup，这里给前台是因为用户更常盯着看日志。
exec "$NODE_BIN" src/server/main.js "${ARGS[@]}"