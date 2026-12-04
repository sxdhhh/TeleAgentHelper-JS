#!/usr/bin/env node
/**
 * TeleAgent 助手命令行。
 *
 * 命令与 Go 版对齐：login / qrlogin / status / refresh / signin /
 * keepalive / instance / daemon / logout / help。
 *
 * 输出策略：默认给人看的表格，加 --json 输出结构化结果（供脚本消费）。
 */

import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';

import { isDirectRun } from '../is-direct-run.js';

import { TeleAgentClient, parsePoints, activityCompleted, pickSignInActivity } from '../teleagent/client.js';
import { passwordLogin } from '../teleagent/login.js';
import { Runtime } from '../runtime.js';
import { normalizeSession, sessionValid } from '../teleagent/session.js';
import { HelperError, isSessionExpired } from '../teleagent/errors.js';
import { Logger } from '../logging/index.js';
import {
  deleteCredential,
  deleteSession,
  loadCredential,
  loadSession,
  saveCredential,
  saveSession,
  sessionPath,
} from '../storage/index.js';

const USAGE = `用法: teleagent <命令> [选项]

命令:
  login        账号密码登录（自动过滑块）
  status       查看账号 / 签到 / 实例状态
  refresh      只刷新积分余额
  signin       立即执行一次签到
  keepalive    执行一次保活心跳
  instance     实例操作: start | restart | connect
  daemon       常驻：保活 + 签到 + 自动续期
  logout       退出账号（删除本地会话与保存的密码）
  help         显示本帮助

通用选项:
  -u, --username <账号>    登录账号
  -p, --password <密码>    登录密码（不给则交互输入）
      --json               输出 JSON
      --verbose            输出 debug 日志
      --data-dir <目录>    覆盖数据目录

login 选项:
      --save               保存账号密码（下次可自动重新登录）
      --passphrase <口令>  保存/读取凭据用的口令

daemon 选项:
      --instance <ID>      指定保活实例
      --interval <秒>      心跳间隔，默认 30
      --no-autostart       实例停止时不自动拉起

instance 选项:
      --id <实例ID>        目标实例
`;

