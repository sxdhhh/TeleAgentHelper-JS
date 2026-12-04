/**
 * 短信验证码登录（天翼账号 189 登录框）。
 *
 * ## 与账号密码登录的根本差别
 *
 * 账号密码登录全程在统一认证（www.teleai.com.cn）内部完成，纯 HTTP 就能拿到 x-token。
 * 短信登录的**登录动作发生在 189 登录框**（open.e.189.cn），成功后回调到
 * `/transfer` 单页应用 —— x-token 是那个页面的**前端脚本**写进 cookie 的。
 *
 * 原 Go 版对此的处理是：优先用浏览器换票（全新临时 profile + CDP 抓 cookie），
 * 纯 HTTP 只是兜底。本实现两者都提供，默认先试纯 HTTP，
 * 失败时把「需要浏览器」这件事明确告诉调用方，而不是假装成功。
 *
 * ## 流程
 *
 * ```
 * 1. 统一认证签发一次性 189 登录地址   GET  /upms/public/auth/getOpenLoginUrl
 * 2. 跟到 189 登录框，拿到 appId/lt/reqId
 * 3. 取登录框配置                    POST /api/logbox/oauth2/appConf.do
 * 4. 取 RSA 公钥与前缀                POST /api/logbox/config/encryptConf.do
 * 5. RSA(PKCS1v1.5) 加密手机号 → hex（补零到 256）
 * 6. 查该号码是否需要图形验证码        POST /api/logbox/oauth2/smsNeedcaptcha.do
 * 7. 发短信                          POST /api/logbox/oauth2/web/sendSmsCode.do
 * ── 用户收到短信，输入验证码 ──
 * 8. 提交验证码                      POST /api/logbox/oauth2/loginSubmit.do
 * 9. 拿回跳地址换票（三接口 + 回调）
 * ```
 *
 * ## 三个必须踩对的点
 *
 * 1. **189 侧是 RSA PKCS#1 v1.5 + hex**，不是主站的 RSA-OAEP。
 *    搞混会得到一个解不开的密文，服务端返回「参数错误」。
 * 2. **hex 要补零到 256 字符**（RSA-1024 → 128 字节 → 256 hex）。
 * 3. **提交验证码时手机号要重新加密**，服务端不复用上一次的密文。
 */

import { constants as cryptoConstants, createPublicKey, publicEncrypt } from 'node:crypto';

import {
  ACCOUNT_LOGIN_OK,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  LOGIN_API_PREFIX,
  LOGIN_ORIGIN,
  ApiError,
  LoginError,
} from './errors.js';
import { CookieJar } from './client.js';
import { emptySession, normalizeSession } from './session.js';
import { Captcha189Solver } from './captcha189.js';

const OPEN_LOGIN_URL_PATH = '/upms/public/auth/getOpenLoginUrl';
const S189_ORIGIN = 'https://open.e.189.cn';
const S189_TRANSFER_ORIGIN = 'https://www.teleai.com.cn/transfer';
const AGENT_ORIGIN = 'https://agent.teleai.com.cn';

const S189_APP_CONF_PATH = '/api/logbox/oauth2/appConf.do';
const S189_ENCRYPT_CONF_PATH = '/api/logbox/config/encryptConf.do';
const S189_NEED_CAPTCHA_PATH = '/api/logbox/oauth2/smsNeedcaptcha.do';
const S189_SEND_CODE_PATH = '/api/logbox/oauth2/web/sendSmsCode.do';
const S189_LOGIN_SUBMIT_PATH = '/api/logbox/oauth2/loginSubmit.do';

const OPEN_LOGIN_CALLBACK_PATH = '/upms/public/auth/openLoginCallbackV2';
const USER_ACCOUNT_LIST_PATH = '/upms/public/auth/userAccountList';
const CHOOSE_ACCOUNT_LOGIN_PATH = '/upms/public/auth/chooseUserAccountLogin';
/** TeleAgent 拿 x-token 的回调路径（拼在 LOGIN_ORIGIN 后面）。 */
const AGENT_CALLBACK_PATH = '/superCowork/sapi/cowork/auth?appVersion=&source=3';

/** 189 表示「本次发短信不需要图形验证码」。 */
const S189_CAPTCHA_FREE = '1';
/** 189 侧业务成功的 result 值。 */
const S189_RESULT_OK = 0;
/** RSA-1024 密文转 hex 后的固定长度。 */
const S189_RSA_HEX_SIZE = 256;

// ── 工具函数 ────────────────────────────────────────────────────

/** 手机号归一化：去空格、连字符，去掉 +86 / 86 前缀。 */
export function normalizePhone(input) {
  let value = String(input ?? '').replace(/[\s-]/g, '');
  if (value.startsWith('+86')) value = value.slice(3);
  else if (value.startsWith('86') && value.length === 13) value = value.slice(2);
  return value;
}

