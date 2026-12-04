/**
 * 账号密码登录：天翼统一认证（master-auth）的混合加密握手。
 *
 * 流程与 Go 版 `login.go` 逐步骤对应：
 *   1. 走授权跳转，从落地 URL 里取 client_id / redirect_uri
 *   2. 解滑块拿票据
 *   3. 取服务端 RSA 公钥
 *   4. 生成 16 字节 AES key + 12 字节 IV，AES-GCM 加密密码（AAD 见下）
 *   5. 用服务端公钥 RSA-OAEP(SHA256) 包裹 key||iv
 *   6. 提交登录，跟随回调写入 x-token cookie
 *
 * ## 两个容易踩错的点
 *
 * 1. **密码原文直接加密，不要 JSON.stringify**。网页端 accountEncrypt 模块
 *    对密码原文做 AES-GCM；若加了引号，服务端解出的是 `"密码"`，
 *    比对必然失败并返回 10980039（看起来像密码错误，实则不是）。
 * 2. **AAD 必须逐字对齐**：`loginName=..&keyId=..&timestamp=..&requestId=..&clientId=..`
 *    顺序与字段名都不能改，否则服务端校验 tag 会失败。
 */

import {
  createCipheriv,
  createPublicKey,
  generateKeyPairSync,
  constants as cryptoConstants,
  publicEncrypt,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import {
  ACCOUNT_LOGIN_OK,
  ACCOUNT_SERVER_BUSY,
  AUTH_SOURCE_WEB,
  DEFAULT_ORIGIN,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  ERR_CREDENTIALS_REQUIRED,
  LOGIN_API_PREFIX,
  LOGIN_ORIGIN,
  ApiError,
  LoginError,
} from './errors.js';
import { CookieJar } from './client.js';
import { CaptchaSolver } from './captcha.js';
import { emptySession, normalizeSession } from './session.js';

const RSA_PUBLIC_KEY_PATH = '/upms/public/auth/getRsaPublicKey';
const ACCOUNT_NAME_PATH = '/upms/public/auth/accountNameLogin';

/** 读到上限就停，防止异常响应把内存打爆。 */
const MAX_LOGIN_BODY = 8 << 20;

/** 硬编码的 Referer —— 与网页端一致，服务端会校验。 */
const LOGIN_REFERER = `${LOGIN_ORIGIN}/master-auth`;

/** 带登录流程状态的一次性 HTTP 会话。 */
class LoginSession {
  constructor({ origin, userAgent, timeout }) {
    this.jar = new CookieJar();
    this.userAgent = userAgent;
    this.timeout = timeout;
    this.origin = origin;
  }

  /**
   * 发请求并返回解析后的 JSON。
   *
   * 与业务客户端不同：这里不注入 X-Token（还没有），但必须带 cookie，
   * 因为验证码与登录接口靠会话来关联「同一浏览器的连续动作」。
   */
  async post(method, url, body, extra = {}) {
    const headers = {
      Accept: extra.accept || 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      Origin: extra.origin || LOGIN_ORIGIN,
      Referer: extra.referer || LOGIN_REFERER,
      'User-Agent': this.userAgent,
    };
    const host = new URL(url).hostname;
    const cookie = this.jar.header(host);
    if (cookie) headers.Cookie = cookie;
    Object.assign(headers, extra.headers || {});

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeout);
    let response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: body === null || body === undefined ? undefined : JSON.stringify(body),
        redirect: extra.redirect || 'follow',
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      if (err?.name === 'AbortError') {
        throw new ApiError({ status: 0, message: `请求超时：${url}`, path: new URL(url).pathname });
      }
      throw new ApiError({ status: 0, message: err?.message || '网络错误', path: new URL(url).pathname });
    }
    clearTimeout(timer);

    const setCookies =
      typeof response.headers.getSetCookie === 'function'
        ? response.headers.getSetCookie()
        : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
    if (setCookies.length > 0) this.jar.absorb(setCookies, host);

    const text = await response.text();
    if (extra.raw) return { status: response.status, text, response };

    const trimmed = text.trim();
    if (!trimmed) return { status: response.status, json: {}, response };
    try {
      return { status: response.status, json: JSON.parse(trimmed), response, text };
    } catch {
      return { status: response.status, json: null, response, text: trimmed.slice(0, 200) };
    }
  }
}

