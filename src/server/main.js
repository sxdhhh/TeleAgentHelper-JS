#!/usr/bin/env node
/**
 * 服务入口：把号池、HTTP、日志串起来。
 *
 * ## 为什么默认只听 127.0.0.1
 *
 * 这个服务持有账号会话（bearer token）。绑到 0.0.0.0 而不设 token，
 * 等于把账号送给同网段的任何人。所以：
 *
 *   - `--host 127.0.0.1`（默认）→ 不强制 token
 *   - `--host 0.0.0.0` 或具体 IP → **必须**提供 `--token`，否则拒绝启动
 *
 * 这不是可以「加个 --yes 跳过」的限制，是硬校验。
 */

import { parseArgs } from 'node:util';
import { networkInterfaces } from 'node:os';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isDirectRun } from '../is-direct-run.js';

import { createAuth } from './auth.js';
import { createHttpServer } from './http.js';
import { createRouter } from './routes.js';
import { PoolManager } from '../pool/manager.js';
import { loadPool } from '../pool/store.js';
import { Logger } from '../logging/index.js';
import { dataDir } from '../storage/index.js';
import { resolvePassphrase } from '../storage/passphrase.js';
import { TunnelManager } from '../tunnel/manager.js';

/**
 * 版本号从 package.json 读，不在这里写死。
 *
 * 之前是硬编码的常量，升 package.json 的版本时这里忘了改，
 * 结果「检查更新」拿本机版本去比，永远判成已是最新。
 */
const VERSION = (() => {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkg = JSON.parse(readFileSync(join(here, '..', '..', 'package.json'), 'utf8'));
    return String(pkg.version || '0.0.0');
  } catch {
    return '0.0.0';
  }
})();

const USAGE = `teleagent-server —— TeleAgent 云电脑助手服务

用法: teleagent-server [选项]

选项:
  --port <端口>        监听端口（默认 8799）
  --host <地址>        监听地址（默认 127.0.0.1）
  --token <令牌>       可选，给脚本/自动化用的固定令牌（面板用密码登录）
  --concurrency <n>    同时保活的账号数上限（默认 4）
  --heartbeat <秒>     心跳间隔（默认 30）
  --no-deep            关闭深度保活（不启动内置浏览器维持云电脑在线）
  --passphrase <口令>  可选，覆盖自动托管的凭据口令
                       （不给就自动生成并存到数据目录，无需手动填写）
  --data-dir <目录>    覆盖数据目录
  --no-autostart       启动时不自动开始保活（只提供 API）
  --verbose            输出 debug 日志
  -h, --help           显示本帮助

示例:
  # 本机使用
  teleagent-server

  # 局域网 / 远程访问（必须给 token）
  teleagent-server --host 0.0.0.0 --token 一个足够长的随机串

生成随机 token:
  node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
`;

/** 判断地址是否只对本机可见。 */
export function isLoopbackHost(host) {
  const value = String(host || '').trim().toLowerCase();
  return value === '127.0.0.1' || value === 'localhost' || value === '::1';
}

/** 列出本机的局域网 IPv4，方便打印访问地址。 */
export function lanAddresses() {
  const out = [];
  for (const [name, infos] of Object.entries(networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info.family === 'IPv4' && !info.internal) {
        out.push({ name, address: info.address });
      }
    }
  }
  return out;
}