/** 中国大陆手机号：1 开头 + 第二位 3-9 + 共 11 位。 */
export function validMainlandPhone(phone) {
  return /^1[3-9]\d{9}$/.test(String(phone ?? ''));
}

/**
 * 189 字段加密：RSA PKCS#1 v1.5 → hex → 左侧补零到 256 → 加前缀。
 *
 * 注意与主站登录的区别：那边是 OAEP + base64，这里是 PKCS1v15 + hex。
 * 混淆会得到一个服务端解不开的值，报「参数错误」。
 *
 * @param {string} publicKeyB64 DER(SPKI) 的 base64
 * @param {string} prefix 服务端给的 `pre` 前缀
 * @param {string} plaintext
 * @returns {string}
 */
export function rsaPasswordMessage(publicKeyB64, prefix, plaintext) {
  const der = Buffer.from(String(publicKeyB64 ?? '').trim(), 'base64');
  let key;
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    throw new ApiError({ status: 200, message: '189 公钥解析失败', path: '189' });
  }

  const encrypted = publicEncrypt(
    { key, padding: cryptoConstants.RSA_PKCS1_PADDING },
    Buffer.from(plaintext, 'utf8'),
  );
  let hex = encrypted.toString('hex');
  // 服务端按固定长度校验；短密文要左补 0。
  if (hex.length < S189_RSA_HEX_SIZE) hex = hex.padStart(S189_RSA_HEX_SIZE, '0');
  return `${prefix}${hex}`;
}

/**
 * 复刻网页端 `encodeURIComponent` 后再放过冒号的写法。
 *
 * 与标准 encodeURIComponent 的差别：**冒号也保留**（不编码成 %3A）。
 * 其余一律按 UTF-8 字节做 %XX 大写十六进制，保留字符是：
 *   字母、数字、`-` `_` `.` `~` `:`
 *
 * 注意斜杠**不在**保留集里 —— 所以 `https://x` 会变成 `https:%2F%2Fx`。
 * 这看起来反直觉，但与原实现一致；189 侧按这个形态解析。
 */
export function encodeKeepColon(value) {
  const KEEP = /[A-Za-z0-9\-_.~:]/;
  let out = '';
  // 按 UTF-8 字节逐个处理，避免把中文等多字节字符误当成单字符。
  for (const byte of Buffer.from(String(value ?? ''), 'utf8')) {
    const char = String.fromCharCode(byte);
    if (KEEP.test(char)) {
      out += char;
      continue;
    }
    out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** 解析 189 的统一信封：{ result, message, data }。 */
export function decode189Result(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError({ status: 200, message: '189 响应不是 JSON', path: '189' });
  }
  const numeric = Number(parsed?.result ?? parsed?.code ?? 0);
  return {
    value: Number.isFinite(numeric) ? numeric : 0,
    message: String(parsed?.message ?? parsed?.msg ?? ''),
    data: parsed?.data ?? null,
  };
}

/**
 * 取 189 成功响应里的回跳地址。
 *
 * ⚠️ `toUrl` 在**顶层**，不在 `data` 里。Go 原版就是读顶层
 * （`confString(payload, "toUrl")`），之前按 `data.toUrl` 找会拿到空值，
 * 于是明明登录成功了却报「未返回回跳地址」。
 *
 * @param {string} text 原始响应
 * @returns {string}
 */
function decode189ToUrl(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ApiError({ status: 200, message: '189 登录响应不是 JSON', path: '189' });
  }
  const top = confString(parsed, 'toUrl');
  if (top) return top;
  // 兜底：个别版本可能塞进 data
  return confString(parsed?.data, 'toUrl') || confString(parsed?.data, 'url');
}

/** 从 189 信封里取 data 对象。 */
function decode189Data(text, stage = '') {
  const { data, value, message } = decode189Result(text);
  if (!data || typeof data !== 'object') {
    // 把原始响应片段带出来 —— 189 在参数不对时常常返回 result=0 但 data=null，
    // 没有原始内容就无法判断是「鉴权失败」还是「参数格式变了」。
    const snippet = String(text ?? '').trim().slice(0, 300);
    throw new ApiError({
      status: 200,
      message:
        `189 响应缺少 data${stage ? `（${stage} 阶段）` : ''}：` +
        `result=${value}${message ? ` message=${message}` : ''}` +
        (snippet ? `。原始响应：${snippet}` : ''),
      path: '189',
    });
  }
  return data;
}

/** 把 data 里的字段统一转成字符串。 */
function confString(data, key) {
  const value = data?.[key];
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

/** 从 HTML 里粗取某个参数值（兜底用）。 */
function extractParam(html, name) {
  if (!html) return '';
  const patterns = [
    new RegExp(`${name}["']?\\s*[:=]\\s*["']([^"']+)["']`, 'i'),
    new RegExp(`[?&]${name}=([^&"'\\s]+)`, 'i'),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) return m[1].trim();
  }
  return '';
}