/** 读一行（隐藏回显需要终端支持，这里只做普通读取）。 */
function readLine(prompt) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.question(prompt, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

/** 安全读密码：能关回显就关，关不掉就退化成普通读取。 */
async function readPassword(prompt) {
  process.stderr.write(prompt);
  const stdin = process.stdin;
  const canHide = stdin.isTTY && typeof stdin.setRawMode === 'function';

  if (!canHide) {
    const line = await readLine('');
    return line;
  }

  return new Promise((resolve) => {
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    const onData = (char) => {
      switch (char) {
        case '\n':
        case '\r':
        case '\u0004':
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stderr.write('\n');
          resolve(value);
          break;
        case '\u0003':
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stderr.write('\n');
          process.exit(130);
          break;
        case '\u007f':
        case '\b':
          value = value.slice(0, -1);
          break;
        default:
          value += char;
      }
    };
    stdin.on('data', onData);
  });
}

/** 解析参数。允许位置参数（instance start / restart）。 */
function parse(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      username: { type: 'string', short: 'u' },
      password: { type: 'string', short: 'p' },
      json: { type: 'boolean', default: false },
      verbose: { type: 'boolean', default: false },
      'data-dir': { type: 'string' },
      save: { type: 'boolean', default: false },
      passphrase: { type: 'string' },
      instance: { type: 'string' },
      interval: { type: 'string' },
      'no-autostart': { type: 'boolean', default: false },
      id: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  return { values, positionals };
}

/** 载入本机会话；没有就提示先登录。 */
function requireSession() {
  const raw = loadSession();
  if (!raw) {
    throw new HelperError('NO_SESSION', '本机还没有登录会话，先执行：teleagent login');
  }
  return normalizeSession(raw);
}

/** 打印表格。 */
function table(rows) {
  const width = rows.reduce((max, [k]) => Math.max(max, k.length), 0);
  for (const [key, value] of rows) {
    process.stdout.write(`${key.padEnd(width)}  ${value}\n`);
  }
}

/** 人类可读的时间差。 */
function humanRemaining(expiresAt) {
  if (!expiresAt) return '未知';
  const ms = new Date(expiresAt).getTime() - Date.now();
  if (Number.isNaN(ms)) return '未知';
  if (ms <= 0) return '已过期';
  const hours = Math.floor(ms / 3_600_000);
  if (hours >= 24) return `${Math.floor(hours / 24)} 天 ${hours % 24} 小时`;
  const minutes = Math.floor((ms % 3_600_000) / 60_000);
  return `${hours} 小时 ${minutes} 分`;
}

/** login 命令。 */
async function cmdLogin(values, logger) {
  const username = values.username || (await readLine('账号: ')).trim();
  if (!username) throw new HelperError('CREDENTIALS_REQUIRED', '账号不能为空');
  const password = values.password || (await readPassword('密码: '));
  if (!password) throw new HelperError('CREDENTIALS_REQUIRED', '密码不能为空');

  logger.info('开始登录', { username });
  const session = await passwordLogin({ username, password });
  saveSession(session);
  logger.info('登录成功', { account: session.accountName || username });

  // 可选：保存凭据（用口令加密），供 daemon 自动重登。
  if (values.save) {
    const passphrase = values.passphrase || (await readPassword('设置凭据口令: '));
    if (!passphrase) {
      logger.warn('未提供口令，跳过保存账号密码');
    } else {
      saveCredential({ username, password }, passphrase);
      logger.info('账号密码已加密保存');
    }
  }

  if (values.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          account: session.accountName,
          accountId: session.accountId,
          expiresAt: session.expiresAt,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    table([
      ['账号', session.accountName || username],
      ['账号 ID', session.accountId || '-'],
      ['有效期至', session.expiresAt || '未知'],
      ['剩余', humanRemaining(session.expiresAt)],
      ['会话文件', sessionPath()],
    ]);
  }
  return 0;
}

/** status 命令。 */
async function cmdStatus(values, logger) {
  const session = requireSession();
  const client = new TeleAgentClient({ session });

  const rows = [];
  rows.push(['账号', session.accountName || session.accountId || '-']);
  rows.push(['登录态', sessionValid(session) ? '有效' : '已过期']);
  rows.push(['有效期至', session.expiresAt || '未知']);
  rows.push(['剩余', humanRemaining(session.expiresAt)]);

  let points = null;
  let instances = [];
  let signin = null;
  const errors = [];

  // 三件事并发拉，任何一个失败都不该拖垮其它两项的展示。
  const [centerResult, instanceResult, taskResult] = await Promise.allSettled([
    client.userCenter(),
    client.instances(),
    client.dayTask(),
  ]);

  if (centerResult.status === 'fulfilled') points = parsePoints(centerResult.value);
  else errors.push(`积分: ${centerResult.reason?.message}`);

  if (instanceResult.status === 'fulfilled') instances = instanceResult.value;
  else errors.push(`实例: ${instanceResult.reason?.message}`);

  if (taskResult.status === 'fulfilled') {
    const activity = pickSignInActivity(taskResult.value);
    signin = activity
      ? {
          text: activity.action_text || '',
          completed: activityCompleted(activity),
        }
      : null;
  } else {
    errors.push(`签到: ${taskResult.reason?.message}`);
  }

  rows.push(['积分', points === null ? '-' : String(points)]);
  rows.push(['今日签到', signin ? (signin.completed ? '已领取' : signin.text || '未领取') : '未知']);
  rows.push([
    '实例',
    instances.length === 0
      ? '无'
      : `${instances.length} 个（${instances
          .map((i) => `${i.id}:${i.status === 100 ? '运行中' : `状态 ${i.status}`}`)
          .join(', ')}）`,
  ]);

  if (values.json) {
    process.stdout.write(
      `${JSON.stringify({ ok: true, points, instances, signin, errors }, null, 2)}\n`,
    );
  } else {
    table(rows);
    if (errors.length > 0) {
      process.stderr.write('\n部分信息获取失败:\n');
      for (const line of errors) process.stderr.write(`  - ${line}\n`);
    }
  }

  // 登录态过期时给非零退出码，方便脚本判断。
  return sessionValid(session) ? 0 : 2;
}

/** refresh 命令：只刷余额。 */
async function cmdRefresh(values) {
  const session = requireSession();
  const client = new TeleAgentClient({ session });
  const center = await client.userCenter();
  const points = parsePoints(center);
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, points }, null, 2)}\n`);
  } else {
    process.stdout.write(`当前积分: ${points}\n`);
  }
  return 0;
}

/** signin 命令。 */
async function cmdSignin(values, logger) {
  const session = requireSession();
  const runtime = new Runtime({
    session,
    log: logger.fn(),
    onSessionChange: (s) => saveSession(s),
  });
  const result = await runtime.signinOnce();

  if (values.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
  } else if (result.already) {
    process.stdout.write('今日登录积分已领取，无需重复领取\n');
    process.stdout.write(`当前积分: ${result.pointsAfter}\n`);
  } else {
    process.stdout.write('已领取今日登录积分\n');
    process.stdout.write(`积分: ${result.pointsBefore} → ${result.pointsAfter}\n`);
  }
  return 0;
}

/** keepalive 命令：单次。 */
async function cmdKeepalive(values, logger) {
  const session = requireSession();
  const runtime = new Runtime({
    session,
    instanceId: values.instance,
    log: logger.fn(),
    onSessionChange: (s) => saveSession(s),
  });
  const state = await runtime.keepaliveOnce();
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, ...state }, null, 2)}\n`);
  } else {
    table([
      ['实例', state.instanceId || '-'],
      ['状态', state.running ? '运行中' : `状态 ${state.status}`],
      ['最后心跳', state.lastHeartbeat || '-'],
      ['启动次数', String(state.startAttempts)],
    ]);
  }
  return 0;
}