/** 取回落地 URL 的地址；不跟随到外站时用它判断最终跳转。 */
function finalUrl(response) {
  try {
    return new URL(response.url);
  } catch {
    return null;
  }
}

/**
 * 走授权跳转，拿到 client_id 与回调地址。
 *
 * 站点会把参数挂在跳转链的最后一跳上，所以必须跟随重定向后读 query。
 */
async function resolveLoginFlow(session) {
  const target = `${DEFAULT_ORIGIN}/superCowork/sapi/cowork/auth?source=${AUTH_SOURCE_WEB}`;
  const { response } = await session.post('GET', target, null, {
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    origin: DEFAULT_ORIGIN,
    referer: DEFAULT_ORIGIN,
    raw: true,
  });

  const url = finalUrl(response) ?? new URL(target);
  const clientId = (url.searchParams.get('client_id') || '').trim();
  const redirectUri = (url.searchParams.get('redirect_uri') || '').trim();
  if (!clientId || !redirectUri) {
    throw new ApiError({
      status: response.status,
      message: `授权跳转缺少参数（clientId=${clientId || '空'}）`,
      path: '/superCowork/sapi/cowork/auth',
    });
  }
  return { clientId, redirectUri };
}

/** 取服务端 RSA 公钥（DER base64）。 */
async function fetchRsaKey(session, api) {
  const { json } = await session.post('GET', `${api}${RSA_PUBLIC_KEY_PATH}`, null);
  if (!json || json.code !== ACCOUNT_LOGIN_OK) {
    throw new LoginError({
      code: json?.code || '',
      message: json?.message || '获取 RSA 公钥失败',
    });
  }
  const data = json.data ?? {};
  if (!data.keyId || !data.publicKey) {
    throw new ApiError({ status: 200, message: '公钥响应缺少 keyId/publicKey', path: RSA_PUBLIC_KEY_PATH });
  }
  return { keyId: data.keyId, publicKey: data.publicKey };
}

/**
 * AES-GCM 加密，返回 { ciphertext, tag } 两段。
 *
 * Node 的 GCM 把 tag 追加在密文末尾，这里按服务端要求拆开分别提交。
 */
function aesGcmSeal(key, iv, plaintext, additionalData) {
  const cipher = createCipheriv('aes-128-gcm', key, iv, { authTagLength: 16 });
  cipher.setAAD(additionalData);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertext, tag: cipher.getAuthTag() };
}

/**
 * 组装登录请求体。
 *
 * 这里的每一步都可以和网页端 accountEncrypt 模块对照：
 *  - AES key 16 字节、IV 12 字节（GCM 标准 nonce 长度）
 *  - 明文是**密码原文**
 *  - AAD 是固定顺序的查询串
 *  - RSA-OAEP 用 SHA-256
 */
function buildLoginPayload({ username, password, clientId, redirectUri, keyData, ticket, now }) {
  const serverKey = publicKeyFromBase64Der(keyData.publicKey);

  const aesKey = randomBytes(16);
  const iv = randomBytes(12);
  const timestamp = now.getTime();
  const requestId = randomUUID();

  const additionalData = Buffer.from(
    `loginName=${username}&keyId=${keyData.keyId}&timestamp=${timestamp}&requestId=${requestId}&clientId=${clientId}`,
    'utf8',
  );

  const { ciphertext, tag } = aesGcmSeal(aesKey, iv, Buffer.from(password, 'utf8'), additionalData);

  const blob = Buffer.concat([aesKey, iv]);
  const encryptedKey = publicEncrypt(
    {
      key: serverKey,
      padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    },
    blob,
  );

  // 生成客户端密钥对：服务端之后可能用它回传加密数据。
  const { publicKey: clientPublicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });

  return {
    loginName: username,
    keyId: keyData.keyId,
    timestamp,
    requestId,
    redirectUri,
    clientId,
    encryptedKeyIv: encryptedKey.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    tag: tag.toString('base64'),
    invitationCode: '',
    captchaCheckResult: { captchaVerification: ticket },
    publicKey: clientPublicKey.toString('base64'),
  };
}

