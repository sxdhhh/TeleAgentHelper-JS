/**
 * 189 图形验证码求解器的单元测试。
 *
 * 重点覆盖这次踩到的三个坑，它们都不会在「看起来能跑」时暴露：
 *   1. AES 密钥必须是 16 个 ASCII 字符（不是 16 个随机字节）—— 错了报 59999
 *   2. 交卷回包的 data 是 hex（不是 base64）—— 错了报 wrong final block length
 *   3. 拖动轨迹的 pointDiff 之和必须精确等于缺口坐标
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { solveOffset, buildTrace } from '../src/teleagent/captcha189.js';
import { decodeJpeg, isJpeg } from '../src/teleagent/jpeg.js';
import { decodePng } from '../src/teleagent/png.js';

// ── 轨迹 ────────────────────────────────────────────────────────

test('轨迹的位移总和精确等于缺口坐标', () => {
  for (const offset of [1, 7, 42, 131, 202, 255]) {
    const { rates } = buildTrace(offset);
    const total = rates.reduce((sum, r) => sum + r.pointDiff, 0);
    assert.equal(total, offset, `offset=${offset} 时总和是 ${total}`);
  }
});

test('轨迹的耗时总和与 dragTime 一致', () => {
  const { rates, dragTime } = buildTrace(120);
  const total = rates.reduce((sum, r) => sum + r.timeDiff, 0);
  assert.equal(total, dragTime);
});

test('轨迹首点是零位移零耗时', () => {
  const { rates } = buildTrace(80);
  assert.deepEqual(rates[0], { pointDiff: 0, timeDiff: 0 });
});

test('缺口为 0 时只有初始点', () => {
  const { rates } = buildTrace(0);
  assert.equal(rates.length, 1);
});

test('轨迹耗时落在真人区间（12-36ms）', () => {
  const { rates } = buildTrace(100);
  for (const r of rates.slice(1)) {
    assert.ok(r.timeDiff >= 12 && r.timeDiff <= 36, `异常耗时 ${r.timeDiff}`);
  }
});

// ── 缺口求解 ────────────────────────────────────────────────────

/** 造一张合成底图与拼图块，缺口位置已知。 */
function makeSynthetic(width, height, pieceW, pieceH, gapX) {
  // 底图：左半暗、右半亮，加上一些纹理，避免常数区域
  const bg = { width, height, channels: 3, data: new Uint8Array(width * height * 3) };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 3;
      const base = x < width / 2 ? 40 : 200;
      const noise = ((x * 7 + y * 13) % 17) - 8;
      bg.data[i] = Math.max(0, Math.min(255, base + noise));
      bg.data[i + 1] = Math.max(0, Math.min(255, base + noise));
      bg.data[i + 2] = Math.max(0, Math.min(255, base + noise));
    }
  }

  // 拼图块：从底图 gapX 处抠出 pieceW 宽的一条，全不透明
  const piece = { width: pieceW, height: pieceH, channels: 4, data: new Uint8Array(pieceW * pieceH * 4) };
  for (let y = 0; y < pieceH; y++) {
    for (let x = 0; x < pieceW; x++) {
      const si = (y * width + (gapX + x)) * 3;
      const di = (y * pieceW + x) * 4;
      piece.data[di] = bg.data[si];
      piece.data[di + 1] = bg.data[si + 1];
      piece.data[di + 2] = bg.data[si + 2];
      piece.data[di + 3] = 255;
    }
  }

  return { bg, piece };
}

test('能从合成图上找出已知缺口', () => {
  const gapX = 137;
  const { bg, piece } = makeSynthetic(310, 155, 47, 155, gapX);
  const { offset, score } = solveOffset(bg, piece);
  assert.equal(offset, gapX);
  assert.ok(score > 0.99, `相关系数只有 ${score}`);
});

test('全透明的拼图块会明确报错', () => {
  const bg = { width: 100, height: 50, channels: 3, data: new Uint8Array(100 * 50 * 3) };
  const piece = { width: 20, height: 20, channels: 4, data: new Uint8Array(20 * 20 * 4) };
  assert.throws(() => solveOffset(bg, piece), /没有不透明像素/);
});

