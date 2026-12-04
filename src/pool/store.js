/**
 * 号池持久化。
 *
 * 与单账号版（src/storage）的区别：这里是**多账号**，每个账号有独立 id、
 * 独立会话文件、独立凭据文件，另有一份总表 `accounts.json` 记录元信息。
 *
 * ## 目录布局
 *
 * ```
 * <dataDir>/
 *   accounts.json              账号总表（不含密码）
 *   accounts/<id>/session.json 该账号的登录态（0600）
 *   accounts/<id>/cred.enc     该账号的加密密码（0600，可选）
 *   logs/teleagent.log         运行日志
 * ```
 *
 * 密码默认不落盘。要支持「无人值守自动重登」才需要存，
 * 存的话用口令派生 AES-256-GCM（与单账号版同一套实现）。
 */

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  scryptSync,
} from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { dataDir } from '../storage/index.js';

const ACCOUNTS_FILE = 'accounts.json';
const ACCOUNTS_DIR = 'accounts';

/** 总表路径。 */
export function accountsPath() {
  return join(dataDir(), ACCOUNTS_FILE);
}

/** 某账号的目录。 */
export function accountDir(id) {
  return join(dataDir(), ACCOUNTS_DIR, id);
}

/** 某账号的会话文件。 */
export function accountSessionPath(id) {
  return join(accountDir(id), 'session.json');
}

/** 某账号的凭据文件。 */
export function accountCredentialPath(id) {
  return join(accountDir(id), 'cred.enc');
}

/** 建目录并收紧权限。 */
function ensurePrivateDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows 上 chmod 基本无效，忽略。
  }
  return dir;
}

/**
 * 原子写：先写临时文件再 rename。
 *
 * 号池会被「服务进程」和「用户的编辑操作」同时碰，
 * 直接覆盖写有可能让另一侧读到半个文件（JSON 解析失败 → 整个号池丢失）。
 */
function writeAtomic(path, content, mode = 0o600) {
  ensurePrivateDir(dirname(path));
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, { mode });
  try {
    chmodSync(tmp, mode);
  } catch {
    // 同上。
  }
  renameSync(tmp, path);
}

/**
 * @typedef {object} AccountRecord
 * @property {string} id 稳定标识（uuid）
 * @property {string} username 登录账号
 * @property {string} [label] 显示名，默认取 username
 * @property {boolean} enabled 是否参与保活
 * @property {boolean} hasCredential 是否保存了密码（用于自动重登）
 * @property {string} createdAt
 * @property {string} [lastLoginAt]
 * @property {string} [lastError]
 */

/** 空号池结构。 */
function emptyPool() {
  return { version: 1, accounts: [] };
}

/**
 * 读取号池总表。
 *
 * 文件不存在 / 损坏都返回空池而不是抛错 —— 号池坏了不该让服务起不来。
 *
 * @returns {{version: number, accounts: AccountRecord[]}}
 */
export function loadPool() {
  const path = accountsPath();
  if (!existsSync(path)) return emptyPool();
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || !Array.isArray(parsed.accounts)) return emptyPool();
    return { version: parsed.version || 1, accounts: parsed.accounts };
  } catch {
    return emptyPool();
  }
}

/** 写回号池总表。 */
export function savePool(pool) {
  writeAtomic(accountsPath(), JSON.stringify(pool, null, 2));
  return pool;
}

/** 生成新账号 id。 */
export function newAccountId() {
  return randomUUID();
}

/**
 * 新增账号。
 *
 * @param {{username: string, label?: string}} input
 * @returns {AccountRecord}
 */
export function addAccount(input) {
  const username = String(input.username ?? '').trim();
  if (!username) throw new Error('账号不能为空');

  const pool = loadPool();
  // 同账号重复添加：直接返回已有记录，不报错（幂等，便于脚本反复调用）。
  const existing = pool.accounts.find((a) => a.username === username);
  if (existing) return existing;

  const record = {
    id: newAccountId(),
    username,
    label: String(input.label ?? '').trim() || username,
    enabled: true,
    hasCredential: false,
    createdAt: new Date().toISOString(),
  };
  pool.accounts.push(record);
  savePool(pool);
  ensurePrivateDir(accountDir(record.id));
  return record;
}

/**
 * 按 id 找账号。
 *
 * @returns {AccountRecord|null}
 */
export function findAccount(id) {
  return loadPool().accounts.find((a) => a.id === id) ?? null;
}

/**
 * 更新账号的某些字段。
 *
 * @param {string} id
 * @param {Partial<AccountRecord>} patch
 * @returns {AccountRecord|null}
 */
export function updateAccount(id, patch) {
  const pool = loadPool();
  const index = pool.accounts.findIndex((a) => a.id === id);
  if (index < 0) return null;
  pool.accounts[index] = { ...pool.accounts[index], ...patch, id };
  savePool(pool);
  return pool.accounts[index];
}

/**
 * 删除账号及其全部本地数据。
 *
 * @param {string} id
 * @returns {boolean} 是否存在并删除成功
 */
export function removeAccount(id) {
  const pool = loadPool();
  const index = pool.accounts.findIndex((a) => a.id === id);
  if (index < 0) return false;
  pool.accounts.splice(index, 1);
  savePool(pool);
  try {
    rmSync(accountDir(id), { recursive: true, force: true });
  } catch {
    // 目录删不掉不影响总表已更新，下次启动也不会再加载它。
  }
  return true;
}

// ── 会话 ────────────────────────────────────────────────────────

/** 读某账号的会话；没有或损坏返回 null。 */
export function loadAccountSession(id) {
  const path = accountSessionPath(id);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** 写某账号的会话。 */
export function saveAccountSession(id, session) {
  writeAtomic(accountSessionPath(id), JSON.stringify(session, null, 2));
  return session;
}

/** 删某账号的会话。 */
export function deleteAccountSession(id) {
  const path = accountSessionPath(id);
  if (existsSync(path)) rmSync(path, { force: true });
}

// ── 凭据（可选）──────────────────────────────────────────────────

/**
 * 保存某账号的密码（口令派生加密）。
 *
 * @param {string} id
 * @param {{username: string, password: string}} credential
 * @param {string} passphrase
 */
export function saveAccountCredential(id, credential, passphrase) {
  if (!passphrase) throw new Error('保存密码需要提供口令');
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

  writeAtomic(accountCredentialPath(id), payload);
  updateAccount(id, { hasCredential: true });
  return true;
}

/**
 * 读取某账号的密码。
 *
 * @param {string} id
 * @param {string} passphrase
 * @returns {{username: string, password: string}|null}
 */
export function loadAccountCredential(id, passphrase) {
  const path = accountCredentialPath(id);
  if (!existsSync(path)) return null;
  if (!passphrase) return null;

  const parts = readFileSync(path, 'utf8').trim().split('|');
  if (parts.length !== 5 || parts[0] !== 'v1') return null;

  const [, saltB64, ivB64, tagB64, ciphertextB64] = parts;
  const key = scryptSync(passphrase, Buffer.from(saltB64, 'base64'), 32);
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));

  try {
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(ciphertextB64, 'base64')),
      decipher.final(),
    ]);
    return JSON.parse(plaintext.toString('utf8'));
  } catch {
    // 口令错或文件被改过。返回 null 让调用方走「重新登录」而不是崩。
    return null;
  }
}

/** 删除某账号的凭据。 */
export function deleteAccountCredential(id) {
  const path = accountCredentialPath(id);
  if (existsSync(path)) rmSync(path, { force: true });
  updateAccount(id, { hasCredential: false });
}

export { writeAtomic, ensurePrivateDir };