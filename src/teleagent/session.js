/**
 * 登录态：token 解析、cookie 管理、过期判断。
 *
 * token 形如 `<tenant>:<jwt>`。服务端要求带上租户前缀，裸 JWT 会被拒。
 */

import { randomUUID } from 'node:crypto';
import { DEFAULT_APP_VERSION, ERR_INVALID_TOKEN, HelperError } from './errors.js';

const SESSION_VERSION = 1;

/**
 * @typedef {object} Cookie
 * @property {string} name
 * @property {string} value
 * @property {string} [domain]
 * @property {string} [path]
 * @property {number} [expires] 秒级时间戳
 * @property {boolean} [secure]
 * @property {boolean} [httpOnly]
 */

/**
 * @typedef {object} TokenMeta
 * @property {string} tenant
 * @property {string} accountId
 * @property {string} accountName
 * @property {string} userName
 * @property {Date} [issuedAt]
 * @property {Date} [expiresAt]
 */

/**
 * @typedef {object} SessionData
 * @property {number} version
 * @property {string} token
 * @property {string} [tenant]
 * @property {string} [deviceId]
 * @property {string} [appVersion]
 * @property {string} [accountId]
 * @property {string} [accountName]
 * @property {Cookie[]} [cookies]
 * @property {string|Date} capturedAt
 * @property {string|Date} [expiresAt]
 */