/** 发短信失败码 → 人话。 */
function sendCodeText(code) {
  switch (code) {
    case 1:
      return '手机号格式错误';
    case 2:
      return '发送过于频繁，请稍后再试';
    case 3:
      return '该号码今日发送次数已达上限';
    default:
      return `发送短信失败（${code}）`;
  }
}

/** 提交验证码失败码 → 人话。 */
function submitText(code) {
  switch (code) {
    case 1:
      return '账号或验证码错误';
    case 2:
      return '验证码已过期，请重新获取';
    case 3:
      return '验证码错误次数过多，请稍后再试';
    default:
      return `登录失败（${code}）`;
  }
}

// ── 189 登录会话 ────────────────────────────────────────────────

/**
 * 189 登录流程的会话中间态。
 *
 * 发短信与提交验证码**必须复用同一个实例** —— 它持有：
 *  - cookie jar（189 用 cookie 串起「同一浏览器的连续动作」）
 *  - lt / reqId（本轮登录的请求标识，189 每个接口都要带）
 *  - RSA 公钥与前缀（提交时要重新加密）
 */
export class SmsLoginSession {
  constructor({ userAgent, timeout } = {}) {
    this.jar = new CookieJar();
    this.userAgent = userAgent || DEFAULT_USER_AGENT;
    this.timeout = timeout || DEFAULT_TIMEOUT_MS;

    this.phone = '';
    this.appId = '';
    this.lt = '';
    this.reqId = '';
    this.pageKey = '';
    this.accountType = '';
    this.clientType = '';
    this.isOauth2 = false;
    this.paramId = '';
    this.returnUrl = '';
    this.state = '';
    this.mailSuffix = '';
    this.pre = '';
    this.publicKey = '';
    this.clientId = '';
    this.redirectUri = '';
    this.encryptedPhone = '';
    this.referer = '';
    this.captchaType = '';
    this.captchaToken = '';
    this.captchaValidate = '';
    /** 提交阶段是否已经重新过过一次图形验证码（票据一次性，不能复用发码那份）。 */
    this.captchaRefreshed = false;

    /** 过程回调，供 UI 显示「正在发短信…」。 */
    this.progress = null;
    /** 创建时间，用于判断是否过期（验证码一般 5 分钟）。 */
    this.createdAt = Date.now();
  }

  report(message) {
    if (this.progress && message) this.progress(message);
  }

  /**
   * 导出会话状态。
   *
   * ## 为什么要能导出
   *
   * 「发短信」与「提交验证码」之间有**人工输入验证码**的间隔，可能是几十秒
   * 到几分钟；服务端还需要把会话存进内存（pendingSms）等用户回来提交。
   * 进程重启或换进程处理第二个请求时，靠它把状态接上。
   *
   * 导出内容全部是本轮登录需要的公开参数与 cookie，不含密码。
   *
   * @returns {object}
   */
  toJSON() {
    return {
      version: 1,
      userAgent: this.userAgent,
      timeout: this.timeout,
      createdAt: this.createdAt,
      phone: this.phone,
      appId: this.appId,
      lt: this.lt,
      reqId: this.reqId,
      pageKey: this.pageKey,
      accountType: this.accountType,
      clientType: this.clientType,
      isOauth2: this.isOauth2,
      paramId: this.paramId,
      returnUrl: this.returnUrl,
      state: this.state,
      mailSuffix: this.mailSuffix,
      pre: this.pre,
      publicKey: this.publicKey,
      clientId: this.clientId,
      redirectUri: this.redirectUri,
      encryptedPhone: this.encryptedPhone,
      referer: this.referer,
      captchaType: this.captchaType,
      captchaToken: this.captchaToken,
      captchaValidate: this.captchaValidate,
      captchaRefreshed: this.captchaRefreshed,
      cookies: this.jar.toJSON(),
    };
  }

  /**
   * 从 `toJSON` 的结果恢复会话。
   *
   * @param {object} data
   * @returns {SmsLoginSession}
   */
  static fromJSON(data) {
    if (!data || typeof data !== 'object') {
      throw new LoginError({ code: 'SMS_SESSION_BAD', message: '短信登录会话数据无效' });
    }
    const session = new SmsLoginSession({
      userAgent: data.userAgent,
      timeout: data.timeout,
    });
    session.jar = CookieJar.fromJSON(data.cookies);

    for (const field of [
      'phone', 'appId', 'lt', 'reqId', 'pageKey', 'accountType', 'clientType',
      'paramId', 'returnUrl', 'state', 'mailSuffix', 'pre', 'publicKey',
      'clientId', 'redirectUri', 'encryptedPhone', 'referer',
      'captchaType', 'captchaToken', 'captchaValidate',
    ]) {
      if (data[field] !== undefined) session[field] = data[field];
    }
    session.isOauth2 = Boolean(data.isOauth2);
    session.captchaRefreshed = Boolean(data.captchaRefreshed);
    session.createdAt = Number(data.createdAt) || Date.now();
    return session;
  }

