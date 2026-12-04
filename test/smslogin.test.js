/**
 * 短信登录的单元测试。
 *
 * 重点验证三处最易错的地方：
 *  1. 189 的 RSA 是 PKCS#1 v1.5 + hex（不是主站的 OAEP + base64）
 *  2. hex 要左补零到 256 字符
 *  3. encodeKeepColon 的保留字符集（冒号保留、斜杠不保留）
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createDecipheriv,
  generateKeyPairSync,
  privateDecrypt,
  constants as cryptoConstants,
} from 'node:crypto';
import { pkcs1v15Decrypt } from './helpers/pkcs1.mjs';

import {
  normalizePhone,
  validMainlandPhone,
  rsaPasswordMessage,
  encodeKeepColon,
  decode189Result,
} from '../src/teleagent/smslogin.js';

// ── 手机号处理 ──────────────────────────────────────────────────

test('normalizePhone 去掉分隔符与前缀', () => {
  assert.equal(normalizePhone('138 0000 0001'), '13800000001');
  assert.equal(normalizePhone('138-0000-0001'), '13800000001');
  assert.equal(normalizePhone('+8613800000001'), '13800000001');
  assert.equal(normalizePhone('8613800000001'), '13800000001');
  assert.equal(normalizePhone(' 13800000001 '), '13800000001');
});

test('normalizePhone 不动已经规范的号码', () => {
  assert.equal(normalizePhone('13800000001'), '13800000001');
});

test('validMainlandPhone 只接受合法号段', () => {
  assert.equal(validMainlandPhone('13800000001'), true);
  assert.equal(validMainlandPhone('19900000001'), true);
  assert.equal(validMainlandPhone('1380000000'), false); // 10 位
  assert.equal(validMainlandPhone('138000000012'), false); // 12 位
  assert.equal(validMainlandPhone('12800000001'), false); // 第二位 2 不合法
  assert.equal(validMainlandPhone('23800000001'), false); // 不以 1 开头
  assert.equal(validMainlandPhone(''), false);
});

// ── encodeKeepColon ─────────────────────────────────────────────

test('encodeKeepColon 保留冒号，编码斜杠', () => {
  // 这是 189 的怪癖：https:// 的斜杠会被编码，但冒号不会。
  assert.equal(encodeKeepColon('https://a.com/x'), 'https:%2F%2Fa.com%2Fx');
});

test('encodeKeepColon 保留 unreserved 字符', () => {
  const allowed = 'abcXYZ019-_.~:';
  assert.equal(encodeKeepColon(allowed), allowed);
});

test('encodeKeepColon 按 UTF-8 字节编码中文', () => {
  assert.equal(encodeKeepColon('中'), '%E4%B8%AD');
  assert.equal(encodeKeepColon('中文'), '%E4%B8%AD%E6%96%87');
});

test('encodeKeepColon 用大写十六进制', () => {
  const out = encodeKeepColon(' ');
  assert.equal(out, '%20');
  assert.equal(out.includes('%2'), true); // 大写数字无影响，确认格式
  assert.equal(encodeKeepColon('?'), '%3F');
});

test('encodeKeepColon 处理空串', () => {
  assert.equal(encodeKeepColon(''), '');
  assert.equal(encodeKeepColon(null), '');
  assert.equal(encodeKeepColon(undefined), '');
});

// ── 189 RSA 加密 ────────────────────────────────────────────────

/** 生成一把 1024 位公钥，导出成 base64 DER(SPKI) —— 与 189 的返回形态一致。 */
function make189Key() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 1024,
    // 公钥给 DER(SPKI)：这是 189 返回的形态，也是 rsaPasswordMessage 的入参。
    // 私钥给 PEM：privateDecrypt 需要能被 OpenSSL 识别，DER 裸字节它不认。
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKey, privateKey };
}