test('拼图块比底图宽时报错', () => {
  const bg = { width: 10, height: 10, channels: 3, data: new Uint8Array(300) };
  const piece = { width: 20, height: 10, channels: 4, data: new Uint8Array(800).fill(255) };
  assert.throws(() => solveOffset(bg, piece), /比底图还宽/);
});

// ── 密钥构造（最关键的那条）──────────────────────────────────────

test('AES 密钥必须是 16 个 ASCII 字符，而不是 16 个随机字节', () => {
  // 复刻 captcha189 内部的 newEnvelope 关键步骤
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const keyText = Array.from({ length: 16 }, () => alphabet[crypto.randomInt(36)]).join('');
  const keyB64 = Buffer.from(keyText, 'utf8').toString('base64');
  const key = Buffer.from(keyB64, 'base64');

  assert.equal(key.length, 16, '密钥必须正好 16 字节');
  assert.equal(key.toString('utf8'), keyText, '解回来必须还是那 16 个字符');

  // 每个字节都必须是可打印 ASCII —— 这是网页端的实际行为
  for (const byte of key) {
    assert.ok(byte >= 0x30 && byte <= 0x7a, `字节 0x${byte.toString(16)} 不是 ASCII 字母数字`);
  }
});

test('随机字节作密钥会包含非 ASCII 字节（说明两者确实不同）', () => {
  let foundNonAscii = false;
  for (let i = 0; i < 50; i++) {
    const key = crypto.randomBytes(16);
    for (const byte of key) {
      if (byte < 0x30 || byte > 0x7a) {
        foundNonAscii = true;
        break;
      }
    }
    if (foundNonAscii) break;
  }
  assert.ok(foundNonAscii, '随机字节里应当出现非 ASCII 字节');
});

test('AES-CBC 用同一密钥加密再解密能还原', () => {
  const keyText = 'id2b5l85gdt18t6l';
  const key = Buffer.from(Buffer.from(keyText, 'utf8').toString('base64'), 'base64');
  const plain = Buffer.from('{"token":"abc","captchaType":1}', 'utf8');

  const cipher = crypto.createCipheriv('aes-128-cbc', key, key);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);

  const decipher = crypto.createDecipheriv('aes-128-cbc', key, key);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  assert.equal(decrypted.toString('utf8'), plain.toString('utf8'));
});

// ── 回包解码（第二个坑）──────────────────────────────────────────

test('回包按 hex 解才能还原出 JSON', () => {
  // 真实回包样本的形态：416 个 hex 字符
  const key = Buffer.from(Buffer.from('abcdefgh12345678', 'utf8').toString('base64'), 'base64');
  const payload = { captchaType: 1, token: 't', validate: 'v'.repeat(80) };
  const plain = Buffer.from(JSON.stringify(payload), 'utf8');

  const cipher = crypto.createCipheriv('aes-128-cbc', key, key);
  const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
  const hex = encrypted.toString('hex');

  // hex 解码 → 能正常解密出原文
  const asHex = Buffer.from(hex, 'hex');
  assert.equal(asHex.length % 16, 0, 'hex 解码后应是 16 的倍数');
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, key);
  const out = Buffer.concat([decipher.update(asHex), decipher.final()]);
  assert.deepEqual(JSON.parse(out.toString('utf8')), payload);

  // base64 误解 → 解出的字节与 hex 解码不同，且无法还原原文
  const asB64 = Buffer.from(hex, 'base64');
  assert.notDeepEqual(asB64, asHex, 'base64 误解应得到不同字节');

  let restored = false;
  if (asB64.length % 16 === 0) {
    try {
      const d2 = crypto.createDecipheriv('aes-128-cbc', key, key);
      const o2 = Buffer.concat([d2.update(asB64), d2.final()]);
      restored = o2.toString('utf8') === JSON.stringify(payload);
    } catch {
      restored = false;
    }
  }
  assert.equal(restored, false, 'base64 误解不应能还原原文');
});