  /** 发请求，自动带 cookie 并吸收 Set-Cookie。 */
  async fetch(url, init = {}) {
    const host = new URL(url).hostname;
    const headers = { 'User-Agent': this.userAgent, ...(init.headers || {}) };
    const cookie = this.jar.header(host);
    if (cookie) headers.Cookie = cookie;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    let response;
    try {
      response = await fetch(url, {
        ...init,
        headers,
        redirect: init.redirect || 'follow',
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err?.name === 'AbortError') {
        throw new ApiError({ status: 0, message: `请求超时：${url}`, path: pathOf(url) });
      }
      throw new ApiError({ status: 0, message: err?.message || '网络错误', path: pathOf(url) });
    }
    clearTimeout(timer);

    const setCookies =
      typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : response.headers.get('set-cookie')
          ? [response.headers.get('set-cookie')]
          : [];
    if (setCookies.length > 0) this.jar.absorb(setCookies, host);

    const text = await response.text();
    return { status: response.status, text, finalUrl: response.url || url };
  }

  /** 189 的 form 提交（带 lt / reqId 头）。 */
  async post189Form(path, form, { lt = '', reqId = '', referer = '' } = {}) {
    const headers = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: '*/*',
      Origin: S189_ORIGIN,
    };
    if (referer) headers.Referer = referer;
    if (lt) headers.lt = lt;
    if (reqId) headers.reqId = reqId;

    // URLSearchParams 按 form 规则编码，与 Go 的 url.Values.Encode 等价。
    const body = new URLSearchParams(form).toString();
    const { status, text } = await this.fetch(`${S189_ORIGIN}${path}`, {
      method: 'POST',
      headers,
      body,
    });
    if (status !== 200) {
      throw new ApiError({ status, message: `189 接口 ${path} 返回非 200`, path });
    }
    return text;
  }

