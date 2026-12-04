/**
 * 天翼账号（189）图形验证码自动求解。
 *
 * ## 这套接口的特殊之处
 *
 * 189 的验证码接口不走常规 JSON，而是：
 *   1. **JSONP**：响应是 `callback_1712({...})`，要剥壳。
 *   2. **自有加密信封**：参数放在 `pb`（密文）与 `cp`（加密的密钥）里，
 *      明文从不出现。密钥是一次性随机 16 字节，AES-128-CBC（key 兼作 IV），
 *      再用 189 页面里写死的 RSA-1024 公钥（PKCS#1 v1.5）加密密钥本身。
 *   3. **明文形态敏感**：服务端会比对解密后的 JSON 字节形态，
 *      `&` 不能转义成 `\u0026`，不能有换行 —— 否则报 58888 参数错误。
 *   4. **reqId 字符集受限**：32 位小写字母+数字（base36 形态），纯 hex 会被拒。
 *
 * ## 求解流程
 *
 * 取图（get.do）→ 底图是 JPEG、拼图块是 PNG → 灰度归一化互相关找缺口 x →
 * 造一条真人形态的拖动轨迹 → 交卷（check.do）→ 解开回包拿 validate。
 *
 * 失败可重试：缺口算错时服务端返回 50002，换一张图重来即可（默认 3 次）。
 */

import crypto from 'node:crypto';
import { decodeJpeg } from './jpeg.js';
import { decodePng } from './png.js';

// ── 常量 ────────────────────────────────────────────────────────

const CAPTCHA_GET_PATH = '/gw/captcha/get.do';
const CAPTCHA_CHECK_PATH = '/gw/captcha/check.do';
const CAPTCHA_VERSION = '1.0.1';
const CAPTCHA_WIDTH = '310';
const CAPTCHA_TYPE_CODE = 1;

/**
 * 网页端上报的设备指纹。
 *
 * 抓包实测 `captch.min.js` 上报的是数字 218789835（不是摘要字符串），
 * 多次独立会话取值一致，因此按固定值使用。
 */
const CAPTCHA_FINGERPRINT = 218789835;

/** 交卷成功时 result 的取值。 */
const RESULT_OK = '0';

/** 缺口算错就换图重来，最多这么多次。 */
const MAX_TRIES = 3;

/** 交卷上报的拖动轨迹：点数与单步耗时都按真人取值。 */
const DRAG_STEPS = 40;
const DRAG_MIN_MS = 12;
const DRAG_MAX_MS = 36;

/** 错误码。 */
const CODE_REJECTED = '50002';
const CODE_SERVER = '59999';
const CODE_EXPIRED = '50001';
const CODE_BAD_PARAM = '58888';

/**
 * 189 图形验证码接口的 RSA-1024 公钥（SPKI base64）。
 *
 * 摘自登录页的 `captch.min.js`。它只用来加密一次性 AES 密钥，
 * 不是账号密码登录用的那把。
 */
const CAPTCHA_RSA_PUBLIC_KEY =
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDky91Sokyr2UI/K87VMiZp/Pmiggg4fFKgclUZoPCoO+FvdeU/wSvv59Z6fEZi4Uvtzzv5UqCMfFRykokoiGSq8B3X1kr24RbtsWif/+pxfRDCA8tXw3V2DIZ/a03tg8BBgQLpdWuwTmM1448WFIs5O9pyFgjKDFoo5cWvs88HBQIDAQAB';

// ── 加密信封 ────────────────────────────────────────────────────

/**
 * 复刻网页端 `JSON.stringify` 的字节形态。
 *
 * 服务端会比对解密后的明文形态。JS 原生 `JSON.stringify` 本身就不转义
 * `< > &`，所以直接用即可；这里显式写出来是为了提醒：**不要**经过任何
 * 会做 HTML 转义的序列化器。
 *
 * @param {unknown} payload
 * @returns {Buffer}
 */