/**
 * 从 base64 DER 还原成 Node 可用的公钥对象。
 *
 * 服务端给的是 SubjectPublicKeyInfo（PKIX）编码，不是裸 RSA 参数，
 * 所以用 createPublicKey 的 DER 形式最省事。
 */
function publicKeyFromBase64Der(encoded) {
  const der = Buffer.from(String(encoded), 'base64');
  return createPublicKey({ key: der, format: 'der', type: 'spki' });
}

/** 提交登录。 */
async function postLogin(session, api, payload) {
  const { status, json } = await session.post('POST', `${api}${ACCOUNT_NAME_PATH}`, payload);
  if (!json) {
    throw new ApiError({ status, message: '登录响应不是合法 JSON', path: ACCOUNT_NAME_PATH });
  }
  if (json.code === ACCOUNT_SERVER_BUSY && status >= 500) {
    throw new LoginError({
      code: json.code,
      message: json.message || '服务端繁忙，请稍后再试',
    });
  }
  return json;
}

/**
 * 跟随登录回调，把 x-token 写进 cookie jar。
 *
 * ## 为什么默认要手动逐跳
 *
 * 登录响应里的 `redirectUri` 形如：
 *   `https://agent.teleai.com.cn/superCowork/sapi/cowork/auth?appVersion=&source=3&code=xxx`
 *
 * 这个地址会 302 到 `www.teleai.com.cn/aicloud-api/...` 再 302 回来。
 * **`fetch` 在自动跟随跨域重定向时会丢弃 Cookie**（浏览器同源策略的模拟），
 * 于是真正的 `/cowork/auth` 收不到 `operToken`，转而发起新一轮授权挑战，
 * 最后什么 x-token 都写不进来 —— 表现为「登录成功但只有 operToken」。
 *
 * 手动逐跳时，每一跳都用**当前 jar 的最新 cookie** 重新组装请求头，
 * 整条链路的身份才连得上。
 *
 * @param {LoginSession} session
 * @param {string} target
 * @param {{manual?: boolean, maxHops?: number}} [options]
 */
async function followLoginRedirect(session, target, options = {}) {
  const manual = options.manual !== false;
  const maxHops = options.maxHops ?? 8;

  if (!manual) {
    await session.post('GET', target, null, {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      origin: LOGIN_ORIGIN,
      referer: LOGIN_REFERER,
      raw: true,
    });
    return;
  }

  let url = target;
  for (let hop = 0; hop < maxHops; hop++) {
    const { status, response } = await session.post('GET', url, null, {
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      origin: LOGIN_ORIGIN,
      referer: LOGIN_REFERER,
      raw: true,
      redirect: 'manual',
    });

    const location = response.headers.get('location');
    if (!location) {
      // 没有下一跳了：这一跳就是最终页面
      return;
    }

    url = new URL(location, url).toString();
  }
}

/** 判断值是否形如 JWT：三段、首段解出来是 JSON 对象。 */
function looksLikeJwt(value) {
  const trimmed = String(value ?? '').trim();
  const parts = trimmed.split('.');
  if (parts.length !== 3 || parts[0].length < 8) return false;
  try {
    const header = Buffer.from(parts[0], 'base64url').toString('utf8').trim();
    return header.length > 1 && header.startsWith('{');
  } catch {
    return false;
  }
}

/** `<tenant>:<jwt>` 形态。 */
function looksLikeTenantJwt(value) {
  const trimmed = String(value ?? '').trim();
  const index = trimmed.lastIndexOf(':');
  if (index < 0 || index === trimmed.length - 1) return false;
  return looksLikeJwt(trimmed.slice(index + 1));
}

/**
 * 从 cookie 里挑出会话令牌。
 *
 * 优先已知名字（服务端换代时改过名），其次按 JWT 形态兜底 ——
 * 后者能扛住「cookie 名变了但值仍是 JWT」的情况。
 */