  /**
   * 平台侧 JSON 请求（换票用）。
   *
   * ## 与 Go 版对齐的两个细节
   *
   * - **GET 不带 `Content-Type`**：Go 的 `getTeleaiJSON` 只设 Accept / UA / Referer，
   *   只有 `postTeleaiJSON` 才设 `Content-Type: application/json`。
   *   带着这个头发 GET 会让部分网关把请求当成「非预期形态」。
   * - **GET 不带 body**：`fetch` 里传 `body: undefined` 是合法的，但显式省掉更干净。
   *
   * @param {string} url
   * @param {{method?: string, body?: object|null, referer?: string}} [options]
   * @returns {Promise<{status: number, text: string}>}
   */
  async teleaiJson(url, { method = 'GET', body = null, referer = '' } = {}) {
    const headers = { Accept: 'application/json, text/plain, */*' };
    if (referer) headers.Referer = referer;

    const init = { method, headers };
    if (body !== null && method !== 'GET') {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const { status, text } = await this.fetch(url, init);
    return { status, text };
  }

  /** 会话是否还新鲜（验证码 5 分钟有效，这里留余量）。 */
  isFresh(maxAgeMs = 4 * 60 * 1000) {
    return Date.now() - this.createdAt < maxAgeMs;
  }
}

function pathOf(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

// ── 发短信 ──────────────────────────────────────────────────────

/** 走授权跳转，取 client_id / redirect_uri / 登录页 URL。 */
async function resolveLoginFlowFull(session) {
  const { finalUrl } = await session.fetch(`${AGENT_ORIGIN}/superCowork/sapi/cowork/auth?source=3`, {
    headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
  });
  const url = new URL(finalUrl);
  const clientId = (url.searchParams.get('client_id') || '').trim();
  const redirectUri = (url.searchParams.get('redirect_uri') || '').trim();
  if (!clientId || !redirectUri) {
    throw new LoginError({
      code: '',
      message: `授权跳转缺少参数（clientId=${clientId || '空'}）。可能是站点改了跳转逻辑。`,
    });
  }
  return { clientId, redirectUri, loginPageUrl: url.toString() };
}

/** 签发 189 登录地址。 */
async function requestLoginUrl(session, clientId, redirectUri, referer) {
  const transfer =
    `${S189_TRANSFER_ORIGIN}?redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&client_id=${encodeURIComponent(clientId)}`;

  const openUrl =
    `${LOGIN_ORIGIN}${LOGIN_API_PREFIX}${OPEN_LOGIN_URL_PATH}` +
    `?openType=TYID&redirectUri=${encodeKeepColon(transfer)}` +
    `&type=1&clientId=${encodeURIComponent(clientId)}`;

  const { status, text } = await session.fetch(openUrl, {
    headers: { Accept: 'application/json, text/plain, */*', Referer: referer },
  });
  if (status !== 200) {
    throw new ApiError({ status, message: '签发 189 登录地址失败', path: OPEN_LOGIN_URL_PATH });
  }

  let env;
  try {
    env = JSON.parse(text);
  } catch {
    throw new ApiError({ status, message: '登录地址响应不是 JSON', path: OPEN_LOGIN_URL_PATH });
  }
  if (String(env.code) !== ACCOUNT_LOGIN_OK) {
    throw new LoginError({
      code: String(env.code || ''),
      message: env.message || '签发登录地址失败',
    });
  }
  const target = typeof env.data === 'string' ? env.data : '';
  if (!target.trim()) {
    throw new ApiError({ status, message: '登录地址为空', path: OPEN_LOGIN_URL_PATH });
  }
  return target;
}

/**
 * 第一步：发送短信验证码。
 *
 * 返回的 session 必须原样传给 `completeSmsLogin`，它持有本轮登录的全部状态。
 *
 * @param {object} options
 * @param {string} options.phone 手机号（可带 +86 / 空格 / 连字符）
 * @param {(msg: string) => void} [options.onProgress] 过程回调
 * @param {string} [options.userAgent]
 * @param {number} [options.timeout]
 * @returns {Promise<SmsLoginSession>}
 */
export async function sendSmsCode(options) {
  const phone = normalizePhone(options.phone);
  if (!validMainlandPhone(phone)) {
    throw new LoginError({
      code: 'PHONE_INVALID',
      message: '手机号格式不正确（需要 11 位中国大陆号码）',
    });
  }

  const session = new SmsLoginSession({
    userAgent: options.userAgent,
    timeout: options.timeout,
  });
  session.progress = options.onProgress || null;
  session.phone = phone;

  // 1) 授权跳转
  session.report('正在获取授权参数…');
  const { clientId, redirectUri, loginPageUrl } = await resolveLoginFlowFull(session);
  session.clientId = clientId;
  session.redirectUri = redirectUri;

  // 2) 签发 189 登录地址并打开登录框
  session.report('正在打开天翼账号登录框…');
  const loginUrl = await requestLoginUrl(session, clientId, redirectUri, loginPageUrl);

  const { status, finalUrl, text: pageHtml } = await session.fetch(loginUrl, {
    headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
  });
  if (status !== 200) {
    throw new ApiError({ status, message: '打开 189 登录框失败', path: '189-login' });
  }

  const indexUrl = new URL(finalUrl || loginUrl);
  // 正常情况重定向后 URL 上带这三个参数；个别情况参数只写在页面脚本里。
  const appId = (indexUrl.searchParams.get('appId') || '').trim() || extractParam(pageHtml, 'appId');
  const lt = (indexUrl.searchParams.get('lt') || '').trim() || extractParam(pageHtml, 'lt');
  const reqId = (indexUrl.searchParams.get('reqId') || '').trim() || extractParam(pageHtml, 'reqId');
  if (!appId || !lt || !reqId) {
    throw new LoginError({
      code: 'S189_PARAMS_MISSING',
      message: '189 登录框未返回 appId/lt/reqId（页面结构可能已变）',
    });
  }
  session.appId = appId;
  session.lt = lt;
  session.reqId = reqId;
  session.referer = indexUrl.toString();

  // 3) appConf：拿 pageKey / accountType / returnUrl 等提交时要用的字段
  //
  // ⚠️ 这一步**必须带 lt 头**，否则 189 返回 22001「非正确来源」。
  // 实测对照（同一次登录，只改这一个变量）：
  //   带 Referer + 带 lt 头  → result=0 成功
  //   只带 Referer          → result=22001 非正确来源
  //   只带 lt 头            → result=0 成功
  //   都不带                → result=22001
  // 也就是说 189 是靠 **lt 请求头**认来源的，Referer 反而不是必需的。
  session.report('正在读取登录框配置…');
  const appConfRaw = await session.post189Form(
    S189_APP_CONF_PATH,
    { version: '2.0', appKey: appId },
    { lt: session.lt, reqId: session.reqId, referer: session.referer },
  );
  const appConf = decode189Data(appConfRaw, 'appConf');
  if (confString(appConf, 'appKey')) session.appId = confString(appConf, 'appKey');
  session.pageKey = confString(appConf, 'pageKey');
  session.accountType = confString(appConf, 'accountType');
  session.clientType = confString(appConf, 'clientType');
  session.isOauth2 = confString(appConf, 'isOauth2').toLowerCase() === 'true';
  session.paramId = confString(appConf, 'paramId');
  session.returnUrl = confString(appConf, 'returnUrl');
  session.state = confString(appConf, 'state');
  session.mailSuffix = confString(appConf, 'mailSuffix');

  // 4) encryptConf：RSA 公钥 + 前缀
  // 与 appConf 同理，带上 lt/reqId 头（实测不带也能过，但保持一致更稳）。
  session.report('正在获取加密参数…');
  const encConfRaw = await session.post189Form(
    S189_ENCRYPT_CONF_PATH,
    { appId: session.appId },
    { lt: session.lt, reqId: session.reqId, referer: session.referer },
  );
  const encConf = decode189Data(encConfRaw, 'encryptConf');
  session.publicKey = confString(encConf, 'pubKey');
  session.pre = confString(encConf, 'pre');
  if (!session.publicKey) {
    throw new LoginError({ code: 'S189_KEY_MISSING', message: '189 未返回 RSA 公钥' });
  }

  // 5) 加密手机号（后续所有接口都用这一份）
  session.encryptedPhone = rsaPasswordMessage(session.publicKey, session.pre, phone);

  // 6) 是否需要图形验证码
  session.report('正在检查是否需要图形验证码…');
  const needRaw = await session.post189Form(
    S189_NEED_CAPTCHA_PATH,
    { mobile: session.encryptedPhone, appKey: session.appId },
    { lt: session.lt, reqId: session.reqId, referer: session.referer },
  );
  const need = String(needRaw).trim();
  const captchaFree = need === S189_CAPTCHA_FREE;

  if (!captchaFree && need !== '0') {
    throw new LoginError({ code: need, message: '短信验证码接口返回异常' });
  }

  if (!captchaFree) {
    // 189 要求图形验证码：自动过。
    //
    // 这是短信路径最常见的卡点（同一号码连着发几次就会被要求），
    // 过不了就完全发不出短信。求解器会取图、算缺口、交卷，最多试 3 张。
    session.report('该号码需要图形验证码，正在自动识别…');
    const solver = new Captcha189Solver({ onProgress: (msg) => session.report(msg) });
    let solution;
    try {
      solution = await solver.solve(session);
    } catch (err) {
      throw new LoginError({
        code: 'S189_CAPTCHA_FAILED',
        message: `189 图形验证码自动识别失败：${err.message}`,
      });
    }
    session.captchaType = '1';
    session.captchaToken = solution.token;
    session.captchaValidate = solution.validate;
    session.captchaFree = false;
  }

  // 7) 发短信
  session.report('正在发送短信验证码…');
  const sendRaw = await session.post189Form(
    S189_SEND_CODE_PATH,
    {
      version: 'v2.0',
      mobile: session.encryptedPhone,
      appKey: session.appId,
      captchaType: session.captchaType,
      captchaToken: session.captchaToken,
      validateCode: session.captchaValidate,
    },
    { lt: session.lt, reqId: session.reqId, referer: session.referer },
  );
  const result = decode189Result(sendRaw);
  if (result.value !== S189_RESULT_OK) {
    throw new LoginError({
      code: String(result.value),
      message: result.message || sendCodeText(result.value),
    });
  }

  session.report('短信已发送，请查收');
  return session;
}

// ── 提交验证码 ──────────────────────────────────────────────────

/** 校验平台侧统一信封的 code。 */
function checkTeleai(text, path) {
  let env;
  try {
    env = JSON.parse(text);
  } catch {
    throw new ApiError({ status: 200, message: '平台响应不是 JSON', path });
  }
  const code = env?.code === undefined ? '' : String(env.code).trim();
  if (code && code !== '0' && code !== '200' && code !== ACCOUNT_LOGIN_OK) {
    throw new LoginError({ code, message: env.message || env.msg || `换票失败（${path}）` });
  }
  return env;
}

/** 取响应信封里的 `data` 对象；拿不到返回空对象（对应 Go 的 nestedData）。 */
function nestedData(text) {
  try {
    const parsed = JSON.parse(text);
    const data = parsed?.data;
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

/**
 * 取账号列表里的第一个账号 ID。
 *
 * 与 Go 原版 `firstAccountID` 对齐：依次查 `accounts` / `accountList` / `list`
 * 三个键，行内取 `accountId` / `masterUid` / `id`；都没有就退到 data 顶层的
 * `masterUid` / `accountId` / `userId`。
 *
 * 之前只查 `list` 且行内漏了 `masterUid`，账号列表换个键名就取不到 ID，
 * 后面 chooseUserAccountLogin 必然失败。
 */
function firstAccountId(text) {
  let data;
  try {
    data = JSON.parse(text)?.data;
  } catch {
    return '';
  }
  if (!data) return '';

  if (Array.isArray(data)) {
    for (const item of data) {
      const id = item?.accountId ?? item?.masterUid ?? item?.id;
      if (id) return String(id);
    }
    return '';
  }

  for (const key of ['accounts', 'accountList', 'list']) {
    const rows = data[key];
    if (!Array.isArray(rows)) continue;
    for (const item of rows) {
      const id = item?.accountId ?? item?.masterUid ?? item?.id;
      if (id) return String(id);
    }
  }

  return String(data.masterUid ?? data.accountId ?? data.userId ?? '').trim();
}

/**
 * 把 189 的一次性票据换成平台会话，返回最终 TeleAgent 回调地址。
 *
 * ## 三个接口的真实形态（照 Go 原版 exchangeTeleaiTicket 复刻）
 *
 * | 步骤 | 方法 | 关键点 |
 * |---|---|---|
 * | `openLoginCallbackV2` | **GET** | `appId` / `paras` / `sign` 全部从 `toUrl` 的 query 里取，拼成查询串 |
 * | `userAccountList` | GET | 必须带 `?subUser=true` |
 * | `chooseUserAccountLogin` | POST | body 是 `{masterUid, redirectUri, clientId, invitationCode}` |
 *
 * 之前写成「POST {toUrl} → GET 无参数 → POST {accountId}」，平台直接回
 * `10980005 系统繁忙` —— 那是参数不认的通用兜底码，不是真的繁忙。
 *
 * @param {SmsLoginSession} session
 * @param {string} toUrl 189 登录成功返回的回跳地址
 * @returns {Promise<string>} 客户端回调地址
 */
async function exchangeTicket(session, toUrl) {
  const parsed = new URL(toUrl);
  const query = parsed.searchParams;

  const appId = (query.get('appId') || '').trim();
  const paras = (query.get('paras') || '').trim();
  const sign = (query.get('sign') || '').trim();
  if (!appId || !paras || !sign) {
    throw new LoginError({
      code: 'S189_CALLBACK_PARAMS',
      message: `189 回跳地址缺少 appId/paras/sign：${String(toUrl).slice(0, 200)}`,
    });
  }

  const clientId = (query.get('client_id') || '').trim() || session.clientId;
  let redirectUri = (query.get('redirect_uri') || '').trim() || session.redirectUri;
  if (!redirectUri) redirectUri = `${LOGIN_ORIGIN}${AGENT_CALLBACK_PATH}`;

  const referer = session.referer || `${LOGIN_ORIGIN}/master-auth`;

  // 1) 校验 189 票据，写平台会话
  const callbackQuery = new URLSearchParams({
    openType: 'TYID',
    appId,
    paras,
    sign,
    redirectUri,
    clientId,
  }).toString();

  const cb = await session.teleaiJson(
    `${LOGIN_ORIGIN}${LOGIN_API_PREFIX}${OPEN_LOGIN_CALLBACK_PATH}?${callbackQuery}`,
    { referer },
  );
  checkTeleai(cb.text, OPEN_LOGIN_CALLBACK_PATH);

  // 2) 取主账号（必须带 subUser=true）
  const list = await session.teleaiJson(
    `${LOGIN_ORIGIN}${LOGIN_API_PREFIX}${USER_ACCOUNT_LIST_PATH}?subUser=true`,
    { referer },
  );
  checkTeleai(list.text, USER_ACCOUNT_LIST_PATH);

  let masterUid = firstAccountId(list.text);
  if (!masterUid) {
    // 兜底：从 callback 的 data 里找
    const cbData = nestedData(cb.text);
    masterUid = String(cbData.masterUid ?? cbData.accountId ?? cbData.userId ?? '').trim();
  }
  if (!masterUid) {
    throw new LoginError({ code: 'S189_ACCOUNT_MISSING', message: '换票后未取到账号 ID' });
  }

  // 3) 签发客户端回调地址
  const choose = await session.teleaiJson(
    `${LOGIN_ORIGIN}${LOGIN_API_PREFIX}${CHOOSE_ACCOUNT_LOGIN_PATH}`,
    {
      method: 'POST',
      body: { masterUid, redirectUri, clientId, invitationCode: '' },
      referer,
    },
  );
  checkTeleai(choose.text, CHOOSE_ACCOUNT_LOGIN_PATH);

  const data = nestedData(choose.text);
  const target = String(data.redirectUri ?? data.redirectUrl ?? data.url ?? '').trim();
  if (!target) {
    throw new LoginError({ code: 'NO_REDIRECT', message: '换票接口未返回客户端回调地址' });
  }
  return target;
}

/** 从 cookie jar 里挑出会话 token。 */
function tokenFromJar(jar) {
  const cookies = [...jar.store.entries()].map(([key, entry]) => {
    const [, path, name] = key.split('|');
    return {
      name,
      value: entry.value,
      domain: entry.domain,
      path,
      ...(entry.expires ? { expires: Math.floor(entry.expires / 1000) } : {}),
    };
  });

  // 优先已知 cookie 名。
  const known = ['x-token', 'X-Token', 'xtoken', 'operationToken', 'user_token', 'operToken'];
  for (const name of known) {
    const hit = cookies.find((c) => c.name === name && String(c.value ?? '').trim());
    if (hit) return { token: hit.value, cookies };
  }

  // 兜底：按 JWT 形态识别。
  const looksLikeJwt = (value) => {
    const parts = String(value ?? '').split('.');
    if (parts.length !== 3 || parts[0].length < 8) return false;
    try {
      return Buffer.from(parts[0], 'base64url').toString('utf8').trim().startsWith('{');
    } catch {
      return false;
    }
  };
  for (const cookie of cookies) {
    const value = String(cookie.value ?? '').trim();
    if (looksLikeJwt(value)) return { token: value, cookies };
    const colon = value.lastIndexOf(':');
    if (colon > 0 && looksLikeJwt(value.slice(colon + 1))) {
      return { token: value, cookies };
    }
  }
  return { token: '', cookies };
}

/**
 * 第二步：提交验证码完成登录。
 *
 * @param {SmsLoginSession} session `sendSmsCode` 返回的会话
 * @param {string} code 短信验证码
 * @param {object} [options]
 * @param {(msg: string) => void} [options.onProgress]
 * @returns {Promise<import('./session.js').SessionData>}
 */
export async function completeSmsLogin(session, code, options = {}) {
  if (!session || !session.publicKey) {
    throw new LoginError({
      code: 'SMS_LOGIN_MISSING',
      message: '短信登录状态丢失，请重新获取验证码',
    });
  }

  const value = String(code ?? '').trim();
  if (!value) {
    throw new LoginError({ code: 'SMS_CODE_REQUIRED', message: '验证码不能为空' });
  }
  if (!session.isFresh()) {
    throw new LoginError({
      code: 'SMS_LOGIN_EXPIRED',
      message: '验证码已超过有效期，请重新获取',
    });
  }

  if (options.onProgress) session.progress = options.onProgress;

  // ── 重新过图形验证码 ────────────────────────────────────────────
  //
  // ⚠️ 这一步不能省，也不能复用发码时的那一份。
  //
  // 实测：发码时虽然也过了图形验证码，但如果把同一份 captchaToken/
  // validateCode 带到 loginSubmit.do，189 返回 **-20010「图形验证码错误」**。
  // 原因是那份票据在 sendSmsCode.do 就用掉了，是一次性的。
  //
  // 提交前重新取图交卷，成功响应里的 validate 才是这次要用的。
  // 之后实测提交即通过（不再 -20010），并正常返回顶层 toUrl。
  if (session.captchaType && !session.captchaRefreshed) {
    session.report('正在重新验证图形验证码…');
    const solver = new Captcha189Solver({ onProgress: (msg) => session.report(msg) });
    let solution;
    try {
      solution = await solver.solve(session);
    } catch (err) {
      throw new LoginError({
        code: 'S189_CAPTCHA_FAILED',
        message: `189 图形验证码自动识别失败（提交阶段）：${err.message}`,
      });
    }
    session.captchaType = '1';
    session.captchaToken = solution.token;
    session.captchaValidate = solution.validate;
    session.captchaRefreshed = true;
  }

  // 提交时手机号要重新加密 —— 服务端不复用上一次的密文。
  const encryptedPhone = rsaPasswordMessage(session.publicKey, session.pre, session.phone);
  const encryptedCode = rsaPasswordMessage(session.publicKey, session.pre, value);

  session.report('正在提交验证码…');
  const submitRaw = await session.post189Form(
    S189_LOGIN_SUBMIT_PATH,
    {
      version: 'v2.0',
      apToken: '',
      appKey: session.appId,
      pageKey: session.pageKey,
      accountType: session.accountType,
      userName: encryptedPhone,
      epd: encryptedCode,
      captchaType: session.captchaType,
      validateCode: session.captchaValidate,
      smsValidateCode: '',
      captchaToken: session.captchaToken,
      returnUrl: encodeURIComponent(session.returnUrl),
      mailSuffix: session.mailSuffix,
      dynamicCheck: 'TRUE',
      clientType: session.clientType,
      cb_SaveName: '1',
      isOauth2: String(session.isOauth2),
      state: session.state,
      paramId: session.paramId,
    },
    { lt: session.lt, reqId: session.reqId, referer: session.referer },
  );

  const result = decode189Result(submitRaw);
  if (result.value !== S189_RESULT_OK) {
    throw new LoginError({
      code: String(result.value),
      message: result.message || submitText(result.value),
    });
  }

  const toUrl = decode189ToUrl(submitRaw);
  if (!toUrl) {
    throw new LoginError({
      code: 'S189_NO_REDIRECT',
      message: `189 未返回回跳地址。原始响应：${String(submitRaw).trim().slice(0, 300)}`,
    });
  }

  // 换票：三接口 + 最终回调。
  session.report('正在换取登录会话…');
  const target = await exchangeTicket(session, toUrl);

  session.report('正在写入登录态…');
  await session.fetch(target, {
    headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
  });

  const { token, cookies } = tokenFromJar(session.jar);
  if (!token) {
    // 这是纯 HTTP 换票的真实边界：/transfer 是单页应用，
    // x-token 由页面脚本写入，纯 HTTP 只拿到 HTML 外壳。
    throw new LoginError({
      code: 'NO_TOKEN_NEEDS_BROWSER',
      message:
        '换票完成但没拿到 x-token。/transfer 是单页应用，token 由页面脚本写入；' +
        '纯 HTTP 拿不到。请改用账号密码登录（全自动过滑块），' +
        '或用带 --browser 的方式完成换票。',
    });
  }

  return normalizeSession({
    ...emptySession(),
    token,
    cookies,
    capturedAt: new Date().toISOString(),
  });
}

export { S189_ORIGIN, S189_RESULT_OK, S189_RSA_HEX_SIZE };