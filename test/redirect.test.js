/**
 * 回归测试：登录回调必须手动逐跳跟随。
 *
 * 背景 bug：用 fetch 的 redirect: 'follow' 跨域跟随时会丢 Cookie，
 * 导致 /cowork/auth 拿不到 operToken，最后只写入 operToken、拿不到
 * operationToken / user_token，业务接口全部 401「UserInfo JWT 解析失败」。
 * 实测手动逐跳后 jar 里才有 operationToken 与 user_token。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/teleagent/login.js', import.meta.url), 'utf8');

test('登录回调使用手动逐跳（redirect: manual）', () => {
  assert.match(src, /redirect:\s*'manual'/, 'followLoginRedirect 应使用 redirect: manual');
});

test('调用 followLoginRedirect 时显式要求 manual', () => {
  assert.match(src, /followLoginRedirect\(session,\s*redirectUriFromLogin,\s*\{\s*manual:\s*true\s*\}\)/);
});

test('认证 token 优先级里 operationToken 在 operToken 之前', () => {
  const order = src.match(/const known = \[([^\]]+)\]/);
  assert.ok(order, '应能找到 known 列表');
  const list = order[1];
  const opIdx = list.indexOf('operationToken');
  const operIdx = list.indexOf("'operToken'");
  assert.ok(opIdx >= 0, 'operationToken 应在候选列表里');
  assert.ok(operIdx >= 0, 'operToken 应在候选列表里');
  assert.ok(opIdx < operIdx, 'operationToken 必须排在 operToken 前面，否则会拿到不能用的授权 token');
});
