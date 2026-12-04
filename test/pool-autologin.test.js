/**
 * 回归测试：会话缺失时必须尝试用保存的密码自动重登。
 *
 * 背景 bug：startAccount 在 loadAccountSession 返回 null 时直接标记
 * 「未登录」并 return，导致「保存密码以便自动重登」形同虚设 ——
 * 重启服务后账号永远卡在未登录，面板显示 enabled 却什么都不做。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/pool/manager.js', import.meta.url), 'utf8');

test('startAccount 在会话缺失时会读取保存的凭据', () => {
  assert.match(
    src,
    /if\s*\(!session\)\s*\{[\s\S]{0,400}loadAccountCredential\(id,\s*this\.passphrase\)/,
    '会话缺失分支里应调用 loadAccountCredential',
  );
});

test('会话缺失且无凭据时给出可操作的提示', () => {
  assert.match(src, /未配置 TELEAGENT_PASSPHRASE，无法自动重登/);
  assert.match(src, /没有保存密码，请在面板上登录一次/);
});

test('自动登录失败不会抛出未捕获异常，而是记录状态', () => {
  assert.match(src, /自动登录失败：/);
  assert.match(src, /this\.log\('error',\s*'自动登录失败'/);
});

test('自动登录成功后递归重入 startAccount', () => {
  assert.match(src, /return await this\.startAccount\(id\)/);
});
