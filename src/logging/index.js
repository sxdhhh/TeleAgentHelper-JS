/**
 * 日志与脱敏。
 *
 * 脱敏不是可选项：日志里会混进 x-token、cookie、账号密码。
 * Go 版有 `logging/redact.go`，这里做等价实现 —— 任何形如 token 的
 * 长串都会被替换成 `前4位…后4位`。
 */

import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { logDir } from '../storage/index.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/** 单文件上限 5MB，超过就轮转一次。 */
const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** 需要脱敏的键名（小写比较）。 */
const SENSITIVE_KEYS = new Set([
  'token',
  'xtoken',
  'x-token',
  'accessToken',
  'accesstoken',
  'password',
  'passwd',
  'pwd',
  'cookie',
  'authorization',
  'secret',
  'secretkey',
  'captchaverification',
  'pointjson',
  'encryptedkeyiv',
  'ciphertext',
  'tag',
]);

/**
 * 判断字符串是否像凭据。
 *
 * 三类：JWT（三段 base64url）、`tenant:jwt`、以及各种前缀的固定长度密钥。
 */
function looksSensitive(value) {
  if (value.length < 16) return false;
  // JWT：三段 base64url。第三段（签名）可能很短甚至为空（alg=none），
  // 所以只要求首段像 JSON 头、第二段非空，不要给第三段设长度门槛 ——
  // 设了就会漏掉短签名 token，而它们同样能用。
  const parts = value.split('.');
  if (parts.length === 3 && parts[0].startsWith('ey') && parts[0].length >= 8 && parts[1].length >= 2) {
    return true;
  }
  // `<tenant>:<jwt>`
  const colon = value.lastIndexOf(':');
  if (colon > 0 && colon < value.length - 1) {
    const tail = value.slice(colon + 1);
    const tailParts = tail.split('.');
    if (tailParts.length === 3 && tailParts[0].startsWith('ey') && tailParts[0].length >= 8) {
      return true;
    }
  }
  // 各家固定前缀的密钥
  if (/^(ghp_|github_pat_|sk-)[A-Za-z0-9_-]{16,}$/.test(value)) return true;
  return false;
}

/** 把敏感串压成 `前4…后4`。 */
function mask(value) {
  if (value.length <= 12) return '***';
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/**
 * 递归脱敏。
 *
 * @param {unknown} value
 * @param {number} [depth] 防止自引用导致栈溢出
 */
export function redact(value, depth = 0) {
  if (depth > 6) return '[depth]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return looksSensitive(value) ? mask(value) : value;
  }
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1));

  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (SENSITIVE_KEYS.has(key.toLowerCase())) {
      out[key] = typeof item === 'string' && item ? mask(item) : '***';
    } else {
      out[key] = redact(item, depth + 1);
    }
  }
  return out;
}

/** 时间戳，本地时区，便于和用户看到的界面对齐。 */
function stamp() {
  const now = new Date();
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  return (
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
    `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.` +
    `${pad(now.getMilliseconds(), 3)}`
  );
}

/** 日志器。 */
export class Logger {
  /**
   * @param {object} [options]
   * @param {string} [options.level] debug/info/warn/error/silent
   * @param {string} [options.file] 日志文件路径；不给则只输出到控制台
   * @param {boolean} [options.console] 是否同时写 stderr
   * @param {(line: string) => void} [options.sink] 额外的输出目标（GUI 用）
   */
  constructor(options = {}) {
    this.level = LEVELS[options.level] ?? LEVELS.info;
    this.file = options.file || null;
    this.toConsole = options.console !== false;
    this.sink = options.sink || null;
    if (this.file) {
      const dir = this.file.slice(0, this.file.lastIndexOf('/')) || '.';
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
  }

  /** 默认日志器：写到数据目录下的 logs/teleagent.log。 */
  static default(options = {}) {
    return new Logger({ file: join(logDir(), 'teleagent.log'), ...options });
  }

  #rotateIfNeeded() {
    if (!this.file || !existsSync(this.file)) return;
    try {
      if (statSync(this.file).size < MAX_LOG_BYTES) return;
      renameSync(this.file, `${this.file}.1`);
    } catch {
      // 轮转失败不该影响主流程。
    }
  }

  #write(level, message, extra) {
    if (LEVELS[level] < this.level) return;
    const parts = [stamp(), level.toUpperCase().padEnd(5), message];
    if (extra && Object.keys(extra).length > 0) {
      parts.push(JSON.stringify(redact(extra)));
    }
    const line = parts.join(' ');

    if (this.toConsole) {
      // 统一走 stderr，避免污染 stdout 的结构化输出（JSON 模式）。
      process.stderr.write(`${line}\n`);
    }
    if (this.sink) this.sink(line);
    if (this.file) {
      this.#rotateIfNeeded();
      try {
        appendFileSync(this.file, `${line}\n`, { mode: 0o600 });
      } catch {
        // 磁盘满/权限问题不该让程序崩。
      }
    }
  }

  debug(message, extra) {
    this.#write('debug', message, extra);
  }

  info(message, extra) {
    this.#write('info', message, extra);
  }

  warn(message, extra) {
    this.#write('warn', message, extra);
  }

  error(message, extra) {
    this.#write('error', message, extra);
  }

  /** 供依赖注入用的函数式接口。 */
  fn() {
    return (level, message, extra) => this.#write(level, message, extra);
  }
}

export { LEVELS, mask, looksSensitive };