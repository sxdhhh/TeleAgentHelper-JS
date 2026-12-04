/**
 * 面板登录：密码鉴权 + 可修改密码。
 *
 * ## 为什么不再用 token
 *
 * token 是给脚本用的（`--token` 仍保留）。但人打开面板时，让他在网页里
 * 粘贴一串 32 位随机字符是反人类的 —— 记不住、抄不对、还得存在书签里。
 * 面板面向的是「装在自己机器上、自己用」的场景，一个密码就够了。
 *
 * ## 安全模型
 *
 * - 密码用 scrypt 派生后存盘（salt 随机、参数按当前机器能力取），不存明文
 * - 首次启动自动建默认密码 `admin`，并标记 `mustChange` —— 面板会一直提醒改
 * - 登录成功发一个随机会话 token（内存态，不落盘），有效期 7 天、滑动续期
 * - 会话 token 复用原来的 `Authorization: Bearer` 与 `?token=` 通道，
 *   所以 SSE 的 EventSource 也能用（它不能自定义请求头）
 * - 登录失败有速率限制：同一来源连续失败会指数退避，挡住在线爆破
 *
 * ## 会话为什么不落盘
 *
 * 落盘意味着「重启服务 = 用户要重新登录」变成「重启服务 = 攻击者偷到的
 * 会话文件还能用」。这里选择前者：服务重启就重新登录，代价很小。
 */

import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** 默认密码。首次启动用它，并强制提示修改。 */
export const DEFAULT_PASSWORD = 'admin';

/** 密码最短长度。 */
const MIN_PASSWORD_LENGTH = 4;

/** 会话有效期（毫秒）：7 天。 */
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** scrypt 参数。N=2^15 在常见机器上约 60~120ms，挡爆破够用又不卡手。 */
const SCRYPT_N = 1 << 15;
const SCRYPT_r = 8;
const SCRYPT_p = 1;
const KEY_LEN = 64;

/** 登录失败退避：同一来源连续失败 n 次后锁 n 秒，上限 5 分钟。 */
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const FAIL_LOCK_BASE_MS = 1000;
const FAIL_LOCK_MAX_MS = 5 * 60 * 1000;

/**
 * 密码文件路径。
 *
 * @param {string} dir 数据目录
 */
function authPath(dir) {
  return join(dir, 'panel-auth.json');
}

/**
 * 用 scrypt 派生密码哈希。
 *
 * @param {string} password
 * @param {Buffer} salt
 */
function derive(password, salt) {
  return scryptSync(password.normalize('NFKC'), salt, KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_r,
    p: SCRYPT_p,
    // scrypt 需要 maxmem 显式放宽，否则 N=2^15 会报内存上限。
    maxmem: 128 * SCRYPT_N * SCRYPT_r * 2,
  });
}

/**
 * 读取或初始化密码文件。
 *
 * @param {string} dir
 * @param {(level: string, msg: string, extra?: object) => void} log
 */
function loadOrInit(dir, log) {
  const path = authPath(dir);
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'));
      if (parsed?.v === 1 && parsed.salt && parsed.hash) {
        return {
          salt: Buffer.from(parsed.salt, 'base64'),
          hash: Buffer.from(parsed.hash, 'base64'),
          mustChange: Boolean(parsed.mustChange),
        };
      }
      log('warn', '密码文件格式不认识，重建为默认密码', { path });
    } catch (err) {
      // 文件坏了不该让服务起不来：重建默认密码，并明确告知。
      log('warn', '密码文件损坏，已重置为默认密码', { path, error: err.message });
    }
  }

  const salt = randomBytes(16);
  const hash = derive(DEFAULT_PASSWORD, salt);
  save(dir, { salt, hash, mustChange: true });
  log('info', '已创建面板默认密码（请登录后立即修改）', { path });
  return { salt, hash, mustChange: true };
}

/**
 * 写密码文件（权限 0600）。
 *
 * @param {string} dir
 * @param {{salt: Buffer, hash: Buffer, mustChange: boolean}} data
 */