/** instance 命令。 */
async function cmdInstance(values, positionals) {
  const action = positionals[0];
  const id = values.id;
  if (!action) throw new HelperError('BAD_ARGS', '用法: teleagent instance <start|restart|connect> --id <实例ID>');
  if (!id) throw new HelperError('MISSING_INSTANCE', '需要 --id 指定实例');

  const session = requireSession();
  const client = new TeleAgentClient({ session });

  switch (action) {
    case 'start':
      await client.start(id);
      process.stdout.write(`已发起启动: ${id}\n`);
      break;
    case 'restart':
      await client.restart(id);
      process.stdout.write(`已发起重启: ${id}\n`);
      break;
    case 'connect': {
      const url = await client.connect(id);
      if (values.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, url }, null, 2)}\n`);
      } else {
        process.stdout.write(`${url}\n`);
        process.stderr.write('注意: 该地址带一次性 token，仅本次有效，不要转发。\n');
      }
      break;
    }
    default:
      throw new HelperError('BAD_ARGS', `未知操作: ${action}`);
  }
  return 0;
}

/** daemon 命令。 */
async function cmdDaemon(values, logger) {
  const session = requireSession();

  const intervalSeconds = values.interval ? Number.parseInt(values.interval, 10) : 0;
  if (values.interval && (!Number.isFinite(intervalSeconds) || intervalSeconds < 5)) {
    throw new HelperError('BAD_ARGS', '--interval 至少 5 秒');
  }

  const runtime = new Runtime({
    session,
    instanceId: values.instance,
    heartbeatInterval: intervalSeconds ? intervalSeconds * 1000 : undefined,
    autoStart: !values['no-autostart'],
    log: logger.fn(),
    onSessionChange: (s) => saveSession(s),
    // 自动重登：需要事先用 login --save 保存过凭据。
    relogin: async () => {
      const passphrase = process.env.TELEAGENT_PASSPHRASE;
      if (!passphrase) return null;
      return loadCredential(passphrase);
    },
  });

  const shutdown = () => {
    logger.info('收到退出信号，正在停止');
    runtime.stop();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  logger.info('守护启动', {
    account: session.accountName || session.accountId,
    heartbeat: intervalSeconds || 30,
  });

  const result = await runtime.runDaemon();
  if (!result.ok) {
    logger.error('守护退出', { reason: result.reason });
    process.stderr.write(`${result.reason}\n`);
    return 1;
  }
  return 0;
}

/** logout 命令。 */
async function cmdLogout(values) {
  deleteSession();
  deleteCredential();
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ ok: true }, null, 2)}\n`);
  } else {
    process.stdout.write('已退出账号：本地会话与保存的密码都已删除\n');
  }
  return 0;
}

/** 主入口。 */
async function main(argv) {
  const { values, positionals } = parse(argv);

  if (values['data-dir']) process.env.TELEAGENT_DATA_DIR = values['data-dir'];

  const command = positionals[0] || 'help';
  if (command === 'help' || values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const logger = Logger.default({
    level: values.verbose ? 'debug' : values.json ? 'warn' : 'info',
    // JSON 模式下不往 stderr 写常规日志，避免干扰调用方。
    console: !values.json || values.verbose,
  });

  try {
    switch (command) {
      case 'login':
        return await cmdLogin(values, logger);
      case 'status':
        return await cmdStatus(values, logger);
      case 'refresh':
        return await cmdRefresh(values);
      case 'signin':
        return await cmdSignin(values, logger);
      case 'keepalive':
        return await cmdKeepalive(values, logger);
      case 'instance':
        return await cmdInstance(values, positionals.slice(1));
      case 'daemon':
        return await cmdDaemon(values, logger);
      case 'logout':
        return await cmdLogout(values);
      default:
        process.stderr.write(`未知命令: ${command}\n\n${USAGE}`);
        return 1;
    }
  } catch (err) {
    // 统一错误出口：把可操作的信息给用户，不打印栈（除非 --verbose）。
    if (values.json) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, error: err.message, code: err.code || '' }, null, 2)}\n`,
      );
    } else {
      process.stderr.write(`错误: ${err.message}\n`);
      if (values.verbose && err.stack) process.stderr.write(`${err.stack}\n`);
    }

    if (isSessionExpired(err)) {
      process.stderr.write('提示: 登录态已失效，请重新执行 teleagent login\n');
      return 2;
    }
    return 1;
  }
}

// 只有直接执行时才跑 main（被 import 时不要执行）。
// 用 isDirectRun 而不是 `file://${argv[1]}` —— 后者在 Windows 上恒为假。
if (isDirectRun(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code ?? 0;
  });
}

export { main, USAGE };