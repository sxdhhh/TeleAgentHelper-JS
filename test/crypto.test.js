/**
 * 加密与解析的单元测试。
 *
 * 这些是移植时最容易出错的地方：AES-GCM 的 AAD、RSA-OAEP 的 hash、
 * AES-ECB 的填充、JWT 的 base64url 解码。任何一处偏差都会让服务端
 * 返回「密码错误」这种误导性结果，所以必须有对拍。
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import {
  createDecipheriv,
  createPublicKey,
  generateKeyPairSync,
  privateDecrypt,
  publicEncrypt,
  constants as cryptoConstants,
} from 'node:crypto';

import { aesGcmSeal } from '../src/teleagent/login.js';
import { encryptCaptchaPoint, pkcs7Pad, solveOffset } from '../src/teleagent/captcha.js';
import { decodePng, pixelAt } from '../src/teleagent/png.js';
import {
  newToken,
  parseTokenMeta,
  sessionValid,
  cookieHeader,
  normalizeSession,
  absorbSetCookies,
} from '../src/teleagent/session.js';
import { parsePoints, activityCompleted, pickSignInActivity } from '../src/teleagent/client.js';
import { redact } from '../src/logging/index.js';
import { refreshExpiry, rawToken, osName } from '../src/teleagent/refresh.js';

// ── AES-GCM ─────────────────────────────────────────────────────

test('aesGcmSeal 能被标准 GCM 解开，且 AAD 参与校验', () => {
  const key = Buffer.alloc(16, 7);
  const iv = Buffer.alloc(12, 3);
  const plaintext = Buffer.from('my-password-123', 'utf8');
  const aad = Buffer.from('loginName=u&keyId=k', 'utf8');

  const { ciphertext, tag } = aesGcmSeal(key, iv, plaintext, aad);

  // 用标准解密验证：能解出原文说明密文与 tag 都对。
  const decipher = createDecipheriv('aes-128-gcm', key, iv, { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const out = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  assert.equal(out.toString('utf8'), 'my-password-123');
});

test('aesGcmSeal 的 AAD 不一致时解密必须失败', () => {
  const key = Buffer.alloc(16, 1);
  const iv = Buffer.alloc(12, 2);
  const { ciphertext, tag } = aesGcmSeal(key, iv, Buffer.from('x'), Buffer.from('aad-A'));

  const decipher = createDecipheriv('aes-128-gcm', key, iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from('aad-B')); // 故意用不同的 AAD
  decipher.setAuthTag(tag);
  assert.throws(() => {
    Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  });
});

test('aesGcmSeal 的 tag 长度是 16 字节', () => {
  const { tag } = aesGcmSeal(Buffer.alloc(16), Buffer.alloc(12), Buffer.from('x'), Buffer.alloc(0));
  assert.equal(tag.length, 16);
});

// ── 验证码 AES-ECB ──────────────────────────────────────────────

test('encryptCaptchaPoint 用 AES-ECB + PKCS7，结果可被标准 ECB 解开', () => {
  const secretKey = '0123456789abcdef'; // 16 字节
  const plaintext = '{"x":123,"y":5}';
  const encoded = encryptCaptchaPoint(secretKey, plaintext);

  const decipher = createDecipheriv('aes-128-ecb', Buffer.from(secretKey), null);
  const decoded = Buffer.concat([
    decipher.update(Buffer.from(encoded, 'base64')),
    decipher.final(),
  ]).toString('utf8');

  assert.equal(decoded, plaintext);
});

test('encryptCaptchaPoint 拒绝非法长度的 secretKey', () => {
  assert.throws(() => encryptCaptchaPoint('short', 'x'), /长度不合法/);
  assert.throws(() => encryptCaptchaPoint('0123456789012345678901234567890123', 'x'), /长度不合法/);
});

test('pkcs7Pad 与 Node 的自动填充一致', () => {
  const data = Buffer.from('hello');
  const padded = pkcs7Pad(data, 16);
  assert.equal(padded.length, 16);
  // 补位值应等于补的字节数（11）。
  assert.equal(padded[15], 11);
});

// ── PNG 解码 ────────────────────────────────────────────────────

/** 手工构造一张最小 PNG（纯色，filter=0），用于验证解码器。 */
function makePng(width, height, rgba) {
  const channels = 4;
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter type 0
    for (let x = 0; x < width; x += 1) {
      const base = y * (stride + 1) + 1 + x * channels;
      raw[base] = rgba[0];
      raw[base + 1] = rgba[1];
      raw[base + 2] = rgba[2];
      raw[base + 3] = rgba[3];
    }
  }
  const idat = deflateSync(raw);

  const chunks = [];
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    // CRC 用 0 占位 —— 我们的解码器不校验 CRC。
    const crc = Buffer.alloc(4);
    return Buffer.concat([len, body, crc]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0; // interlace

  chunks.push(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  chunks.push(chunk('IHDR', ihdr));
  chunks.push(chunk('IDAT', idat));
  chunks.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

test('decodePng 能解出正确的尺寸与像素', () => {
  const png = makePng(4, 3, [10, 20, 30, 255]);
  const image = decodePng(png);
  assert.equal(image.width, 4);
  assert.equal(image.height, 3);
  assert.equal(image.channels, 4);

  const px = pixelAt(image, 2, 1);
  assert.deepEqual(px, { r: 10, g: 20, b: 30, a: 255 });
});

test('pixelAt 越界返回全透明', () => {
  const image = decodePng(makePng(2, 2, [1, 2, 3, 255]));
  assert.deepEqual(pixelAt(image, -1, 0), { r: 0, g: 0, b: 0, a: 0 });
  assert.deepEqual(pixelAt(image, 99, 0), { r: 0, g: 0, b: 0, a: 0 });
});

test('decodePng 拒绝非 PNG 数据', () => {
  assert.throws(() => decodePng(Buffer.from('not a png at all')), /不是合法的 PNG/);
});

// ── 滑块匹配 ────────────────────────────────────────────────────

test('solveOffset 能在纯色背景里找到唯一匹配位置', () => {
  // 背景：宽 20，全黑；滑块：宽 4，全白且不透明。
  // 只有 offset 落在「背景也是白」的位置才匹配 —— 这里构造背景在 x=7..10 是白的。
  const bg = decodePng(makePng(20, 4, [0, 0, 0, 255]));
  // 手工把 x=7..10 涂白
  for (let y = 0; y < 4; y += 1) {
    for (let x = 7; x <= 10; x += 1) {
      const idx = (y * 20 + x) * 4;
      bg.data[idx] = 255;
      bg.data[idx + 1] = 255;
      bg.data[idx + 2] = 255;
    }
  }
  const piece = decodePng(makePng(4, 4, [255, 255, 255, 255]));

  assert.equal(solveOffset(bg, piece), 7);
});

test('solveOffset 在滑块比背景宽时抛错', () => {
  const bg = decodePng(makePng(2, 2, [0, 0, 0, 255]));
  const piece = decodePng(makePng(5, 2, [255, 255, 255, 255]));
  assert.throws(() => solveOffset(bg, piece), /比背景图还宽/);
});

// ── Session / JWT ───────────────────────────────────────────────

/** 造一个未签名的 JWT（只关心载荷，服务端才验签）。 */
function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.signature`;
}

test('parseTokenMeta 能解出 tenant / accountId / exp', () => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const jwt = makeJwt({ tenant: 't1', accountId: 'a1', accountName: 'n1', exp, iat: 1 });
  const meta = parseTokenMeta(`t1:${jwt}`);
  assert.equal(meta.tenant, 't1');
  assert.equal(meta.accountId, 'a1');
  assert.equal(meta.accountName, 'n1');
  assert.equal(meta.expiresAt.getTime(), exp * 1000);
});

test('parseTokenMeta 对坏 token 抛错', () => {
  assert.throws(() => parseTokenMeta('not-a-jwt'), /格式不正确/);
  assert.throws(() => parseTokenMeta('a.b.c'), /载荷不是合法 JSON/);
});

test('newToken 会补上 tenant 前缀，已带前缀则原样返回', () => {
  const jwt = makeJwt({ tenant: 't9' });
  assert.equal(newToken(jwt), `t9:${jwt}`);
  assert.equal(newToken(`t9:${jwt}`), `t9:${jwt}`);
  assert.equal(newToken(jwt, 'explicit'), `explicit:${jwt}`);
});

test('sessionValid 按 expiresAt 判断', () => {
  const future = new Date(Date.now() + 60_000).toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();
  const base = { token: 'x', cookies: [] };
  assert.equal(sessionValid({ ...base, expiresAt: future }), true);
  assert.equal(sessionValid({ ...base, expiresAt: past }), false);
  assert.equal(sessionValid({ token: '', cookies: [] }), false);
});

test('cookieHeader 拼接并跳过空名', () => {
  const header = cookieHeader({
    cookies: [
      { name: 'a', value: '1' },
      { name: '', value: 'skip' },
      { name: 'b', value: '2' },
    ],
  });
  assert.equal(header, 'a=1; b=2');
});

test('absorbSetCookies 同名同域覆盖而不是堆积', () => {
  const session = { cookies: [] };
  absorbSetCookies(session, ['x-token=v1; Path=/; Domain=example.com'], 'example.com');
  absorbSetCookies(session, ['x-token=v2; Path=/; Domain=example.com'], 'example.com');
  assert.equal(session.cookies.length, 1);
  assert.equal(session.cookies[0].value, 'v2');
});

test('normalizeSession 从 token 推导字段', () => {
  const jwt = makeJwt({ tenant: 'tt', accountId: 'aa', exp: 9999999999 });
  const session = normalizeSession({ token: `tt:${jwt}`, cookies: [] });
  assert.equal(session.tenant, 'tt');
  assert.equal(session.accountId, 'aa');
  assert.ok(session.deviceId, '应自动生成 deviceId');
  assert.ok(session.expiresAt, '应从 exp 推导 expiresAt');
});

// ── 业务判定 ────────────────────────────────────────────────────

test('parsePoints 解析字符串余额，异常返回 0', () => {
  assert.equal(parsePoints({ current_points_balance: '123.5' }), 123.5);
  assert.equal(parsePoints({ current_points_balance: ' 42 ' }), 42);
  assert.equal(parsePoints({ current_points_balance: 'abc' }), 0);
  assert.equal(parsePoints({}), 0);
});

test('activityCompleted 大小写与空白不敏感', () => {
  assert.equal(activityCompleted({ action_status: 'completed' }), true);
  assert.equal(activityCompleted({ action_status: ' COMPLETED ' }), true);
  assert.equal(activityCompleted({ action_status: 'pending' }), false);
});

test('pickSignInActivity 按 jump_url 或 action_text 识别签到项', () => {
  const byUrl = pickSignInActivity({
    activity_data: [{ jump_url: '/x/daily_login', action_text: '去完成' }],
  });
  assert.ok(byUrl);

  const byText = pickSignInActivity({
    activity_data: [{ jump_url: '/other', action_text: '领取' }],
  });
  assert.ok(byText);

  const none = pickSignInActivity({ activity_data: [{ jump_url: '/other', action_text: '去看看' }] });
  assert.equal(none, null);
});

// ── 日志脱敏 ────────────────────────────────────────────────────

test('redact 会遮蔽敏感键与 JWT 形态的值', () => {
  const jwt = makeJwt({ tenant: 't' });
  const out = redact({
    token: jwt,
    password: 'secret123',
    nested: { cookie: 'a=1' },
    safe: 'hello',
    list: [jwt],
  });
  assert.notEqual(out.token, jwt);
  assert.ok(out.token.includes('…'));
  assert.equal(out.password.includes('secret123'), false);
  assert.equal(out.safe, 'hello');
  assert.notEqual(out.list[0], jwt);
});

test('redact 对普通长字符串不误伤', () => {
  const text = '这是一段很长的普通中文说明文字，不应该被当成凭据遮蔽掉。';
  assert.equal(redact({ msg: text }).msg, text);
});

// ── 续期辅助 ────────────────────────────────────────────────────

test('refreshExpiry 处理异常值与上限', () => {
  assert.equal(refreshExpiry(0), 7 * 24 * 3600 * 1000);
  assert.equal(refreshExpiry(-5), 7 * 24 * 3600 * 1000);
  assert.equal(refreshExpiry(3600), 3600 * 1000);
  // 超过 90 天要夹到上限
  assert.equal(refreshExpiry(365 * 24 * 3600), 90 * 24 * 3600 * 1000);
});

test('rawToken 去掉 tenant 前缀', () => {
  assert.equal(rawToken('t1:abc.def.ghi'), 'abc.def.ghi');
  assert.equal(rawToken('abc.def.ghi'), 'abc.def.ghi');
});

test('osName 返回服务端认的标识', () => {
  assert.ok(['win32', 'darwin', 'linux'].includes(osName()));
});

// ── RSA-OAEP 往返 ───────────────────────────────────────────────

test('RSA-OAEP(SHA256) 能正确包裹并解出 key||iv', () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const aesKey = Buffer.alloc(16, 9);
  const iv = Buffer.alloc(12, 5);
  const blob = Buffer.concat([aesKey, iv]);

  const encrypted = publicEncrypt(
    { key: publicKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    blob,
  );
  const decrypted = privateDecrypt(
    { key: privateKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    encrypted,
  );
  assert.deepEqual(decrypted, blob);
  assert.equal(decrypted.subarray(0, 16).length, 16);
  assert.equal(decrypted.subarray(16).length, 12);
});

test('createPublicKey 能从 base64 DER(SPKI) 还原公钥', () => {
  const { publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'der' },
  });
  const restored = createPublicKey({ key: publicKey, format: 'der', type: 'spki' });
  assert.equal(restored.asymmetricKeyType, 'rsa');
});