function save(dir, { salt, hash, mustChange }) {
  const path = authPath(dir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        v: 1,
        salt: salt.toString('base64'),
        hash: hash.toString('base64'),
        mustChange,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  try {
    chmodSync(path, 0o600);
  } catch {
    // Windows 上 chmod 无效，忽略。
  }
}

/**
 * 创建鉴权器。
 *
 * @param {object} options
 * @param {string} options.dir 数据目录
 * @param {(level: string, msg: string, extra?: object) => void} [options.log]
 */
export function createAuth({ dir, log = () => {} }) {
  const record = loadOrInit(dir, log);

  /** @type {Map<string, {expiresAt: number}>} 会话 token → 过期时间 */
  const sessions = new Map();

  /** @type {Map<string, {count: number, until: number, last: number}>} 来源 → 失败计数 */
  const failures = new Map();

  /** 清理过期会话，避免长时间运行后内存慢慢涨。 */
  function sweep() {
    const now = Date.now();
    for (const [token, info] of sessions) {
      if (info.expiresAt <= now) sessions.delete(token);
    }
  }

  /**
   * 登录：校验密码，成功返回会话 token。
   *
   * @param {string} password
   * @param {string} [source] 来源标识（IP），用于失败退避
   * @returns {{ok: true, token: string, mustChange: boolean} | {ok: false, error: string, retryAfter?: number}}
   */
  function login(password, source = 'default') {
    const now = Date.now();

    // 先看这个来源是否还在退避期内。
    const fail = failures.get(source);
    if (fail && fail.until > now) {
      return {
        ok: false,
        error: '密码错误次数过多，请稍后再试',
        retryAfter: Math.ceil((fail.until - now) / 1000),
      };
    }
    // 退避窗口过期，重置计数。
    if (fail && now - fail.last > FAIL_WINDOW_MS) {
      failures.delete(source);
    }

    const input = String(password ?? '');
    const hash = derive(input, record.salt);
    const ok = hash.length === record.hash.length && timingSafeEqual(hash, record.hash);

    if (!ok) {
      const prev = failures.get(source)?.count ?? 0;
      const count = prev + 1;
      // 第 3 次开始退避：1s, 2s, 4s… 上限 5 分钟。
      const lock =
        count >= 3
          ? Math.min(FAIL_LOCK_BASE_MS * 2 ** (count - 3), FAIL_LOCK_MAX_MS)
          : 0;
      failures.set(source, { count, until: now + lock, last: now });
      log('warn', '面板密码错误', { source, count });
      return {
        ok: false,
        error: lock ? `密码错误，请 ${Math.ceil(lock / 1000)} 秒后再试` : '密码不正确',
        retryAfter: lock ? Math.ceil(lock / 1000) : undefined,
      };
    }

    failures.delete(source);
    sweep();

    const token = randomBytes(32).toString('base64url');
    sessions.set(token, { expiresAt: now + SESSION_TTL_MS });
    log('info', '面板登录成功', { source });
    return { ok: true, token, mustChange: record.mustChange };
  }

  /**
   * 校验会话 token，顺带滑动续期。
   *
   * @param {string} token
   */
  function check(token) {
    if (!token) return false;
    const info = sessions.get(token);
    if (!info) return false;
    const now = Date.now();
    if (info.expiresAt <= now) {
      sessions.delete(token);
      return false;
    }
    // 滑动续期：用一次就往后推，避免用着用着突然掉线。
    info.expiresAt = now + SESSION_TTL_MS;
    return true;
  }

  /**
   * 退出登录。
   *
   * @param {string} token
   */
  function logout(token) {
    sessions.delete(token);
  }

  /**
   * 改密码。改完把所有会话踢掉，强制重新登录（包括自己）。
   *
   * @param {string} oldPassword
   * @param {string} newPassword
   */
  function changePassword(oldPassword, newPassword) {
    const oldHash = derive(String(oldPassword ?? ''), record.salt);
    const match =
      oldHash.length === record.hash.length && timingSafeEqual(oldHash, record.hash);
    if (!match) return { ok: false, error: '原密码不正确' };

    const next = String(newPassword ?? '');
    if (next.length < MIN_PASSWORD_LENGTH) {
      return { ok: false, error: `新密码至少 ${MIN_PASSWORD_LENGTH} 位` };
    }
    if (next === String(oldPassword)) {
      return { ok: false, error: '新密码不能和原密码相同' };
    }

    const salt = randomBytes(16);
    const hash = derive(next, salt);
    record.salt = salt;
    record.hash = hash;
    record.mustChange = false;
    save(dir, record);

    // 改完密码所有会话失效：这是安全底线，别人偷到的 token 也一起作废。
    sessions.clear();
    log('info', '面板密码已修改，所有会话已失效');
    return { ok: true };
  }

  return {
    login,
    check,
    logout,
    changePassword,
    /** 当前是否还是默认密码（面板据此强制引导改密）。 */
    get mustChange() {
      return record.mustChange;
    },
    /** 活跃会话数（诊断用）。 */
    get sessionCount() {
      return sessions.size;
    },
  };
}