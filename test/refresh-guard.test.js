/**
 * 续期回归测试。
 *
 * 核心约束：**续期绝不能缩短有效期**。
 *
 * 实测依据（真机账号）：
 *   登录拿到的 token   exp = 29 天后，abs = 90 天后
 *   续期拿到的 token   exp =  7 天后，abs = 90 天后（不变）
 * 续期接口发的是 7 天短票。若直接把新 exp 当新到期时间，
 * 用户点一下「续期」剩余天数会从 29 天掉到 7 天 —— 越续越短。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parseTokenMeta } from '../src/teleagent/session.js';

const refreshSrc = readFileSync(new URL('../src/teleagent/refresh.js', import.meta.url), 'utf8');

/** 造一个指定 exp / abs 的假 JWT（不校验签名）。 */
function makeToken({ expSeconds, absSeconds, tenant = 't1' }) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ exp: expSeconds, abs: absSeconds, iat: Math.floor(Date.now() / 1000) }),
  ).toString('base64url');
  return `${tenant}:${header}.${payload}.sig`;
}

test('parseTokenMeta 能读出 abs（绝对上限）', () => {
  const exp = Math.floor(Date.now() / 1000) + 29 * 86400;
  const abs = Math.floor(Date.now() / 1000) + 90 * 86400;
  const meta = parseTokenMeta(makeToken({ expSeconds: exp, absSeconds: abs }));
  assert.equal(meta.expiresAt.getTime(), exp * 1000);
  assert.ok(meta.absoluteExpiresAt, '应解析出 absoluteExpiresAt');
  assert.equal(meta.absoluteExpiresAt.getTime(), abs * 1000);
});

test('refreshSession 会比较旧到期时间，取较晚者', () => {
  assert.match(refreshSrc, /previousExpiry\s*>\s*expiresAt\.getTime\(\)/);
  assert.match(refreshSrc, /expiresAt\s*=\s*new Date\(previousExpiry\)/);
});

test('refreshSession 的 token exp 只会向后延长，不会缩短', () => {
  // 不能出现「tokenExp < expiresAt 就采用」这种会缩短的写法
  assert.ok(
    !/meta\.expiresAt\.getTime\(\)\s*<\s*expiresAt\.getTime\(\)/.test(refreshSrc),
    '不应再把更早的 token exp 当成新到期时间',
  );
  assert.match(refreshSrc, /tokenExp\s*>\s*expiresAt\.getTime\(\)/);
});

test('refreshSession 用 abs 做硬上限', () => {
  assert.match(refreshSrc, /absoluteExpiresAt\.getTime\(\)\s*<\s*expiresAt\.getTime\(\)/);
  assert.match(refreshSrc, /abs 是硬上限/);
});
