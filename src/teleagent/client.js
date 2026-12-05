/**
 * 带登录态的 TeleAgent HTTP 客户端。
 *
 * 用 Node 原生 fetch，不引第三方 HTTP 库 —— 请求头构造与 Go 版逐项对齐，
 * 因为这些头（尤其是 X-Token / X-Nonce / X-Timestamp）直接决定服务端是否接受。
 */

import { randomUUID } from 'node:crypto';
import {
  CLOUD_AUTH_EXPIRED_CODE,
  DEFAULT_APP_VERSION,
  DEFAULT_ORIGIN,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  ERR_MISSING_INSTANCE,
  ERR_SESSION_EXPIRED,
  MAX_RESPONSE_BYTES,
  INSTANCE_STATUS_RUNNING,
  ACTION_STATUS_COMPLETED,
  ApiError,
  HelperError,
} from './errors.js';
import {
  absorbSetCookies,
  cookieHeader,
  emptySession,
  normalizeSession,
  sessionValid,
} from './session.js';

/**
 * 极简 cookie jar。
 *
 * fetch 不像 Go 的 http.Client 自带 Jar，这里自己维护：按域匹配、跨子域回退。
 * 只用同站接口，所以不做完整的 PSL 处理。
 */
export class CookieJar {
  constructor() {
    /** @type {Map<string, {value: string, domain: string, path: string, expires?: number}>} */
    this.store = new Map();
  }

  /** 从 Set-Cookie 吸收。 */
  absorb(setCookieList, requestHost = '') {
    for (const cookie of setCookieList ?? []) {
      const parts = String(cookie).split(';');
      const [pair, ...attrs] = parts;
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (!name) continue;

      let domain = requestHost;
      let path = '/';
      let expires;
      for (const attr of attrs) {
        const [k, ...rest] = attr.split('=');
        const key = k.trim().toLowerCase();
        const v = rest.join('=').trim();
        if (key === 'domain' && v) domain = v.replace(/^\./, '');
        else if (key === 'path' && v) path = v;
        else if (key === 'max-age' && v) {
          const n = Number.parseInt(v, 10);
          if (Number.isFinite(n)) expires = Date.now() + n * 1000;
        } else if (key === 'expires' && v) {
          const when = Date.parse(v);
          if (!Number.isNaN(when)) expires = when;
        }
      }
      const key = `${domain}|${path}|${name}`;
      if (expires !== undefined && expires <= Date.now()) {
        this.store.delete(key);
      } else {
        this.store.set(key, { value, domain, path, expires });
      }
    }
  }

  /** 拼出对指定 host 的 Cookie 头。 */
  header(host) {
    const now = Date.now();
    const picked = [];
    for (const [key, entry] of this.store) {
      if (entry.expires !== undefined && entry.expires <= now) {
        this.store.delete(key);
        continue;
      }
      if (!this.#match(host, entry.domain)) continue;
      picked.push(`${key.split('|')[2]}=${entry.value}`);
    }
    return picked.join('; ');
  }

  /** 域匹配：完全相同，或 host 是 domain 的子域。 */
  #match(host, domain) {
    if (!domain) return true;
    const h = String(host).toLowerCase();
    const d = String(domain).toLowerCase();
    return h === d || h.endsWith(`.${d}`);
  }

  /** 导出成可持久化结构。 */
  toJSON() {
    return [...this.store.entries()].map(([key, v]) => ({ key, ...v }));
  }

  /**
   * 从 `toJSON` 的结果恢复。
   *
   * 用于「发码在进程 A、提交在进程 B」的场景（服务端 pendingSms 就靠它）。
   * 过期的条目会被丢掉，避免恢复出一个已经失效的会话。
   *
   * @param {Array<{key: string, value: string, domain: string, path: string, expires?: number}>} list
   */
  static fromJSON(list) {
    const jar = new CookieJar();
    const now = Date.now();
    for (const item of Array.isArray(list) ? list : []) {
      if (!item || typeof item.key !== 'string') continue;
      if (item.expires !== undefined && item.expires <= now) continue;
      jar.store.set(item.key, {
        value: String(item.value ?? ''),
        domain: String(item.domain ?? ''),
        path: String(item.path ?? '/'),
        ...(item.expires !== undefined ? { expires: item.expires } : {}),
      });
    }
    return jar;
  }
}

