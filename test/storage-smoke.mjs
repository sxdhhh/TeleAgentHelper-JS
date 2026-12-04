/**
 * 存储层手动冒烟测试：加密往返、权限、口令错误。
 *
 * 权限检查只在 POSIX 系统上生效：Windows 的 NTFS 不支持 POSIX 权限位，
 * chmod 会被忽略，读回来是 666 而不是 600。这不是 bug，是平台差异。
 *
 * 这个不进 node --test 套件，因为要写真实文件、还要改环境变量；
 * 用 `node test/storage-smoke.mjs` 单独跑。
 */

import { statSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'teleagent-smoke-'));
process.env.TELEAGENT_DATA_DIR = dir;

const storage = await import('../src/storage/index.js');

let failed = 0;
function check(label, ok, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${detail})` : ''}`);
  if (!ok) failed += 1;
}

// 1) 凭据加密往返
const credential = { username: 'user@example.com', password: 'p@ss*w0rd-中文' };
storage.saveCredential(credential, 'passphrase-1');
const restored = storage.loadCredential('passphrase-1');
check('凭据加密往返一致', JSON.stringify(restored) === JSON.stringify(credential), JSON.stringify(restored));

// 2) 文件权限
if (process.platform === 'win32') {
  console.log('SKIP  凭据文件权限 0600（Windows 无 POSIX 权限位）');
} else {
  const credMode = statSync(storage.credentialPath()).mode & 0o777;
  check('凭据文件权限 0600', credMode === 0o600, credMode.toString(8));
}

// 3) 错误口令必须失败（GCM tag 校验）
let wrongThrew = false;
try {
  storage.loadCredential('wrong-passphrase');
} catch {
  wrongThrew = true;
}
check('错误口令被拒绝', wrongThrew);

// 4) 文件内容不含明文
const raw = (await import('node:fs')).readFileSync(storage.credentialPath(), 'utf8');
check('磁盘上没有明文密码', !raw.includes('p@ss'), raw.slice(0, 40));

// 5) 会话往返
const session = { token: 'tenant:jwt.goes.here', cookies: [{ name: 'a', value: 'b' }] };
storage.saveSession(session);
const loaded = storage.loadSession();
check('会话往返一致', JSON.stringify(loaded) === JSON.stringify(session));

if (process.platform === 'win32') {
  console.log('SKIP  会话文件权限 0600（Windows 无 POSIX 权限位）');
} else {
  const sessionMode = statSync(storage.sessionPath()).mode & 0o777;
  check('会话文件权限 0600', sessionMode === 0o600, sessionMode.toString(8));
}

// 6) 删除
storage.deleteSession();
storage.deleteCredential();
check('删除后会话为空', storage.loadSession() === null);
check('删除后凭据为空', storage.loadCredential('passphrase-1') === null);

// 7) 没有文件时读取应返回 null 而不是抛错
check('无凭据时返回 null', storage.loadCredential('any') === null);

rmSync(dir, { recursive: true, force: true });

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`);
process.exitCode = failed === 0 ? 0 : 1;