test('hex 判定能区分 hex 与 base64', () => {
  const isHex = (text) => /^[0-9a-fA-F]+$/.test(text) && text.length % 2 === 0;

  assert.ok(isHex('da51726e35f2fdba'), '纯 hex 应识别为 hex');
  assert.ok(!isHex('SGVsbG8gV29ybGQ='), 'base64（含 = 与大写非 hex 字母）不算 hex');
  assert.ok(!isHex('zzz'), 'z 不是 hex 字符');
});

// ── JPEG 解码器 ─────────────────────────────────────────────────

test('JPEG 魔数识别', () => {
  assert.ok(isJpeg(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0])));
  assert.ok(!isJpeg(Buffer.from([0x89, 0x50, 0x4e, 0x47])));
});

test('非 JPEG 数据会被拒绝而不是静默返回错图', () => {
  assert.throws(() => decodeJpeg(Buffer.from('not a jpeg at all', 'ascii')), /不是合法的 JPEG/);
});

test('progressive JPEG 明确报不支持', () => {
  // 构造一个最小骨架：SOI + SOF2
  const buf = Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    Buffer.from([0xff, 0xc2, 0x00, 0x0b, 0x08, 0x00, 0x10, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00]),
  ]);
  assert.throws(() => decodeJpeg(buf), /progressive/);
});

// ── 会话序列化（跨进程）──────────────────────────────────────────

test('会话能序列化并原样恢复（发码与提交跨进程）', async () => {
  const { SmsLoginSession } = await import('../src/teleagent/smslogin.js');
  const session = new SmsLoginSession({});
  session.phone = '13800000000';
  session.appId = '9393352539';
  session.lt = 'ABC123';
  session.reqId = 'req-xyz';
  session.pageKey = 'normal';
  session.pre = '{NRP}';
  session.publicKey = 'MIGf...';
  session.encryptedPhone = '{NRP}abcd';
  session.captchaType = '1';
  session.captchaToken = 'tok';
  session.captchaValidate = 'val';

  const restored = SmsLoginSession.fromJSON(JSON.parse(JSON.stringify(session.toJSON())));

  assert.equal(restored.phone, session.phone);
  assert.equal(restored.lt, session.lt);
  assert.equal(restored.reqId, session.reqId);
  assert.equal(restored.pageKey, session.pageKey);
  assert.equal(restored.pre, session.pre);
  assert.equal(restored.publicKey, session.publicKey);
  assert.equal(restored.captchaToken, session.captchaToken);
  assert.equal(restored.captchaValidate, session.captchaValidate);
});

test('会话恢复时保留 cookie 并丢掉已过期项', async () => {
  const { SmsLoginSession } = await import('../src/teleagent/smslogin.js');
  const session = new SmsLoginSession({});
  session.jar.store.set('open.e.189.cn|/|fresh', {
    value: 'v1', domain: 'open.e.189.cn', path: '/',
  });
  session.jar.store.set('open.e.189.cn|/|stale', {
    value: 'v2', domain: 'open.e.189.cn', path: '/', expires: Date.now() - 1000,
  });

  const restored = SmsLoginSession.fromJSON(session.toJSON());
  assert.equal(restored.jar.store.size, 1, '过期 cookie 应被丢弃');
  assert.equal(restored.jar.store.get('open.e.189.cn|/|fresh')?.value, 'v1');
});

test('captchaRefreshed 会随会话一起持久化', async () => {
  const { SmsLoginSession } = await import('../src/teleagent/smslogin.js');
  const session = new SmsLoginSession({});
  session.captchaRefreshed = true;
  const restored = SmsLoginSession.fromJSON(session.toJSON());
  assert.equal(restored.captchaRefreshed, true);
});

// ── PNG 拼图块 ─────────────────────────────────────────────────

test('PNG 解码器保持与 PIL 一致的通道顺序（RGBA）', () => {
  // 用 1x1 红色 PNG 验证
  const oneByOneRed = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const img = decodePng(oneByOneRed);
  assert.equal(img.width, 1);
  assert.equal(img.height, 1);
  assert.equal(img.channels, 4);
  // 红色分量应当明显高于绿蓝
  assert.ok(img.data[0] > 200, `R=${img.data[0]}`);
  assert.ok(img.data[1] < 100, `G=${img.data[1]}`);
});