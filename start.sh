#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════
#  TeleAgent 号池服务 · Linux / macOS 一键启动
#
#  用法:
#    ./start.sh                 本机启动（只听 127.0.0.1）
#    ./start.sh lan             局域网启动
#    ./start.sh lan 9000        局域网 + 指定端口
#    ./start.sh tunnel          本机启动 + 自动开 Cloudflare 隧道
#    ./start.sh stop            停止后台服务
#    ./start.sh status          查看后台服务状态
#    ./start.sh update          检查并安装最新版本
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

# ── 子命令: update ──────────────────────────────────────────────
# 命令行也能更新（不用开浏览器）。逻辑与面板里的一致：
# 查最新 release → 下载对应平台的包 → 校验 → 交给 helper 替换。
if [ "${1:-}" = "update" ]; then
  # 更新时也要先找到 node：发布包里可能只有 runtime/node。
  if [ -x "./runtime/node" ]; then
    UPD_NODE="./runtime/node"
  elif command -v node >/dev/null 2>&1; then
    UPD_NODE="node"
  else
    die "没找到 Node 运行时，无法执行更新"
  fi
  exec "$UPD_NODE" -e "
  (async () => {
    const { checkUpdate, stageUpdate, applyUpdate, installRoot } =
      await import('./src/update/updater.js');
    const pkg = (await import('node:fs')).readFileSync('./package.json', 'utf8');
    const current = JSON.parse(pkg).version;
    console.log('当前版本: ' + current);
    const info = await checkUpdate(current);
    if (!info.downloadable) { console.error('无法更新: ' + info.reason); process.exit(1); }
    if (!info.hasUpdate) { console.log('已是最新版本 ' + info.latestVersion); process.exit(0); }
    console.log('发现新版本 ' + info.latestVersion + '，开始下载 ' + info.asset.name + ' …');
    const staged = await stageUpdate({ info, onProgress: (s) => console.log('  ' + s) });
    console.log('已解压 ' + staged.fileCount + ' 个文件到临时目录');
    const launched = applyUpdate({
      stagingRoot: staged.stagingRoot,
      installRoot: installRoot(),
      version: staged.version,
    });
    console.log('更新助手已启动（PID ' + launched.pid + '），本进程退出后开始替换。');
    console.log('日志: ' + launched.logPath);
    console.log('请稍等几秒后重新执行 ./start.sh');
    process.exit(0);
  })().catch((e) => { console.error('更新失败: ' + e.message); process.exit(1); });
  "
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
    # 面板始终用密码登录（默认 admin，进去后可改），所以这里不再生成
    # 随机令牌。`--token` 仍然保留，供脚本/自动化使用；只有用户显式设了
    # TELEAGENT_TOKEN 才传给服务端。
    info "  模式: 局域网访问（面板需要密码登录）"
    ARGS+=(--host 0.0.0.0)
    if [ -n "${TELEAGENT_TOKEN:-}" ]; then
      info "  脚本令牌: 使用环境变量 TELEAGENT_TOKEN"
      ARGS+=(--token "$TELEAGENT_TOKEN")
    fi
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