function marshalPlain(payload) {
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

/** 解析内置公钥。 */
let cachedPublicKey = null;
function captchaPublicKey() {
  if (cachedPublicKey) return cachedPublicKey;
  cachedPublicKey = crypto.createPublicKey({
    key: Buffer.from(CAPTCHA_RSA_PUBLIC_KEY, 'base64'),
    format: 'der',
    type: 'spki',
  });
  return cachedPublicKey;
}

/**
 * 生成网页端形态的随机串：从 `a-z0-9` 里取 n 个字符。
 *
 * 对应 JS 里的 `uuid(n)`：`t[r(383)]=function(t){...alphabet.split("")[Math.floor(36*Math.random())]...}`，
 * 字母表就是 `"abcdefghijklmnopqrstuvwxyz0123456789"`。
 *
 * @param {number} length
 * @returns {string}
 */
function randomString(length) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (const byte of crypto.randomBytes(length)) out += alphabet[byte % alphabet.length];
  return out;
}

/**
 * 生成 `pb` / `cp` 信封。
 *
 * ## 密钥必须是 ASCII 字符，这一条错了就报 59999
 *
 * 网页端的做法（从 captch.min.js 逆出来）：
 *
 * ```js
 * keyStr = uuid(16)                       // 16 个 a-z0-9 字符
 * n      = getBase64Str(keyStr)           // base64( UTF8(keyStr) )
 * cp     = rsaEncrypt(n, pubkey)          // 加密的是这个 base64 字符串
 * key    = getBase64Parse(n)              // 解回来 = 那 16 个 ASCII 字符
 * pb     = aesEncrypt(明文, key, iv=key)
 * ```
 *
 * 关键点：`getBase64Str` 把输入当 **UTF-8 文本**解析再 base64，
 * `getBase64Parse` 再 base64 解回文本 —— 所以 AES 密钥是
 * **16 个可打印字符**，不是 16 个随机字节。
 *
 * 实测对照（同一张图、同一缺口，只改这一处）：
 *   16 个随机字节作密钥 → check.do 返回 59999「系统异常」
 *   16 个 ASCII 字符作密钥 → check.do 正常返回 data（通过）
 *
 * @param {Buffer} plaintext
 * @returns {{pb: string, cp: string, key: Buffer, reqId: string}}
 */
function newEnvelope(plaintext) {
  // 1) 16 个 ASCII 字符当密钥材料
  const keyText = randomString(16);
  // 2) 它的 base64 —— 交给 RSA 加密的正是这个字符串
  const keyB64 = Buffer.from(keyText, 'utf8').toString('base64');
  // 3) AES 密钥就是那 16 个字符的字节
  const key = Buffer.from(keyB64, 'base64');
  if (key.length !== 16) throw new Error(`验证码密钥长度异常：${key.length}`);

  const cipher = crypto.createCipheriv('aes-128-cbc', key, key);
  const cipherText = Buffer.concat([cipher.update(plaintext), cipher.final()]);

  const encryptedKey = crypto.publicEncrypt(
    { key: captchaPublicKey(), padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(keyB64, 'utf8'),
  );

  return {
    pb: cipherText.toString('hex').toUpperCase(),
    cp: encryptedKey.toString('hex'),
    key,
    reqId: randomString(32),
  };
}

/**
 * 用本次请求的密钥解开服务端回传的密文。
 *
 * ## 回包是 hex，不是 base64
 *
 * 这一点很容易搞错：请求里的 `pb` 是 hex，回包里的 `data` **也是 hex**
 * （416 个字符 → 208 字节，正好 16 的倍数）。按 base64 解会得到 312 字节、
 * 长度不是 16 的倍数，OpenSSL 报 `wrong final block length`。
 *
 * 实测：同一份回包按 hex 解 → `{"captchaType":1,"token":"...","validate":"..."}`
 *
 * @param {Buffer} key
 * @param {string} encoded
 * @returns {Buffer}
 */
function decryptPayload(key, encoded) {
  const text = String(encoded ?? '').trim();
  if (!text) throw new Error('验证码回包为空');

  const looksHex = /^[0-9a-fA-F]+$/.test(text) && text.length % 2 === 0;
  const cipherText = looksHex ? Buffer.from(text, 'hex') : Buffer.from(text, 'base64');

  if (!cipherText.length || cipherText.length % 16 !== 0) {
    throw new Error(`验证码回包长度异常（${cipherText.length} 字节，需为 16 的倍数）`);
  }
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, key);
  return Buffer.concat([decipher.update(cipherText), decipher.final()]);
}

// ── JSONP ───────────────────────────────────────────────────────