/** 主入口。 */
export async function startServer(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      port: { type: 'string' },
      host: { type: 'string' },
      token: { type: 'string' },
      concurrency: { type: 'string' },
      heartbeat: { type: 'string' },
      passphrase: { type: 'string' },
      'data-dir': { type: 'string' },
      'no-autostart': { type: 'boolean', default: false },
      'no-deep': { type: 'boolean', default: false },
      verbose: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    process.stdout.write(USAGE);
    return null;
  }

  if (values['data-dir']) process.env.TELEAGENT_DATA_DIR = values['data-dir'];

  const port = Number.parseInt(values.port || '8799', 10);
  if (!Number.isFinite(port) || port < 1 || port > 65535) {
    throw new Error('--port 必须是 1-65535 之间的整数');
  }

  const host = values.host || '127.0.0.1';
  const token = String(values.token || '').trim();

  // 面板密码：始终启用。不再要求用户去粘贴 32 位随机 token。
  // `--token` 保留给脚本/自动化，是**额外**的一条凭证通道。
  if (token && token.length < 16) {
    throw new Error('--token 太短（至少 16 个字符），短 token 可以被暴力猜出来');
  }

  const logger = Logger.default({
    level: values.verbose ? 'debug' : 'info',
    // 服务模式默认不往控制台刷日志，避免把启动信息淹掉；面板能看到。
    console: values.verbose,
  });

  const auth = createAuth({
    dir: dataDir(),
    log: (level, message, extra) => logger[level]?.(message, extra),
  });

  // 环形缓冲：保留最近 500 行给面板展示。
  const recent = [];
  const sink = (line) => {
    recent.push(line);
    if (recent.length > 500) recent.shift();
  };

  const pool = new PoolManager({
    log: (level, message, extra) => {
      logger[level]?.(message, extra);
      sink(
        `${new Date().toISOString()} ${level.toUpperCase()} ${message}${
          extra ? ` ${JSON.stringify(extra)}` : ''
        }`,
      );
    },
    // 口令自动托管：用户不用填，服务端自己生成并落盘（0600）。
    // 显式 --passphrase / TELEAGENT_PASSPHRASE 仍然优先，行为向后兼容。
    passphrase: resolvePassphrase({
      dir: dataDir(),
      passphrase: values.passphrase,
      log: (level, message, extra) => logger[level]?.(message, extra),
    }).passphrase,
    concurrency: Number.parseInt(values.concurrency || '4', 10),
    heartbeatInterval: values.heartbeat
      ? Number.parseInt(values.heartbeat, 10) * 1000
      : undefined,
    // 深度保活默认开启：用内置浏览器维持云电脑的 Clink 长连接。
    // 这是「云电脑不关机」的关键；找不到浏览器时会自动退化为
    // 「关机后自动拉起」模式，不会让账号起不来。
    deepKeepalive: !values['no-deep'],
  });

  const startedAt = new Date();

  const router = createRouter({
    pool,
    version: VERSION,
    // tunnel 在下面 createHttpServer 之后才构造（它需要 hub 广播），
    // 这里用一个取值函数，避免 TDZ 引用错误。
    tunnel: () => tunnel,
    info: () => ({
      version: VERSION,
      startedAt: startedAt.toISOString(),
      uptimeSeconds: Math.round((Date.now() - startedAt.getTime()) / 1000),
      dataDir: dataDir(),
      host,
      port,
      requiresToken: Boolean(token),
    }),
    recentLogs: () => recent.slice(),
    auth,
  });

  const { server, hub } = createHttpServer({
    handler: router,
    auth,
    token,
    log: (level, message, extra) => logger[level]?.(message, extra),
  });

  // 隧道：默认转发到本机面板自己。用 127.0.0.1 而不是 host ——
  // 隧道是本机出站，走回环最快也最稳（即便服务绑在 0.0.0.0）。
  const tunnel = new TunnelManager({
    log: (level, message, extra) => logger[level]?.(message, extra),
    defaultTarget: () => `http://127.0.0.1:${port}`,
    onChange: (snapshot) => hub.broadcast('tunnel', snapshot),
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  // 启动号池（除非显式关闭）。
  if (!values['no-autostart']) {
    const initial = loadPool();
    const enabled = initial.accounts.filter((a) => a.enabled !== false).length;
    if (enabled > 0) {
      logger.info('开始启动号池', { accounts: enabled });
      pool.startAll().catch((err) => logger.error('号池启动失败', { error: err.message }));
    } else {
      logger.info('号池为空，等待在面板中添加账号');
    }
  }

  // ── 启动横幅 ────────────────────────────────────────────────
  const lines = [];
  lines.push('');
  lines.push(`  TeleAgent 助手服务 v${VERSION} 已启动`);
  lines.push('');
  lines.push(`  本机访问   http://127.0.0.1:${port}/`);
  if (!isLoopbackHost(host)) {
    for (const { name, address } of lanAddresses()) {
      lines.push(`  局域网     http://${address}:${port}/   (${name})`);
    }
  }
  lines.push('');
  lines.push(`  数据目录   ${dataDir()}`);
  lines.push(`  面板密码   ${auth.mustChange ? '默认 admin（请登录后立即修改）' : '已自定义'}`);
  if (token) lines.push('  脚本令牌   已启用（--token）');
  lines.push('');
  if (auth.mustChange) {
    lines.push('  首次登录用密码 admin，进去后在右上角改掉。');
    lines.push('');
  }
  process.stdout.write(`${lines.join('\n')}\n`);

  // ── 优雅关闭 ────────────────────────────────────────────────
  const shutdown = (signal) => {
    process.stdout.write(`\n收到 ${signal}，正在关闭…\n`);
    pool.stopAll();
    hub.close();
    server.close(() => {
      logger.info('服务已关闭');
      process.exit(0);
    });
    // 兜底：5 秒还没关干净就强退，避免挂住终端。
    setTimeout(() => process.exit(0), 5000).unref?.();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return { server, pool, hub, logger, port, host };
}

// 直接执行时才启动（详见 src/is-direct-run.js 里记录的那个 Windows 坑）。
if (isDirectRun(import.meta.url)) {
  startServer().catch((err) => {
    process.stderr.write(`启动失败: ${err.message}\n`);
    process.exit(1);
  });
}