test('rsaPasswordMessage 用 PKCS1v1.5 且能被私钥解开', () => {
  const { publicKey, privateKey } = make189Key();
  const prefix = 'NRP_';
  const plaintext = '13800000001';

  const encoded = rsaPasswordMessage(publicKey.toString('base64'), prefix, plaintext);

  // 前缀必须在最前面。
  assert.ok(encoded.startsWith(prefix), `应以 ${prefix} 开头，实际：${encoded.slice(0, 10)}`);

  const hex = encoded.slice(prefix.length);
  // 密文 hex 长度固定 256（RSA-1024 = 128 字节 = 256 hex）。
  assert.equal(hex.length, 256, `hex 长度应为 256，实际 ${hex.length}`);

  // 解开 PKCS#1 v1.5 填充，必须还原出原文。
  // 不用 privateDecrypt(RSA_PKCS1_PADDING)：Node 20 起该组合被禁（CVE-2023-46809），
  // 与 Node 22/24 行为不一致。helper 用 NO_PADDING + 手工剥填充，
  // 顺带验证块头必须是 00 02 —— 这本身就是「确实是 PKCS#1 v1.5」的硬证据。
  const decrypted = pkcs1v15Decrypt(privateKey, Buffer.from(hex, 'hex'));
  assert.equal(decrypted.toString('utf8'), plaintext);
});

test('rsaPasswordMessage 的密文不是 OAEP（确认用对了填充方式）', () => {
  const { publicKey, privateKey } = make189Key();
  const encoded = rsaPasswordMessage(publicKey.toString('base64'), '', 'x');
  const cipher = Buffer.from(encoded, 'hex');

  // 用 OAEP 解会失败 —— 反证它确实是 PKCS1v1.5。
  assert.throws(() => {
    privateDecrypt(
      { key: privateKey, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      cipher,
    );
  });
});

test('rsaPasswordMessage 对同一输入产生不同密文（PKCS1 随机填充）', () => {
  const { publicKey } = make189Key();
  const b64 = publicKey.toString('base64');
  const a = rsaPasswordMessage(b64, '', '13800000001');
  const b = rsaPasswordMessage(b64, '', '13800000001');
  assert.notEqual(a, b, '两次加密应不同（随机填充），否则说明实现有问题');
});

test('rsaPasswordMessage 对坏公钥抛错', () => {
  assert.throws(() => rsaPasswordMessage('not-a-valid-key', '', 'x'));
  assert.throws(() => rsaPasswordMessage('', '', 'x'));
});

// ── 189 响应解析 ────────────────────────────────────────────────

test('decode189Result 解析成功响应', () => {
  const r = decode189Result('{"result":0,"message":"ok","data":{"toUrl":"https://x"}}');
  assert.equal(r.value, 0);
  assert.equal(r.message, 'ok');
  assert.equal(r.data.toUrl, 'https://x');
});

test('decode189Result 解析失败响应', () => {
  const r = decode189Result('{"result":3,"message":"频繁"}');
  assert.equal(r.value, 3);
  assert.equal(r.message, '频繁');
  assert.equal(r.data, null);
});

test('decode189Result 兼容 code 字段', () => {
  const r = decode189Result('{"code":"1","msg":"错了"}');
  assert.equal(r.value, 1);
  assert.equal(r.message, '错了');
});

test('decode189Result 对非 JSON 抛错', () => {
  assert.throws(() => decode189Result('<html>error</html>'), /不是 JSON/);
});

// ── 加密往返（模拟完整的「加密→解密」链路）──────────────────────

test('手机号与验证码分别加密后都能独立解开', () => {
  const { publicKey, privateKey } = make189Key();
  const b64 = publicKey.toString('base64');
  const prefix = 'pre';

  const encPhone = rsaPasswordMessage(b64, prefix, '13800000001');
  const encCode = rsaPasswordMessage(b64, prefix, '123456');

  const decPhone = pkcs1v15Decrypt(privateKey, Buffer.from(encPhone.slice(prefix.length), 'hex')).toString('utf8');

  const decCode = pkcs1v15Decrypt(privateKey, Buffer.from(encCode.slice(prefix.length), 'hex')).toString('utf8');

  assert.equal(decPhone, '13800000001');
  assert.equal(decCode, '123456');
});