/**
 * 把 `callback_1712({...})` 拆成对象。
 *
 * @param {string} raw
 * @returns {object}
 */
function parseJsonp(raw) {
  const text = String(raw ?? '').trim();
  const start = text.indexOf('(');
  const end = text.lastIndexOf(')');
  if (start < 0 || end <= start) {
    throw new Error(`验证码接口返回了非 JSONP 内容：${text.slice(0, 80)}`);
  }
  return JSON.parse(text.slice(start + 1, end));
}

/** 取 result / msg。 */
function resultFields(payload) {
  const result = String(payload?.result ?? '').trim();
  const message = payload?.msg == null ? '' : String(payload.msg).trim();
  return { result, message };
}

// ── 图像 ────────────────────────────────────────────────────────

/** 去掉 `data:image/...;base64,` 前缀。 */
function dataUrlPayload(encoded) {
  const text = String(encoded ?? '');
  const comma = text.indexOf(',');
  return comma >= 0 ? text.slice(comma + 1) : text;
}

/**
 * 解码 data URL 形式的验证码图片，自动识别 JPEG / PNG。
 *
 * 底图是 JPEG，拼图块是 PNG —— 两处都要能解。
 *
 * @param {string} encoded
 * @returns {{width: number, height: number, channels: number, data: Uint8Array}}
 */
function decodeImage(encoded) {
  const buf = Buffer.from(dataUrlPayload(encoded).trim(), 'base64');
  if (buf.length < 8) throw new Error('验证码图片为空');

  if (buf[0] === 0xff && buf[1] === 0xd8) return decodeJpeg(buf);
  if (buf[0] === 0x89 && buf[1] === 0x50) return decodePng(buf);
  throw new Error(`无法识别的验证码图片格式（magic ${buf.subarray(0, 4).toString('hex')}）`);
}

/** 取某个像素的亮度（0-255）。 */
function luminance(image, x, y) {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) return 0;
  const index = (y * image.width + x) * image.channels;
  const data = image.data;
  if (image.channels >= 3) {
    return 0.299 * data[index] + 0.587 * data[index + 1] + 0.114 * data[index + 2];
  }
  return data[index];
}

/** 取 alpha（无 alpha 通道视为不透明）。 */
function alphaAt(image, x, y) {
  if (image.channels !== 4) return 255;
  return image.data[(y * image.width + x) * 4 + 3];
}

/**
 * 用灰度归一化互相关找出拼图块在底图中的横坐标。
 *
 * ## 为什么不用像素差
 *
 * 189 的拼图块带描边与阴影，与底图对应区域并非逐像素一致（实测直接比
 * 像素差的最佳位置平均差高达 88，等于没匹配上）。换成**去均值的互相关系数**
 * 后，正确位置通常在 0.9 以上，第二名断崖式下跌（实测 0.97 vs 0.59），
 * 区分度非常好。
 *
 * @param {object} background 底图
 * @param {object} piece 拼图块
 * @returns {{offset: number, score: number}}
 */
export function solveOffset(background, piece) {
  const maxX = background.width - piece.width;
  if (maxX < 0) throw new Error('拼图块比底图还宽');

  // 预采样拼图块的不透明像素（y 每 2 行取一次，够准且快一倍）
  const samples = [];
  for (let y = 0; y < piece.height; y += 2) {
    for (let x = 0; x < piece.width; x++) {
      if (alphaAt(piece, x, y) < 128) continue;
      samples.push({ x, y, lum: luminance(piece, x, y) });
    }
  }
  if (!samples.length) throw new Error('拼图块没有不透明像素');

  const n = samples.length;
  let pieceMean = 0;
  for (const s of samples) pieceMean += s.lum;
  pieceMean /= n;

  let pieceDev = 0;
  for (const s of samples) pieceDev += (s.lum - pieceMean) ** 2;
  if (pieceDev === 0) throw new Error('拼图块灰度为常数，无法匹配');

  const window = new Float64Array(n);
  let best = -1;
  let bestScore = -Infinity;

  for (let offset = 0; offset <= maxX; offset++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const s = samples[i];
      const lum = luminance(background, offset + s.x, s.y);
      window[i] = lum;
      sum += lum;
    }
    const mean = sum / n;

    let cov = 0;
    let winDev = 0;
    for (let i = 0; i < n; i++) {
      const d = window[i] - mean;
      cov += (samples[i].lum - pieceMean) * d;
      winDev += d * d;
    }
    if (winDev === 0) continue;

    const score = cov / Math.sqrt(pieceDev * winDev);
    if (score > bestScore) {
      bestScore = score;
      best = offset;
    }
  }

  if (best < 0) throw new Error('未能定位缺口');
  return { offset: best, score: bestScore };
}

