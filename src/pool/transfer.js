/**
 * 账号导出 / 导入。
 *
 * ## 两种导出模式，默认安全的那种
 *
 * | 模式 | 内含 | 用途 |
 * |---|---|---|
 * | `meta`（默认） | 只有用户名/标签/启用状态 | 分享配置、换机后重新登录 |
 * | `full` | 额外含会话（token + cookie） | 整机迁移，**拿到文件即等于拿到账号** |
 *
 * 默认导出**不含任何凭据**。要导会话必须显式指定，
 * 因为会话是 bearer token —— 它在导出文件里就是明文。
 *
 * ## 密码不参与导出
 *
 * 保存的密码是用「口令」派生的密钥加密的，而口令从不落盘。
 * 导出加密后的密文没有意义（换台机器没口令也解不开），
 * 所以导出时**直接剔除**，导入后需要重新 `--save` 才会重新具备自动重登能力。
 *
 * ## 合并策略
 *
 * 导入按 `username` 匹配：
 *   - 已存在 → 更新标签/启用状态；只有文件里带会话时才覆盖会话
 *   - 不存在 → 新建（保留文件里的 id，便于跨机保持一致）
 */

import { randomUUID } from 'node:crypto';

import {
  accountDir,
  deleteAccountSession,
  ensurePrivateDir,
  findAccount,
  loadAccountSession,
  loadPool,
  saveAccountSession,
  savePool,
} from './store.js';
import { normalizeSession } from '../teleagent/session.js';

/** 导出文件格式版本。导入时严格校验，避免把未知结构喂进号池。 */
export const EXPORT_VERSION = 1;
export const EXPORT_MAGIC = 'teleagent-pool';

/** 校验并规范化会话结构；缺 token 视为无效。 */
function sanitizeSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const token = String(raw.token ?? '').trim();
  if (!token) return null;
  return normalizeSession({
    ...raw,
    cookies: Array.isArray(raw.cookies) ? raw.cookies : [],
  });
}

/**
 * 导出号池。
 *
 * @param {object} [options]
 * @param {boolean} [options.includeSessions] 是否导出会话（默认 false）
 * @param {string[]} [options.ids] 只导出指定账号；不给则全导
 * @returns {{magic: string, version: number, exportedAt: string, includeSessions: boolean, accounts: object[]}}
 */
export function exportPool(options = {}) {
  const includeSessions = options.includeSessions === true;
  const only = Array.isArray(options.ids) && options.ids.length > 0 ? new Set(options.ids) : null;

  const pool = loadPool();
  const accounts = [];

  for (const account of pool.accounts) {
    if (only && !only.has(account.id)) continue;

    const item = {
      id: account.id,
      username: account.username,
      label: account.label || account.username,
      enabled: account.enabled !== false,
      createdAt: account.createdAt || '',
    };

    if (includeSessions) {
      const session = loadAccountSession(account.id);
      if (session) item.session = session;
    }

    accounts.push(item);
  }

  return {
    magic: EXPORT_MAGIC,
    version: EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    includeSessions,
    accounts,
  };
}

/**
 * 校验导入文件结构。
 *
 * @param {unknown} payload
 * @returns {{ok: true, data: any} | {ok: false, error: string}}
 */
export function validateImport(payload) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, error: '导入内容不是 JSON 对象' };
  }
  const data = payload;

  if (data.magic !== EXPORT_MAGIC) {
    return { ok: false, error: `不是号池导出文件（magic=${data.magic ?? '缺失'}）` };
  }
  if (Number(data.version) > EXPORT_VERSION) {
    return {
      ok: false,
      error: `导出文件版本 ${data.version} 高于当前支持的 ${EXPORT_VERSION}，请升级本程序`,
    };
  }
  if (!Array.isArray(data.accounts)) {
    return { ok: false, error: '导出文件缺少 accounts 数组' };
  }
  for (const [index, item] of data.accounts.entries()) {
    if (!item || typeof item !== 'object') {
      return { ok: false, error: `第 ${index + 1} 条账号不是对象` };
    }
    if (!String(item.username ?? '').trim()) {
      return { ok: false, error: `第 ${index + 1} 条账号缺少 username` };
    }
  }
  return { ok: true, data };
}

/**
 * 导入号池。
 *
 * @param {unknown} payload 已解析的 JSON
 * @param {object} [options]
 * @param {'merge'|'replace'} [options.mode] 默认 merge
 * @param {boolean} [options.importSessions] 是否导入文件里的会话（默认 true，有就导）
 * @returns {{added: number, updated: number, sessionsApplied: number, errors: string[]}}
 */
export function importPool(payload, options = {}) {
  const check = validateImport(payload);
  if (!check.ok) {
    throw Object.assign(new Error(check.error), { statusCode: 400 });
  }
  const data = check.data;
  const mode = options.mode === 'replace' ? 'replace' : 'merge';
  const importSessions = options.importSessions !== false;

  const result = { added: 0, updated: 0, sessionsApplied: 0, errors: [] };

  const pool = loadPool();

  // replace 模式：清空现有总表（磁盘上的旧会话不删，只是不再被引用）。
  if (mode === 'replace') {
    pool.accounts = [];
  }

  for (const item of data.accounts) {
    const username = String(item.username).trim();
    const label = String(item.label ?? '').trim() || username;

    let record = pool.accounts.find((a) => a.username === username);

    if (record) {
      record.label = label;
      record.enabled = item.enabled !== false;
      result.updated += 1;
    } else {
      // 保留导出的 id，跨机保持一致；与现有 id 冲突时换一个。
      let id = String(item.id ?? '').trim();
      if (!id || pool.accounts.some((a) => a.id === id)) {
        id = randomUUID();
      }
      record = {
        id,
        username,
        label,
        enabled: item.enabled !== false,
        hasCredential: false,
        createdAt: String(item.createdAt || new Date().toISOString()),
      };
      pool.accounts.push(record);
      result.added += 1;
    }

    ensurePrivateDir(accountDir(record.id));

    // 会话：只有文件里带、且允许导入时才写。
    if (importSessions && item.session) {
      const session = sanitizeSession(item.session);
      if (session) {
        try {
          saveAccountSession(record.id, session);
          result.sessionsApplied += 1;
        } catch (err) {
          result.errors.push(`${username}: 会话写入失败（${err.message}）`);
        }
      } else {
        result.errors.push(`${username}: 会话缺少 token，已跳过`);
      }
    }
  }

  savePool(pool);
  return result;
}

/**
 * 清空某账号的登录态（保留账号条目）。
 *
 * 「导入后想重新登录」是常见需求，给一个显式动作比让用户删号重建更省事。
 *
 * @param {string} id
 */
export function clearAccountSession(id) {
  if (!findAccount(id)) {
    throw Object.assign(new Error(`账号不存在: ${id}`), { statusCode: 404 });
  }
  deleteAccountSession(id);
  return true;
}

/** 导出文件名建议。 */
export function suggestedFileName(includeSessions) {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  return `teleagent-pool-${includeSessions ? 'full' : 'meta'}-${stamp}.json`;
}