/** 把响应体读成字符串，超过上限就地截断。 */
async function readBody(response, limit = MAX_RESPONSE_BYTES) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      chunks.push(value);
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).subarray(0, limit).toString('utf8');
}

/** 解析业务信封里的 code，兼容数字与字符串两种形态。 */
function rawCode(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  return '';
}

/**
 * 按 Go 版的 checkEnvelope 语义判定成功/失败。
 *
 * 服务端有两种封装：管面用 {code,msg,message,error,data}，登录用 {code,message,data}。
 * 判定顺序不能换 —— 先看 error，再看 HTTP 状态，最后看顶层 code。
 */
function checkEnvelope(status, path, env) {
  if (status === 401) return new HelperError(ERR_SESSION_EXPIRED, '登录状态已失效，请重新登录');

  const code = rawCode(env?.code);
  let message = env?.message || env?.msg || '';

  if (env?.error && typeof env.error === 'object') {
    const errorCode = rawCode(env.error.code);
    if (errorCode && errorCode !== '0') {
      if (errorCode === CLOUD_AUTH_EXPIRED_CODE) {
        return new HelperError(ERR_SESSION_EXPIRED, '登录状态已失效，请重新登录');
      }
      return new ApiError({
        status,
        code: errorCode,
        message: env.error.message || '',
        path,
      });
    }
    if (env.error.message) message = env.error.message;
  }

  if (status < 200 || status >= 300) {
    if (code === CLOUD_AUTH_EXPIRED_CODE) {
      return new HelperError(ERR_SESSION_EXPIRED, '登录状态已失效，请重新登录');
    }
    return new ApiError({ status, code, message, path });
  }

  if (code === '' || code === '0' || code === '200') return null;
  if (code === CLOUD_AUTH_EXPIRED_CODE) {
    return new HelperError(ERR_SESSION_EXPIRED, '登录状态已失效，请重新登录');
  }
  return new ApiError({ status, code, message, path });
}

/** 带登录态的客户端。 */
export class TeleAgentClient {
  /**
   * @param {object} [options]
   * @param {string} [options.origin]
   * @param {import('./session.js').SessionData} [options.session]
   * @param {string} [options.userAgent]
   * @param {number} [options.timeout]
   * @param {() => Date} [options.now]
   * @param {() => string} [options.nonce]
   * @param {CookieJar} [options.jar]
   */
  constructor(options = {}) {
    this.origin = String(options.origin || DEFAULT_ORIGIN).replace(/\/+$/, '');
    this.userAgent = options.userAgent || DEFAULT_USER_AGENT;
    this.timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? (() => new Date());
    this.nonce = options.nonce ?? (() => randomUUID());
    this.jar = options.jar ?? new CookieJar();
    this.session = normalizeSession(options.session ?? emptySession());
    /** 登录态变更时的回调，供上层持久化。 */
    this.onSessionChange = options.onSessionChange ?? null;
  }

  /** 替换登录态。 */
  setSession(session) {
    this.session = normalizeSession(session ?? emptySession());
    // 把会话里的 cookie 灌进 jar，保证上层从磁盘恢复后能直接请求。
    for (const cookie of this.session.cookies ?? []) {
      this.jar.store.set(`${cookie.domain || this.host()}|${cookie.path || '/'}|${cookie.name}`, {
        value: cookie.value,
        domain: cookie.domain || this.host(),
        path: cookie.path || '/',
        expires: cookie.expires ? cookie.expires * 1000 : undefined,
      });
    }
    this.#emitSession();
  }

  /** 当前会话副本。 */
  getSession() {
    return { ...this.session, cookies: [...(this.session.cookies ?? [])] };
  }

  /** 本机判断会话是否已过期。 */
  sessionExpired() {
    return !sessionValid(this.session, this.now());
  }