/**
 * 按真人拖动造一条轨迹。
 *
 * 约束：所有 `pointDiff` 之和必须**正好等于**缺口坐标，否则服务端判定
 * 位移对不上。耗时落在 12–36ms 之间，每 3 步取一次上限，模拟加速。
 *
 * @param {number} offset
 * @returns {{rates: Array<{pointDiff: number, timeDiff: number}>, dragTime: number}}
 */
export function buildTrace(offset) {
  const rates = [{ pointDiff: 0, timeDiff: 0 }];
  if (offset <= 0) return { rates, dragTime: DRAG_MIN_MS };

  let totalMs = 0;
  let previous = 0;
  for (let step = 1; step <= DRAG_STEPS; step++) {
    // 按累计位移分配增量，保证总和精确等于 offset（整数除法不会丢）
    const current = Math.floor((offset * step) / DRAG_STEPS);
    const diff = current - previous;
    previous = current;
    const gap = step % 3 === 0 ? DRAG_MAX_MS : DRAG_MIN_MS;
    totalMs += gap;
    rates.push({ pointDiff: diff, timeDiff: gap });
  }
  return { rates, dragTime: totalMs };
}

// ── 主流程 ──────────────────────────────────────────────────────

/**
 * 189 验证码求解器。
 *
 * 由 `smslogin.js` 在「需要图形验证码」时调用，结果回填到发码/提交请求里。
 */
export class Captcha189Solver {
  /**
   * @param {object} options
   * @param {(msg: string) => void} [options.onProgress] 过程回调
   */
  constructor(options = {}) {
    this.onProgress = options.onProgress || null;
  }

  report(message) {
    if (this.onProgress) {
      try {
        this.onProgress(message);
      } catch {
        // 回调异常不影响主流程
      }
    }
  }

  /**
   * 发一次 JSONP 请求。
   *
   * @param {object} session SmsLoginSession（提供 fetch 与 cookie）
   * @param {string} path
   * @param {object} envelope
   * @returns {Promise<object>}
   */
  async call(session, path, envelope) {
    // 查询串顺序与网页端一致；服务端对 pb/cp 长度固定，顺序敏感度不明，
    // 保持一致最稳。
    const query = [
      ['pb', envelope.pb],
      ['cp', envelope.cp],
      ['appId', session.appId],
      ['version', CAPTCHA_VERSION],
      ['reqId', envelope.reqId],
      ['callback', `callback_${Date.now()}`],
    ]
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join('&');

    const { status, text } = await session.fetch(
      `${session.origin || 'https://open.e.189.cn'}${path}?${query}`,
      {
        headers: {
          Accept: '*/*',
          Referer: session.referer || '',
        },
      },
    );
    if (status !== 200) {
      throw new Error(`验证码接口 ${path} 返回 ${status}`);
    }
    return parseJsonp(text);
  }

  /**
   * 取一张新图。
   *
   * @param {object} session
   * @returns {Promise<{token: string, background: object, piece: object}>}
   */
  async fetch(session) {
    const plain = marshalPlain({
      appId: session.appId,
      captchaType: CAPTCHA_TYPE_CODE,
      referer: session.referer,
      time: Date.now(),
      finger: CAPTCHA_FINGERPRINT,
      width: CAPTCHA_WIDTH,
    });

    const response = await this.call(session, CAPTCHA_GET_PATH, newEnvelope(plain));
    const { result, message } = resultFields(response);
    if (result !== RESULT_OK) {
      throw new Error(`获取 189 图形验证码失败（${result} ${message || '未知原因'}）`);
    }

    const data = response?.data;
    if (!data || typeof data !== 'object') throw new Error('验证码回包缺少 data');

    const token = String(data.token ?? '').trim();
    const backgroundText = String(data.bg ?? '').trim();
    const pieceText = String(data.front ?? '').trim();
    if (!token || !backgroundText || !pieceText) {
      throw new Error('验证码回包字段不完整');
    }

    return {
      token,
      background: decodeImage(backgroundText),
      piece: decodeImage(pieceText),
    };
  }