/** 把任意时间值转成 Date；无效返回 null。 */
function toDate(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/** 构造一个空会话。 */
export function emptySession() {
  return {
    version: SESSION_VERSION,
    token: '',
    tenant: '',
    deviceId: '',
    appVersion: DEFAULT_APP_VERSION,
    accountId: '',
    accountName: '',
    cookies: [],
    capturedAt: new Date().toISOString(),
    expiresAt: null,
  };
}

/**
 * 解析 x-token 里的 JWT 载荷。
 *
 * @param {string} token 形如 `<tenant>:<jwt>` 或裸 JWT
 * @returns {TokenMeta}
 */
export function parseTokenMeta(token) {
  let trimmed = String(token ?? '').trim();
  const colon = trimmed.lastIndexOf(':');
  if (colon >= 0) trimmed = trimmed.slice(colon + 1);

  const segments = trimmed.split('.');
  if (segments.length !== 3) {
    throw new HelperError(ERR_INVALID_TOKEN, 'token 格式不正确');
  }

  let payload;
  try {
    // JWT 用 base64url 且不带 padding。
    payload = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8'));
  } catch {
    throw new HelperError(ERR_INVALID_TOKEN, 'token 载荷不是合法 JSON');
  }

  const meta = {
    tenant: payload.tenant || '',
    accountId: payload.accountId || '',
    accountName: payload.accountName || '',
    userName: payload.userName || '',
  };
  if (payload.iat > 0) meta.issuedAt = new Date(payload.iat * 1000);
  if (payload.exp > 0) meta.expiresAt = new Date(payload.exp * 1000);
  // `abs` 是这个登录态的**绝对上限**（实测为签发后 90 天）。
  // 续期只能把 exp 往后推，但永远推不过 abs —— 超过就得重新登录。
  if (payload.abs > 0) meta.absoluteExpiresAt = new Date(payload.abs * 1000);
  return meta;
}

/**
 * 把裸 JWT 组装成服务端要求的 `<tenant>:<jwt>`。
 *
 * @param {string} raw
 * @param {string} [tenant] 不给则从 JWT 载荷里取
 */
export function newToken(raw, tenant = '') {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  // 已经是 tenant:jwt 形式（两个点 + 一个冒号）。
  if (trimmed.split('.').length === 3 && trimmed.includes(':')) return trimmed;

  let resolved = tenant;
  if (!resolved) {
    try {
      resolved = parseTokenMeta(trimmed).tenant;
    } catch {
      resolved = '';
    }
  }
  return resolved ? `${resolved}:${trimmed}` : trimmed;
}

/** 会话是否完全没有凭据。 */
export function sessionEmpty(session) {
  return !String(session?.token ?? '').trim() && (session?.cookies?.length ?? 0) === 0;
}

/**
 * 会话是否可用于请求（只判断本地过期时间，不判断服务端是否吊销）。
 */
export function sessionValid(session, now = new Date()) {
  if (!session || sessionEmpty(session)) return false;
  if (!String(session.token ?? '').trim()) return false;
  const expiresAt = toDate(session.expiresAt);
  if (!expiresAt) return true;
  return now.getTime() < expiresAt.getTime();
}

/** 拼出 Cookie 请求头。 */
export function cookieHeader(session) {
  const cookies = session?.cookies ?? [];
  if (cookies.length === 0) return '';
  return cookies
    .filter((c) => String(c?.name ?? '').trim())
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

/** 按名字查找 cookie。 */
export function findCookie(session, name) {
  for (const cookie of session?.cookies ?? []) {
    if (cookie.name === name) return cookie.value;
  }
  return undefined;
}

/**
 * 补齐缺省字段，并从 token 推导租户与过期时间。
 *
 * 原地修改并返回同一个对象，方便链式调用。
 *
 * @param {SessionData} session
 * @returns {SessionData}
 */
export function normalizeSession(session) {
  if (!session || typeof session !== 'object') {
    return emptySession();
  }
  session.version = session.version || SESSION_VERSION;
  session.token = String(session.token ?? '').trim();
  if (!session.appVersion) session.appVersion = DEFAULT_APP_VERSION;
  if (!session.deviceId) session.deviceId = randomUUID();
  if (!Array.isArray(session.cookies)) session.cookies = [];
  if (!session.capturedAt) session.capturedAt = new Date().toISOString();

  if (!session.token) return session;

  let meta;
  try {
    meta = parseTokenMeta(session.token);
  } catch {
    // token 坏了不阻断 normalize —— 让上层按「会话不可用」处理。
    return session;
  }
  if (!session.tenant) session.tenant = meta.tenant;
  if (!session.accountId) session.accountId = meta.accountId;
  if (!session.accountName) session.accountName = meta.accountName;
  if (!session.expiresAt && meta.expiresAt) session.expiresAt = meta.expiresAt.toISOString();
  return session;
}

/**
 * 从 fetch 的 Set-Cookie 列表更新会话里的 cookies。
 *
 * fetch 的 headers.getSetCookie() 给出的是完整 `name=value; Path=/; ...` 串，
 * 这里按 RFC6265 的常用子集解析，够用且不引第三方库。
 *
 * @param {SessionData} session
 * @param {string[]} setCookieList
 * @param {string} [requestHost] 来源主机，用于给没有 Domain 的 cookie 补默认域
 */
export function absorbSetCookies(session, setCookieList, requestHost = '') {
  if (!Array.isArray(setCookieList) || setCookieList.length === 0) return session;
  if (!Array.isArray(session.cookies)) session.cookies = [];

  for (const raw of setCookieList) {
    const first = String(raw).split(';')[0];
    const eq = first.indexOf('=');
    if (eq <= 0) continue;

    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!name) continue;

    /** @type {Cookie} */
    const cookie = { name, value };

    for (const attr of String(raw).split(';').slice(1)) {
      const [rawKey, ...rest] = attr.split('=');
      const key = rawKey.trim().toLowerCase();
      const attrValue = rest.join('=').trim();
      if (key === 'domain' && attrValue) cookie.domain = attrValue.replace(/^\./, '');
      else if (key === 'path' && attrValue) cookie.path = attrValue;
      else if (key === 'expires' && attrValue) {
        const when = Date.parse(attrValue);
        if (!Number.isNaN(when)) cookie.expires = Math.floor(when / 1000);
      } else if (key === 'max-age' && attrValue) {
        const seconds = Number.parseInt(attrValue, 10);
        if (Number.isFinite(seconds)) cookie.expires = Math.floor(Date.now() / 1000) + seconds;
      } else if (key === 'secure') cookie.secure = true;
      else if (key === 'httponly') cookie.httpOnly = true;
    }

    if (!cookie.domain && requestHost) cookie.domain = requestHost;

    // 同名同域覆盖，避免反复登录后 cookie 无限堆积。
    const index = session.cookies.findIndex(
      (c) => c.name === name && (c.domain ?? '') === (cookie.domain ?? ''),
    );
    if (index >= 0) session.cookies[index] = cookie;
    else session.cookies.push(cookie);
  }
  return session;
}

export { SESSION_VERSION, toDate };