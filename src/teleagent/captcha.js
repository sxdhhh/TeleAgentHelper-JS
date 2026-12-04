/**
 * 滑块验证码求解。
 *
 * 上游只校验缺口**横坐标**：pointJson 恒为 {x, y=5}，没有轨迹数组，
 * 所以不需要伪造拖动轨迹 —— 直接做像素级模板匹配即可。
 *
 * 逐行对齐 Go 版 `captcha.go`，包括：
 *  - get 用 **POST** 并带 {captchaType}
 *  - 采样步长 y 每 2 行取一次
 *  - 票据是 encrypt(secretKey, token + "---" + pointJson)，不是明文拼接
 */

import { createCipheriv } from 'node:crypto';
import {
  ERR_CAPTCHA_IMAGE_MISMATCH,
  ERR_CAPTCHA_SECRET_KEY,
  HelperError,
} from './errors.js';
import { decodePng, pixelAt } from './png.js';

const CAPTCHA_GET_PATH = '/upms/public/captcha/get';
const CAPTCHA_CHECK_PATH = '/upms/public/captcha/check';
const CAPTCHA_TYPE = 'blockPuzzle';
const CAPTCHA_POINT_Y = 5;
const CAPTCHA_MAX_RETRIES = 5;

/** 服务端约定的「成功」业务码。 */
const REP_CODE_OK = '0000';

/**
 * @typedef {object} CaptchaChallenge
 * @property {string} token
 * @property {string} secretKey
 * @property {import('./png.js').DecodedImage} background
 * @property {import('./png.js').DecodedImage} piece
 */

/** 解 base64 PNG。 */
function decodeBase64Png(encoded) {
  const raw = String(encoded ?? '').trim();
  if (!raw) throw new HelperError(ERR_CAPTCHA_IMAGE_MISMATCH, '验证码图片为空');
  return decodePng(Buffer.from(raw, 'base64'));
}

/**
 * 模板匹配求缺口横向偏移。
 *
 * 遍历所有可能的 offset，计算滑块**不透明像素**与背景同位置像素的 RGB 差异均值，
 * 取均值最小的那个 offset。Go 版用 RGBA()>>8 取高字节，这里直接取字节，等价。
 *
 * @param {import('./png.js').DecodedImage} background
 * @param {import('./png.js').DecodedImage} piece
 * @returns {number}
 */
export function solveOffset(background, piece) {
  const maxX = background.width - piece.width;
  if (maxX < 0) {
    throw new HelperError(ERR_CAPTCHA_IMAGE_MISMATCH, '滑块图比背景图还宽，无法匹配');
  }

  let best = -1;
  let bestScore = Number.MAX_SAFE_INTEGER;

  for (let offset = 0; offset <= maxX; offset += 1) {
    let sum = 0;
    let count = 0;

    // y 每 2 行采一次：与 Go 版一致，既省时间又不影响精度。
    for (let y = 0; y < piece.height; y += 2) {
      for (let x = 0; x < piece.width; x += 1) {
        const p = pixelAt(piece, x, y);
        // alpha < 0x8000 视为「非滑块区域」，跳过。
        if (p.a < 128) continue;

        const b = pixelAt(background, offset + x, y);
        sum += Math.abs(p.r - b.r) + Math.abs(p.g - b.g) + Math.abs(p.b - b.b);
        count += 1;
      }
    }

    if (count === 0) continue;
    const score = sum / count;
    if (score < bestScore) {
      best = offset;
      bestScore = score;
    }
  }

  if (best < 0) {
    throw new HelperError(ERR_CAPTCHA_IMAGE_MISMATCH, '没有找到任何可匹配的像素');
  }
  return best;
}

/**
 * 用 secretKey 对内容做 AES-ECB + PKCS7 加密，再 base64。
 *
 * 上游用的是 AES/ECB/PKCS5Padding（CryptoJS 默认）—— 没有 IV，也不要 GCM。
 * Node 的 setAutoPadding(true) 默认就是 PKCS7，对 16 字节块与 PKCS5 等价。
 *
 * @param {string} secretKey
 * @param {string} plaintext
 */