  /**
   * 交卷，成功时返回服务端回传的 `validate` 票据。
   *
   * @param {object} session
   * @param {{token: string}} challenge
   * @param {number} offset
   * @returns {Promise<string>}
   */
  async check(session, challenge, offset) {
    const { rates, dragTime } = buildTrace(offset);

    const plain = marshalPlain({
      token: challenge.token,
      captchaType: CAPTCHA_TYPE_CODE,
      points: [{ x: offset, y: 0 }],
      rates,
      dragTime,
      time: Date.now(),
      finger: CAPTCHA_FINGERPRINT,
    });

    const envelope = newEnvelope(plain);
    const response = await this.call(session, CAPTCHA_CHECK_PATH, envelope);
    const { result, message } = resultFields(response);
    if (result !== RESULT_OK) {
      const err = new Error(`189 图形验证码校验失败（${result} ${message || '未知原因'}）`);
      err.code = result;
      throw err;
    }

    // 成功时 data 是用本次请求密钥加密的 base64 文本，解开后取 validate。
    const encoded = response?.data;
    if (typeof encoded !== 'string') throw new Error('交卷回包缺少密文');

    const decrypted = decryptPayload(envelope.key, encoded);
    let decoded;
    try {
      decoded = JSON.parse(decrypted.toString('utf8'));
    } catch {
      throw new Error('交卷回包解密后不是 JSON');
    }

    const validate = String(decoded?.validate ?? '').trim();
    if (!validate) throw new Error('交卷回包缺少 validate');
    return validate;
  }

  /**
   * 完整求解：取图 → 算缺口 → 交卷，失败换图重试。
   *
   * @param {object} session
   * @returns {Promise<{token: string, validate: string, offset: number}>}
   */
  async solve(session) {
    let lastError = null;

    for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
      let challenge;
      try {
        challenge = await this.fetch(session);
      } catch (err) {
        // 取图失败通常是会话或参数问题，重试无意义
        throw err;
      }

      let offset;
      let score;
      try {
        ({ offset, score } = solveOffset(challenge.background, challenge.piece));
      } catch (err) {
        lastError = err;
        continue;
      }

      this.report(
        `189 图形验证码：第 ${attempt} 次取图，缺口 x=${offset}（相关系数 ${score.toFixed(2)}），正在交卷…`,
      );

      try {
        const validate = await this.check(session, challenge, offset);
        this.report('189 图形验证码：已通过');
        return { token: challenge.token, validate, offset };
      } catch (err) {
        lastError = err;
        const code = err.code;
        if (code === CODE_EXPIRED || code === CODE_REJECTED) {
          // 图过期或缺口算错，换一张重来
          continue;
        }
        if (code === CODE_SERVER || code === CODE_BAD_PARAM) {
          // 服务端异常 / 参数被判非法，换图也没用
          throw this.friendlyError(err);
        }
        // 其他错误（网络等）也重试
        continue;
      }
    }

    if (lastError) throw this.friendlyError(lastError);
    throw new Error('189 图形验证码自动处理失败');
  }

  /** 把服务端错误码翻译成能照着做的提示。 */
  friendlyError(err) {
    const code = err?.code;
    if (code === CODE_SERVER) {
      return new Error(
        '189 图形验证码服务返回系统异常（59999），这是天翼账号侧的问题。' +
          '该号码现在必须过图形验证码才能发短信，建议改用账号密码登录，或过几小时再试。',
      );
    }
    if (code === CODE_BAD_PARAM) {
      return new Error(
        '189 图形验证码接口判定参数非法（58888），登录页的加密参数可能已升级。' +
          '建议改用账号密码登录。',
      );
    }
    return err;
  }
}

export {
  CAPTCHA_GET_PATH,
  CAPTCHA_CHECK_PATH,
  CAPTCHA_RSA_PUBLIC_KEY,
  CAPTCHA_FINGERPRINT,
  MAX_TRIES,
  DRAG_STEPS,
};