  host() {
    try {
      return new URL(this.origin).hostname;
    } catch {
      return '';
    }
  }

  #emitSession() {
    // 把 jar 里当前有效的 cookie 回写到 session，再通知上层。
    const cookies = [];
    for (const entry of this.jar.store.values()) {
      cookies.push({
        name: '',
        value: entry.value,
        domain: entry.domain,
        path: entry.path,
      });
    }
    // jar 的 key 里才有 name，重新取一遍（保持顺序与 jar 一致）。
    const detailed = [];
    for (const [key, entry] of this.jar.store) {
      const [, , name] = key.split('|');
      detailed.push({
        name,
        value: entry.value,
        domain: entry.domain,
        path: entry.path,
        ...(entry.expires ? { expires: Math.floor(entry.expires / 1000) } : {}),
      });
    }
    this.session.cookies = detailed.length > 0 ? detailed : cookies;
    if (this.onSessionChange) this.onSessionChange(this.getSession());
  }

  /** 构造请求头，逐项与 Go 版对齐。 */
  applyHeaders(headers = {}) {
    const cookie = this.jar.header(this.host()) || cookieHeader(this.session);
    return {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      Origin: this.origin,
      Referer: `${this.origin}/teleagent`,
      'User-Agent': this.userAgent,
      'X-Client-Platform': 'web',
      'X-App-Version': this.session.appVersion || DEFAULT_APP_VERSION,
      'X-OS-Type': 'web',
      'X-SuperAgent-Device-Id': this.session.deviceId || '',
      'X-Timestamp': String(Math.floor(this.now().getTime() / 1000)),
      'X-Nonce': this.nonce(),
      'X-Channel-Id': '',
      'X-Runtime-Env': '',
      'X-Token': this.session.token || '',
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    };
  }

  /**
   * 发一次请求并按信封语义解析。
   *
   * @param {string} method
   * @param {string} path
   * @param {unknown} [body]
   * @param {AbortSignal} [signal]
   * @param {object} [extra]
   * @param {boolean} [extra.raw] 返回原始文本而不是解析后的 data
   * @param {boolean} [extra.keepHeaders] 不注入登录头（登录流程自己拼）
   */
  async request(method, path, body, signal, extra = {}) {
    const url = path.startsWith('http') ? path : `${this.origin}${path}`;
    const headers = extra.keepHeaders
      ? { Accept: 'application/json, text/plain, */*', 'Content-Type': 'application/json', 'User-Agent': this.userAgent }
      : this.applyHeaders();

    const init = { method, headers, redirect: 'follow' };
    if (body !== undefined && body !== null) init.body = JSON.stringify(body);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    let response;
    try {
      response = await fetch(url, { ...init, signal: controller.signal });
    } catch (err) {
      clearTimeout(timer);
      if (err?.name === 'AbortError') {
        throw new ApiError({ status: 0, message: `请求超时或已取消：${path}`, path });
      }
      throw new ApiError({ status: 0, message: err?.message || '网络错误', path });
    }
    clearTimeout(timer);

    // 吸收 Set-Cookie（有的环境不实现 getSetCookie，退回原始 header）。
    const host = new URL(url).hostname;
    const setCookies =
      typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
    if (setCookies.length > 0) {
      this.jar.absorb(setCookies, host);
      absorbSetCookies(this.session, setCookies, host);
      this.#emitSession();
    }

    const text = await readBody(response);
    if (extra.raw) return { status: response.status, text, response };

    let env;
    try {
      env = text.trim() ? JSON.parse(text) : {};
    } catch {
      const snippet = text.trim().slice(0, 200);
      throw new ApiError({ status: response.status, message: snippet, path });
    }

    const failure = checkEnvelope(response.status, path, env);
    if (failure) throw failure;

    if (env?.data === undefined || env?.data === null) return null;
    return env.data;
  }

  // ── 管理面接口 ───────────────────────────────────────────────

  /** 管理面健康状态。 */
  async serviceStatus(signal) {
    return this.request('GET', '/teleagent-manager/v1/service/status', null, signal);
  }

  /** 云电脑实例列表。 */
  async instances(signal) {
    const list = await this.request('GET', '/teleagent-manager/v1/instance/list', null, signal);
    return Array.isArray(list) ? list : [];
  }

  /** 实例是否运行中。 */
  static instanceRunning(instance) {
    return instance?.status === INSTANCE_STATUS_RUNNING;
  }

  async #instanceAction(action, id, signal) {
    if (!String(id ?? '').trim()) {
      throw new HelperError(ERR_MISSING_INSTANCE, '实例 ID 不能为空');
    }
    return this.request('POST', `/teleagent-manager/v1/instance/${action}`, { id }, signal);
  }

  /** 心跳续约，等价于网页端定时保活。 */
  async heartbeat(id, signal) {
    return this.#instanceAction('heartbeat', id, signal);
  }

  /** 启动实例。 */
  async start(id, signal) {
    return this.#instanceAction('start', id, signal);
  }

  /** 重启实例。 */
  async restart(id, signal) {
    return this.#instanceAction('restart', id, signal);
  }

  /** 刷新实例。 */
  async refreshInstance(id, signal) {
    return this.#instanceAction('refresh', id, signal);
  }

  /** 申请远程桌面连接地址（一次性 token）。 */
  async connect(id, signal) {
    const result = await this.request(
      'POST',
      '/teleagent-manager/v1/instance/connect',
      { id },
      signal,
    );
    return result?.connectURL ?? '';
  }

  /**
   * 申请连接并返回完整结果（含 status / previewURL）。
   *
   * 与 `connect()` 的区别：那个只取 URL，这个保留服务端给的全部字段。
   * 保活用它做「权威运行判定」——`status` 与 `connectURL` 一起看更稳，
   * 也便于面板展示服务端眼中的真实状态。
   */
  async connectDetail(id, signal) {
    const result = await this.request(
      'POST',
      '/teleagent-manager/v1/instance/connect',
      { id },
      signal,
    );
    return {
      connectURL: result?.connectURL ?? '',
      previewURL: result?.previewURL ?? '',
      status: Number(result?.status ?? 0),
      statusReason: Number(result?.statusReason ?? 0),
    };
  }

  // ── 积分接口 ─────────────────────────────────────────────────

  /** 积分福利社活动列表。 */
  async dayTask(signal) {
    return this.request(
      'GET',
      '/superCowork/sapi/user/portal/companyStore/v3/checkDayTask?theme=dark',
      null,
      signal,
    );
  }

  /** 领取每日登录积分。 */
  async claimDailyLogin(signal) {
    return this.request(
      'GET',
      '/superCowork/sapi/user/portal/companyStore/checkTask?type=daily_login',
      null,
      signal,
    );
  }

  /** 积分中心：余额、套餐、活动。 */
  async userCenter(signal) {
    return this.request('GET', '/superCowork/sapi/user/portal/companyStore/userCenter', null, signal);
  }

  /** 账号信息。 */
  async userInfo(signal) {
    return this.request('GET', '/superCowork/sapi/cowork/user_info', null, signal);
  }
}

/** 从活动列表里挑出「每日签到」那一项。 */
export function pickSignInActivity(dayTask) {
  const activities = Array.isArray(dayTask?.activity_data) ? dayTask.activity_data : [];
  for (const activity of activities) {
    const jump = String(activity?.jump_url ?? '');
    const action = String(activity?.action_text ?? '');
    if (jump.includes('daily_login') || action.includes('已领') || action.includes('领取')) {
      return activity;
    }
  }
  return null;
}

/** 活动今天是否已完成。 */
export function activityCompleted(activity) {
  return String(activity?.action_status ?? '').trim().toLowerCase() === ACTION_STATUS_COMPLETED;
}

/** 解析积分余额（服务端给的是字符串）。 */
export function parsePoints(userCenter) {
  const raw = String(userCenter?.current_points_balance ?? '').trim();
  const value = Number.parseFloat(raw);
  return Number.isFinite(value) ? value : 0;
}

export { readBody, checkEnvelope };