export function encryptCaptchaPoint(secretKey, plaintext) {
  const key = Buffer.from(String(secretKey ?? ''), 'utf8');
  if (key.length !== 16 && key.length !== 24 && key.length !== 32) {
    throw new HelperError(ERR_CAPTCHA_SECRET_KEY, `验证码 secretKey 长度不合法：${key.length}`);
  }
  const cipher = createCipheriv(`aes-${key.length * 8}-ecb`, key, null);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return encrypted.toString('base64');
}

/** 手工 PKCS7 补位（导出仅用于测试对拍）。 */
export function pkcs7Pad(data, size) {
  const padding = size - (data.length % size);
  const result = Buffer.alloc(data.length + padding);
  data.copy(result);
  result.fill(padding, data.length);
  return result;
}

/**
 * 验证码求解器。
 *
 * `post(method, url, body)` 由调用方注入，这样登录流程可以复用它自己的
 * cookie jar 与 UA —— 验证码接口对 cookie 有依赖，用独立连接会拿不到图。
 */
export class CaptchaSolver {
  /**
   * @param {object} deps
   * @param {(method: string, url: string, body?: unknown) => Promise<any>} deps.post 返回解析后的 JSON
   * @param {string} deps.api 统一认证 API 前缀（含域名）
   * @param {number} [deps.maxRetries]
   */
  constructor({ post, api, maxRetries = CAPTCHA_MAX_RETRIES }) {
    this.post = post;
    this.api = String(api || '').replace(/\/+$/, '');
    this.maxRetries = maxRetries;
  }

  /** 取一张验证码。注意是 POST —— 用 GET 会拿不到图。 */
  async fetch() {
    const env = await this.post('POST', `${this.api}${CAPTCHA_GET_PATH}`, {
      captchaType: CAPTCHA_TYPE,
    });
    if (env?.repCode !== REP_CODE_OK) {
      throw new HelperError(
        ERR_CAPTCHA_IMAGE_MISMATCH,
        `获取滑块验证码失败（${env?.repMsg || env?.repCode || '未知'}）`,
      );
    }
    const data = env?.repData ?? {};
    return {
      token: data.token ?? '',
      secretKey: data.secretKey ?? '',
      background: decodeBase64Png(data.originalImageBase64),
      piece: decodeBase64Png(data.jigsawImageBase64),
    };
  }

  /**
   * 提交缺口坐标。
   *
   * @param {CaptchaChallenge} challenge
   * @param {string} point JSON 字符串，如 `{"x":123,"y":5}`
   */
  async checkPoint(challenge, point) {
    const pointJson = encryptCaptchaPoint(challenge.secretKey, point);
    const env = await this.post('POST', `${this.api}${CAPTCHA_CHECK_PATH}`, {
      captchaType: CAPTCHA_TYPE,
      pointJson,
      token: challenge.token,
    });
    if (env?.repCode !== REP_CODE_OK) {
      throw new HelperError(
        ERR_CAPTCHA_IMAGE_MISMATCH,
        `滑块校验失败（${env?.repMsg || env?.repCode || '未知'}）`,
      );
    }
    if (!env?.repData?.result) {
      throw new HelperError(ERR_CAPTCHA_IMAGE_MISMATCH, '滑块校验未通过');
    }
    return env.repData;
  }

  /**
   * 反复取图求解，直到拿到一次性票据。
   *
   * 票据 = encrypt(secretKey, `${token}---${pointJson}`)。
   * 登录请求体里 `captchaCheckResult.captchaVerification` 要的就是这个。
   *
   * @returns {Promise<string>}
   */
  async ticket() {
    let lastError = null;
    for (let attempt = 0; attempt < this.maxRetries; attempt += 1) {
      const challenge = await this.fetch();
      const offset = solveOffset(challenge.background, challenge.piece);
      const point = JSON.stringify({ x: offset, y: CAPTCHA_POINT_Y });
      try {
        await this.checkPoint(challenge, point);
      } catch (err) {
        // 单次失败就换一张图重试 —— 缺口位置每次都不同。
        lastError = err;
        continue;
      }
      return encryptCaptchaPoint(challenge.secretKey, `${challenge.token}---${point}`);
    }
    throw lastError ?? new HelperError(ERR_CAPTCHA_IMAGE_MISMATCH, '验证码重试次数用尽');
  }
}

export { CAPTCHA_GET_PATH, CAPTCHA_CHECK_PATH, CAPTCHA_TYPE, CAPTCHA_POINT_Y, REP_CODE_OK };