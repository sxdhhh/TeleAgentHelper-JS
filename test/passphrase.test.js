/**
 * 凭据口令自动托管的测试。
 *
 * 起因：原来保存账号密码必须让用户手填"加密口令"，再在启动时用
 * `--passphrase` 传同一个值。这对用户是纯负担 —— 填错一次就静默失效，
 * 而且完全不理解这个字段是干什么的。
 *
 * 现在服务端自己生成口令并落盘，用户只需勾"保存密码"。
 * 这里守住几条关键行为：生成、复用、优先级、权限。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { resolvePassphrase, passphrasePath } from '../src/storage/passphrase.js';
import { saveCredential, loadCredential } from '../src/storage/index.js';

const freshDir = () => mkdtempSync(join(tmpdir(), 'ta-pass-'));

test('首次调用自动生成口令并落盘', () => {
  const dir = freshDir();
  const { passphrase, source } = resolvePassphrase({ dir });

  assert.equal(source, 'generated');
  assert.ok(passphrase.length >= 40, `口令应足够长，实际 ${passphrase.length}`);

  const path = passphrasePath(dir);
  assert.ok(existsSync(path), '口令文件应存在');
  assert.equal(readFileSync(path, 'utf8').trim(), passphrase, '落盘内容应与返回一致');
});

test('口令是 URL 安全字符，能直接塞进命令行', () => {
  const dir = freshDir();
  const { passphrase } = resolvePassphrase({ dir });
  // 避免引号、反斜杠、$ 之类在 shell / cmd 里要转义的字符。
  assert.match(passphrase, /^[A-Za-z0-9_-]+$/, `口令含非 URL 安全字符: ${passphrase}`);
});

test('第二次调用复用同一个口令（重启不掉登录）', () => {
  const dir = freshDir();
  const first = resolvePassphrase({ dir });
  const second = resolvePassphrase({ dir });

  assert.equal(second.source, 'stored');
  assert.equal(second.passphrase, first.passphrase, '重启后必须拿到同一个口令');
});

test('显式传入的口令优先，且不写文件', () => {
  const dir = freshDir();
  const { passphrase, source } = resolvePassphrase({ dir, passphrase: 'my-own-pass' });

  assert.equal(source, 'explicit');
  assert.equal(passphrase, 'my-own-pass');
  assert.equal(existsSync(passphrasePath(dir)), false, '显式指定时不该写文件');
});

test('环境变量次优先于文件', () => {
  const dir = freshDir();
  const old = process.env.TELEAGENT_PASSPHRASE;
  process.env.TELEAGENT_PASSPHRASE = 'from-env';
  try {
    const { passphrase, source } = resolvePassphrase({ dir });
    assert.equal(source, 'env');
    assert.equal(passphrase, 'from-env');
  } finally {
    if (old === undefined) delete process.env.TELEAGENT_PASSPHRASE;
    else process.env.TELEAGENT_PASSPHRASE = old;
  }
});

test('空口令文件会重新生成，而不是返回空串', () => {
  const dir = freshDir();
  writeFileSync(passphrasePath(dir), '\n', 'utf8');

  const { passphrase, source } = resolvePassphrase({ dir });
  assert.equal(source, 'generated');
  assert.ok(passphrase.length >= 40, '空文件应触发重新生成');
});

test('口令文件权限是 0600（POSIX）', () => {
  if (process.platform === 'win32') return; // NTFS 没有 POSIX 权限位
  const dir = freshDir();
  resolvePassphrase({ dir });
  const mode = statSync(passphrasePath(dir)).mode & 0o777;
  assert.equal(mode, 0o600, `口令文件权限应为 600，实际 ${mode.toString(8)}`);
});

test('用托管口令加密的凭据能原样解回来', () => {
  // 这是端到端的关键：保存密码 → 重启（重新 resolve）→ 自动重登要能解开。
  //
  // saveCredential 用的是全局数据目录，所以用 TELEAGENT_DATA_DIR 做隔离，
  // 避免污染真实的 ~/.local/share/CtyunHelper。
  const dir = freshDir();
  const old = process.env.TELEAGENT_DATA_DIR;
  process.env.TELEAGENT_DATA_DIR = dir;
  try {
    const first = resolvePassphrase({ dir }).passphrase;

    const credential = { username: 'demo-user', password: 'demo-password-123' };
    saveCredential(credential, first);

    const second = resolvePassphrase({ dir }).passphrase;
    assert.equal(second, first, '重启后口令必须相同');

    const loaded = loadCredential(second);
    assert.deepEqual(loaded, credential);
  } finally {
    if (old === undefined) delete process.env.TELEAGENT_DATA_DIR;
    else process.env.TELEAGENT_DATA_DIR = old;
  }
});

test('错误的托管口令解不开凭据（GCM 校验生效）', () => {
  const dir = freshDir();
  const old = process.env.TELEAGENT_DATA_DIR;
  process.env.TELEAGENT_DATA_DIR = dir;
  try {
    const real = resolvePassphrase({ dir }).passphrase;
    saveCredential({ username: 'u', password: 'p' }, real);

    assert.throws(
      () => loadCredential('some-other-passphrase-xxxxxxxxxxxxxxxx'),
      /口令不正确|篡改/,
    );
  } finally {
    if (old === undefined) delete process.env.TELEAGENT_DATA_DIR;
    else process.env.TELEAGENT_DATA_DIR = old;
  }
});