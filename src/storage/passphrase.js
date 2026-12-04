/**
 * 加密口令的自动托管。
 *
 * ## 为什么需要这个
 *
 * 保存账号密码时必须有一个口令去加密它（`saveCredential` 用
 * scrypt(passphrase) 派生 AES 密钥）。原来的设计要求用户在面板里
 * 手填这个口令，启动服务时再用 `--passphrase` 传同一个值。
 *
 * 问题是：用户根本不关心"口令"是什么，他只想要"保存密码后能自动重登"。
 * 让他为了一个内部实现细节去记两处一致的值，是纯粹的设计负担 ——
 * 填错一次就静默失效，还很难看出错在哪。
 *
 * ## 现在的做法
 *
 * 服务端自己生成一个高熵口令，存进数据目录（0600），启动时自动加载。
 * 用户从此只需要：勾"保存密码"→ 填密码 → 完事。重启服务也能自动重登。
 *
 * ## 安全性说明（不夸大）
 *
 * - 口令文件与凭据文件放在同一个数据目录，权限都是 0600。
 *   **这不会防御"能读你磁盘的人"** —— 能读口令文件的人也能读凭据文件。
 * - 它防的是：凭据文件被单独拷走/备份泄漏/误传到别处时，没有口令解不开。
 *   这是真实的防护场景（备份、同步盘、误发文件）。
 * - 如果用户自己指定了 `--passphrase` 或 `TELEAGENT_PASSPHRASE`，
 *   仍然优先用用户的，行为不变（向后兼容）。
 */

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** 口令文件（与凭据文件同目录）。 */
const PASSPHRASE_FILE = 'teleagent-passphrase.key';

/**
 * 生成一个高熵口令。
 *
 * 32 字节 base64url ≈ 43 字符，约 256 bit 熵。
 * 用 base64url 是为了避开引号、反斜杠等在 shell/命令行里要转义的字符
 * —— 用户可能仍然想手动传 `--passphrase`，别让字符把命令搞坏。
 */
function generatePassphrase() {
  return randomBytes(32).toString('base64url');
}

/**
 * 解析要用的口令。
 *
 * 优先级：显式参数 > 环境变量 > 数据目录里已存的 > 新生成并保存。
 *
 * @param {object} options
 * @param {string} options.dir 数据目录
 * @param {string} [options.passphrase] 用户显式传的（`--passphrase`）
 * @param {(level: string, msg: string, extra?: object) => void} [options.log]
 * @returns {{ passphrase: string, source: 'explicit' | 'env' | 'stored' | 'generated' }}
 */
export function resolvePassphrase({ dir, passphrase = '', log = () => {} }) {
  // 1) 显式传入最高优先 —— 用户明确指定就别自作主张。
  if (passphrase) {
    return { passphrase, source: 'explicit' };
  }

  // 2) 环境变量（便于容器/脚本部署）。
  const fromEnv = String(process.env.TELEAGENT_PASSPHRASE || '').trim();
  if (fromEnv) {
    return { passphrase: fromEnv, source: 'env' };
  }

  // 3) 数据目录里已存的。
  const path = join(dir, PASSPHRASE_FILE);
  if (existsSync(path)) {
    try {
      const stored = readFileSync(path, 'utf8').trim();
      // 空文件视为损坏，走重新生成（下面会覆盖写）。
      if (stored) return { passphrase: stored, source: 'stored' };
      log('warn', '口令文件是空的，重新生成', { path });
    } catch (err) {
      log('warn', '口令文件读取失败，重新生成', { path, error: err.message });
    }
  }

  // 4) 都没有：生成一个并存下来。
  const generated = generatePassphrase();
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${generated}\n`, { mode: 0o600 });
    try {
      chmodSync(path, 0o600);
    } catch {
      // Windows 上 chmod 无效，忽略。
    }
    log('info', '已自动生成凭据口令（用户无需填写）', { path });
  } catch (err) {
    // 写不进去也别让服务起不来：用内存里的口令，本次运行仍然可用，
    // 只是重启后旧凭据解不开。必须明确告知，否则用户会以为是 bug。
    log('error', '口令文件写入失败，本次运行仍可保存密码但重启后需重填', {
      path,
      error: err.message,
    });
  }
  return { passphrase: generated, source: 'generated' };
}

/** 口令文件路径（诊断用）。 */
export function passphrasePath(dir) {
  return join(dir, PASSPHRASE_FILE);
}
