/**
 * 登录态续期。
 *
 * `token-refresh` 是网页端/桌面端共用接口。这里保留 Go 版对三种结果的区分，
 * 因为它们的**用户应对方式完全不同**：
 *
 * | 返回 | 含义 | 应对 |
 * |---|---|---|
 * | 成功 | 拿到新 token 与新的过期时间 | 写回本地 |
 * | 40115（rotated） | 服务端已无该会话记录，token 无法再延长，但**过期前仍可用** | 继续用，只是不再续期 |
 * | 40112–40116 | 必须重新登录 | 走登录流程 |
 *
 * 把 40115 当「失效」处理会白白触发重新登录（可能触发风控），所以必须分开。
 */

import {
  DEFAULT_APP_VERSION,
  ERR_SESSION_EXPIRED,
  HelperError,
  isSessionExpired,
} from './errors.js';
import { newToken, normalizeSession, parseTokenMeta } from './session.js';

const TOKEN_REFRESH_PATH = '/superCowork/sapi/cowork/auth/token-refresh';

/** 服务端允许的会话最长寿命（约 90 天）。 */
const REFRESH_ABSOLUTE_LIMIT_MS = 90 * 24 * 60 * 60 * 1000;

/** `expiresIn` 异常时的兜底有效期：7 天。 */
const DEFAULT_REFRESH_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 表示「会话已被轮换、不可再续期」的业务码。 */
const ROTATED_CODE = '40115';

/** 表示「必须重新登录」的业务码。 */
const REAUTH_CODES = new Set(['40112', '40113', '40114', '40115', '40116']);

/** 续期接口认为会话不存在 —— token 过期前仍可用。 */
export class RefreshUnavailableError extends HelperError {
  constructor(message = '登录态无法续期（服务器已无该会话记录），当前 token 在过期前仍可用') {
    super('REFRESH_UNAVAILABLE', message);
    this.name = 'RefreshUnavailableError';
  }
}

/** 服务端认的操作系统标识。 */
function osName() {
  switch (process.platform) {
    case 'win32':
      return 'win32';
    case 'darwin':
      return 'darwin';
    default:
      return 'linux';
  }
}

