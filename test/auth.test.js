/**
 * 面板密码鉴权的单元测试。
 *
 * 覆盖几条不能靠「看起来能跑」验证的行为：
 *  1. 默认密码是 admin，且初始标记 mustChange
 *  2. 密码只以 scrypt 哈希落盘，文件里搜不到明文
 *  3. 改密后旧会话立即失效（安全底线）
 *  4. 连续失败会退避（挡在线爆破）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAuth, DEFAULT_PASSWORD } from '../src/server/auth.js';

/** 建一个隔离的数据目录。 */
function freshDir() {
  return mkdtempSync(join(tmpdir(), 'ta-auth-'));
}

test('默认密码是 admin，且初始要求改密', () => {
  const dir = freshDir();
  const auth = createAuth({ dir });
  assert.equal(DEFAULT_PASSWORD, 'admin');
  assert.equal(auth.mustChange, true);

  const result = auth.login('admin');
  assert.equal(result.ok, true);
  assert.equal(result.mustChange, true);
  assert.ok(result.token.length >= 32, '会话 token 应该够长');
});

test('密码不落明文：文件里搜不到 admin', () => {
  const dir = freshDir();
  createAuth({ dir });

  const file = join(dir, 'panel-auth.json');
  const raw = readFileSync(file, 'utf8');
  assert.ok(!raw.includes('"admin"'), '文件里不应出现明文密码');
  assert.ok(raw.includes('scrypt') === false, '不存算法名，只存 salt/hash');
  assert.ok(JSON.parse(raw).hash.length > 0);
});

test('改密后旧会话立即失效', () => {
  const dir = freshDir();
  const auth = createAuth({ dir });

  const first = auth.login('admin');
  assert.equal(first.ok, true);
  assert.equal(auth.check(first.token), true);

  const changed = auth.changePassword('admin', 'newpass123');
  assert.equal(changed.ok, true);

  // 改完密码：旧会话必须作废。
  assert.equal(auth.check(first.token), false, '旧会话应已失效');
  assert.equal(auth.sessionCount, 0);
  assert.equal(auth.mustChange, false);

  // 旧密码不能再登录，新密码可以。
  assert.equal(auth.login('admin').ok, false);
  assert.equal(auth.login('newpass123').ok, true);
});

test('改密校验：原密码错、新密码太短、新旧相同都拒绝', () => {
  const dir = freshDir();
  const auth = createAuth({ dir });

  assert.equal(auth.changePassword('wrong', 'abcdefgh').ok, false);
  assert.equal(auth.changePassword('admin', 'abc').ok, false);
  assert.equal(auth.changePassword('admin', 'admin').ok, false);
  // 都没生效，原密码仍可用。
  assert.equal(auth.login('admin').ok, true);
});

test('连续失败会退避', () => {
  const dir = freshDir();
  const auth = createAuth({ dir });

  // 前两次只是普通失败。
  assert.equal(auth.login('bad1', '1.2.3.4').ok, false);
  assert.equal(auth.login('bad2', '1.2.3.4').ok, false);

  // 第三次开始锁，返回 retryAfter。
  const third = auth.login('bad3', '1.2.3.4');
  assert.equal(third.ok, false);
  assert.ok(third.retryAfter >= 1, '第三次应开始退避');

  // 退避期内即使密码正确也拒绝 —— 否则爆破者可以靠正确密码绕过限速。
  const during = auth.login('admin', '1.2.3.4');
  assert.equal(during.ok, false);

  // 换个来源不受影响（不同 IP 各自计数）。
  assert.equal(auth.login('admin', '5.6.7.8').ok, true);
});

test('登出后会话失效', () => {
  const dir = freshDir();
  const auth = createAuth({ dir });
  const result = auth.login('admin');
  assert.equal(auth.check(result.token), true);
  auth.logout(result.token);
  assert.equal(auth.check(result.token), false);
});

test('会话滑动续期：用过之后仍然有效', () => {
  const dir = freshDir();
  const auth = createAuth({ dir });
  const result = auth.login('admin');
  for (let i = 0; i < 3; i += 1) {
    assert.equal(auth.check(result.token), true, `第 ${i + 1} 次校验应有效`);
  }
});

test('密码文件损坏时回落到默认密码而不是崩溃', () => {
  const dir = freshDir();
  createAuth({ dir });
  // 把文件写坏。
  writeFileSync(join(dir, 'panel-auth.json'), '{ broken', 'utf8');

  const auth = createAuth({ dir });
  assert.equal(auth.login('admin').ok, true, '应能回落到默认密码');
  assert.equal(auth.mustChange, true, '回落时应要求改密');
});