function tokenFromCookies(cookies) {
  const known = ['x-token', 'X-Token', 'xtoken', 'operationToken', 'user_token', 'operToken'];
  for (const name of known) {
    const hit = cookies.find((c) => c.name === name && String(c.value ?? '').trim());
    if (hit) return hit.value;
  }
  for (const cookie of cookies) {
    if (looksLikeJwt(cookie.value) || looksLikeTenantJwt(cookie.value)) return cookie.value;
  }
  return '';
}

/** 把 jar 里的 cookie 转成会话结构。 */
function cookiesFromJar(jar) {
  return [...jar.store.entries()].map(([key, entry]) => {
    const [, path, name] = key.split('|');
    return {
      name,
      value: entry.value,
      domain: entry.domain,
      path,
      ...(entry.expires ? { expires: Math.floor(entry.expires / 1000) } : {}),
    };
  });
}

/**
 * 账号密码登录。
 *
 * @param {object} options
 * @param {string} options.username
 * @param {string} options.password
 * @param {string} [options.userAgent]
 * @param {number} [options.timeout]
 * @param {() => Date} [options.now]
 * @returns {Promise<import('./session.js').SessionData>}
 */
export async function passwordLogin(options) {
  const username = String(options.username ?? '').trim();
  const password = String(options.password ?? '');
  if (!username || !password) {
    throw new LoginError({ code: ERR_CREDENTIALS_REQUIRED, message: '账号和密码不能为空' });
  }

  const now = options.now ?? (() => new Date());
  const userAgent = options.userAgent || DEFAULT_USER_AGENT;
  const timeout = options.timeout ?? DEFAULT_TIMEOUT_MS;
  const api = `${LOGIN_ORIGIN}${LOGIN_API_PREFIX}`;

  const session = new LoginSession({ origin: DEFAULT_ORIGIN, userAgent, timeout });

  // 1) 授权跳转
  const { clientId, redirectUri } = await resolveLoginFlow(session);

  // 2) 滑块票据。登录接口对 captchaVerification 是必填校验。
  const solver = new CaptchaSolver({
    api,
    post: (method, url, body) => session.post(method, url, body).then((r) => r.json),
  });
  const ticket = await solver.ticket();

  // 3) 服务端公钥
  const keyData = await fetchRsaKey(session, api);

  // 4) 组装并提交
  const payload = buildLoginPayload({
    username,
    password,
    clientId,
    redirectUri,
    keyData,
    ticket,
    now: now(),
  });
  const env = await postLogin(session, api, payload);

  if (env.code !== ACCOUNT_LOGIN_OK) {
    const data = env.data ?? {};
    throw new LoginError({
      code: env.code || '',
      message: env.message || '登录失败',
      errCount: Number.isFinite(data.errCount) ? data.errCount : 0,
    });
  }

  const redirectUriFromLogin = String(env.data?.redirectUri ?? '').trim();
  if (!redirectUriFromLogin) {
    throw new ApiError({ status: 200, message: '登录成功但响应里没有回调地址', path: ACCOUNT_NAME_PATH });
  }

  // 5) 跟随回调，写入 x-token
  //
  // ⚠️ 必须 **手动逐跳** 跟随，不能用 fetch 的 redirect: 'follow'。
  //
  // 登录响应给的 redirectUri 指向 agent.teleai.com.cn，那边会 302 到
  // www.teleai.com.cn 再 302 回来。fetch 在自动跟随跨域重定向时**不带 Cookie**
  // （浏览器安全规则），于是真正的 /cowork/auth 拿不到 operToken，
  // 转而发起新一轮授权挑战，结果一个 x-token 都写不进来。
  //
  // 实测：自动 follow 后 jar 里只有 operToken + acw_tc；
  //       手动逐跳（每跳都带当前 jar 的 cookie）才能拿到 X-Token。
  await followLoginRedirect(session, redirectUriFromLogin, { manual: true });

  const cookies = cookiesFromJar(session.jar);
  const token = tokenFromCookies(cookies);
  if (!token) {
    throw new ApiError({ status: 200, message: '登录流程完成但没拿到 x-token cookie', path: 'login' });
  }

  const result = normalizeSession({
    ...emptySession(),
    token,
    cookies,
    capturedAt: now().toISOString(),
  });
  return result;
}

export { aesGcmSeal, buildLoginPayload, tokenFromCookies, looksLikeJwt, looksLikeTenantJwt };