/** 去掉 `<tenant>:` 前缀，便于与服务端返回的裸 JWT 比较。 */
function rawToken(token) {
  const trimmed = String(token ?? '').trim();
  const index = trimmed.lastIndexOf(':');
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

/** 把 `expiresIn` 秒换算成毫秒有效期；异常值退回 7 天，上限 90 天。 */
function refreshExpiry(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return DEFAULT_REFRESH_TTL_MS;
  return Math.min(seconds * 1000, REFRESH_ABSOLUTE_LIMIT_MS);
}

/**
 * 续期一次。
 *
 * 成功时客户端内的会话会被替换成新的，并返回会话副本。
 *
 * @param {import('./client.js').TeleAgentClient} client
 * @param {AbortSignal} [signal]
 * @returns {Promise<import('./session.js').SessionData>}
 */
export async function refreshSession(client, signal) {
  const current = client.getSession();
  if (!String(current.token ?? '').trim()) {
    throw new HelperError(ERR_SESSION_EXPIRED, '登录状态已失效，请重新登录');
  }

  // 桌面端续期用真实 OS 标识覆盖 X-OS-Type，其余头沿用登录态。
  const headers = client.applyHeaders({
    'X-OS-Type': osName(),
    'X-Timestamp': String(Math.floor(client.now().getTime() / 1000)),
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), client.timeout);
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', () => controller.abort(), { once: true });
  }

  let response;
  try {
    response = await fetch(`${client.origin}${TOKEN_REFRESH_PATH}`, {
      method: 'POST',
      headers,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    if (err?.name === 'AbortError') {
      throw new HelperError('REFRESH_ABORTED', `续期请求超时：${TOKEN_REFRESH_PATH}`);
    }
    throw new HelperError('REFRESH_NETWORK', `续期请求失败：${err?.message || err}`);
  }
  clearTimeout(timer);

  const text = await response.text();
  let env = null;
  try {
    env = text.trim() ? JSON.parse(text) : {};
  } catch {
    env = null;
  }

  const code = env?.code === undefined ? '' : String(env.code).trim();

  // HTTP 401：40115 表示「会话被轮换」而非「必须重登」。
  if (response.status === 401) {
    if (code === ROTATED_CODE) throw new RefreshUnavailableError();
    throw new HelperError(ERR_SESSION_EXPIRED, '登录状态已失效，请重新登录');
  }

  if (!env) {
    throw new HelperError(
      'REFRESH_BAD_RESPONSE',
      `续期响应不是 JSON（HTTP ${response.status}）`,
    );
  }

  // 非 2xx 或业务码非成功
  const okCode = code === '' || code === '0' || code === '200';
  if (response.status < 200 || response.status >= 300 || !okCode) {
    if (code === ROTATED_CODE) throw new RefreshUnavailableError();
    if (REAUTH_CODES.has(code)) {
      throw new HelperError(ERR_SESSION_EXPIRED, `登录状态已失效（${code}），请重新登录`);
    }
    throw new HelperError(
      'REFRESH_FAILED',
      `续期失败（HTTP ${response.status}${code ? `/${code}` : ''}）：${env.message || env.msg || ''}`,
    );
  }

  const data = env.data ?? {};
  const now = client.now();

  const next = normalizeSession({
    ...current,
    appVersion: current.appVersion || DEFAULT_APP_VERSION,
  });
  next.capturedAt = now.toISOString();

  const serverToken = String(data.accessToken ?? '').trim();
  if (serverToken && serverToken !== rawToken(current.token)) {
    next.token = newToken(serverToken, next.tenant);
  } else {
    next.token = String(current.token ?? '').trim();
  }

  let expiresAt = new Date(now.getTime() + refreshExpiry(Number(data.expiresIn)));
  const absolute = Number(data.absoluteExpiresAt);
  if (Number.isFinite(absolute) && absolute > 0) {
    const absoluteDate = new Date(absolute * 1000);
    if (absoluteDate.getTime() < expiresAt.getTime()) expiresAt = absoluteDate;
  }

  // token 自身的 exp 与 abs 才是权威值，覆盖上面按 expiresIn 估出来的。
  //
  // ## 为什么必须「不能倒退」
  //
  // 实测（真机账号）：
  //   登录拿到的 token   exp = 29 天后，abs = 90 天后
  //   续期拿到的 token   exp = **7 天后**，abs = 90 天后（不变）
  // 也就是说续期接口发的是 **7 天短票**，而登录发的是 29 天长票。
  // 如果直接把新 exp 当成新到期时间，用户点一下「续期」，
  // 剩余天数会从 29 天掉到 7 天 —— 续期反而缩短了有效期。
  //
  // 正确做法：取「旧到期时间」与「新 token 的 exp」中较晚的那个，
  // 再用 abs 封顶。这样续期永远只会延长或保持不变，绝不会倒退。
  try {
    const meta = parseTokenMeta(next.token);
    if (meta.expiresAt) {
      const tokenExp = meta.expiresAt.getTime();
      if (tokenExp > expiresAt.getTime()) expiresAt = meta.expiresAt;
    }
    if (meta.absoluteExpiresAt && meta.absoluteExpiresAt.getTime() < expiresAt.getTime()) {
      // abs 是硬上限，任何情况下都不能超过。
      expiresAt = meta.absoluteExpiresAt;
    }
  } catch {
    // token 解析不了就用服务端给的有效期。
  }

  // 与上一次的到期时间比较，取较晚者，杜绝「续期后剩余天数变少」。
  const previousExpiry = current.expiresAt ? new Date(current.expiresAt).getTime() : 0;
  if (Number.isFinite(previousExpiry) && previousExpiry > expiresAt.getTime()) {
    expiresAt = new Date(previousExpiry);
  }

  next.expiresAt = expiresAt.toISOString();
  client.setSession(next);
  return client.getSession();
}

export { osName, rawToken, refreshExpiry, ROTATED_CODE, REAUTH_CODES, TOKEN_REFRESH_PATH };

/** 判断错误是否是「不可续期但 token 仍可用」。 */
export function isRefreshUnavailable(err) {
  return err?.code === 'REFRESH_UNAVAILABLE';
}

export { isSessionExpired };