/**
 * 会话与凭据的本地存储。
 *
 * ## 与 Go 版的差异（这是移植时唯一必须改的架构决策）
 *
 * Go 版用 **Windows DPAPI** 加密凭据 —— 那是 Windows 独有的系统加密，
 * Node 里没有等价物。这里改成两层：
 *
 *  - **会话**：明文 JSON，但目录 0700、文件 0600，只能本用户读。
 *    会话本来就是一个 bearer token，泄露等于账号被接管；靠文件权限兜住
 *    同一台机器上的其他用户，跨机器本来就不该复制这个文件。
 *  - **账号密码**：默认**不落盘**。确实需要记住时用口令派生的 AES-256-GCM
 *    加密（scrypt 派生密钥），密钥不写在磁盘上 —— 需要用户每次提供口令。
 *
 * 这样在 Linux/macOS/Windows 上行为一致，也不假装自己做到了 DPAPI 的
 * 「绑定当前登录用户」这一层。
 */

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, join } from 'node:path';

const SESSION_FILE = 'teleagent-session.json';
const CREDENTIAL_FILE = 'teleagent-credential.enc';

/**
 * 数据目录。
 *
 * 沿用 Go 版的命名（`CtyunHelper`），这样从旧版升级过来的用户
 * 能直接读到自己的会话，不用重新登录。
 *
 * 可用环境变量 `TELEAGENT_DATA_DIR` 覆盖（容器/测试用）。
 */
export function dataDir() {
  const override = process.env.TELEAGENT_DATA_DIR;
  if (override) return override;

  switch (platform()) {
    case 'win32': {
      const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
      return join(base, 'CtyunHelper');
    }
    case 'darwin':
      return join(homedir(), 'Library', 'Application Support', 'CtyunHelper');
    default: {
      const base = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
      return join(base, 'CtyunHelper');
    }
  }
}

/** 日志目录。 */
export function logDir() {
  return join(dataDir(), 'logs');
}

/** 确保目录存在且权限收紧。 */
export function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  // mkdir 的 mode 会被 umask 削，显式再设一次。
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows 上 chmod 基本无效，忽略。
  }
  return dir;
}

/** 写文件并收紧权限。 */
function writePrivate(path, content) {
  ensureDir(dirname(path));
  writeFileSync(path, content, { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch {
    // 同上。
  }
}

/** 会话文件路径。 */
export function sessionPath() {
  return join(dataDir(), SESSION_FILE);
}

/** 凭据文件路径。 */
export function credentialPath() {
  return join(dataDir(), CREDENTIAL_FILE);
}

/**
 * 保存会话。
 *
 * @param {import('./teleagent/session.js').SessionData} session
 */
export function saveSession(session) {
  const payload = JSON.stringify(session, null, 2);
  writePrivate(sessionPath(), payload);
  return sessionPath();
}

/**
 * 读取会话。
 *
 * @returns {import('./teleagent/session.js').SessionData|null} 没有则返回 null
 */
export function loadSession() {
  const path = sessionPath();
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    // 文件坏了不该让整个程序起不来 —— 当作「没有会话」处理。
    return null;
  }
}

/** 删除会话。 */
export function deleteSession() {
  const path = sessionPath();
  if (existsSync(path)) rmSync(path, { force: true });
}

/**
 * 用 passphrase 加密保存账号密码。
 *
 * 格式：`v1|<salt_b64>|<iv_b64>|<tag_b64>|<ciphertext_b64>`
 *
 * 密钥用 scrypt(passphrase, salt, 32) 派生 —— 迭代参数取 16384，
 * 在用户机器上约 50~100ms，既能挡住暴力破解又不至于让人等。
 *
 * @param {{username: string, password: string}} credential
 * @param {string} passphrase
 */
export function saveCredential(credential, passphrase) {
  if (!passphrase) throw new Error('保存账号密码需要提供口令');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(credential), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = [
    'v1',
    salt.toString('base64'),
    iv.toString('base64'),
    tag.toString('base64'),
    ciphertext.toString('base64'),
  ].join('|');
  writePrivate(credentialPath(), payload);
  return credentialPath();
}

/**
 * 用 passphrase 解出账号密码。
 *
 * @param {string} passphrase
 * @returns {{username: string, password: string}|null}
 */
export function loadCredential(passphrase) {
  const path = credentialPath();
  if (!existsSync(path)) return null;
  if (!passphrase) throw new Error('读取已保存的账号密码需要提供口令');

  const parts = readFileSync(path, 'utf8').trim().split('|');
  if (parts.length !== 5 || parts[0] !== 'v1') {
    throw new Error('凭据文件格式不支持（可能来自旧版本或已损坏）');
  }
  const [, saltB64, ivB64, tagB64, ciphertextB64] = parts;
  const key = scryptSync(passphrase, Buffer.from(saltB64, 'base64'), 32);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  let plaintext;
  try {
    plaintext = Buffer.concat([
      decipher.update(Buffer.from(ciphertextB64, 'base64')),
      decipher.final(),
    ]);
  } catch {
    // GCM tag 校验失败 = 口令错或文件被改过。两者都不该继续。
    throw new Error('口令不正确，或凭据文件已被篡改');
  }
  return JSON.parse(plaintext.toString('utf8'));
}

/** 删除已保存的凭据。 */
export function deleteCredential() {
  const path = credentialPath();
  if (existsSync(path)) rmSync(path, { force: true });
}

/** 常量时间比较，供需要校验口令的场景使用。 */
export function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}