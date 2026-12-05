/**
 * 业务路由：REST API。
 *
 * 全部走 `/api/` 前缀，由 http.js 统一做 token 校验。
 * 返回统一结构 `{ ok: true, ... }` / `{ ok: false, error }`。
 */

import { readJsonBody, sendJson, sendError, extractToken } from './http.js';
import {
  addAccount,
  deleteAccountCredential,
  findAccount,
  loadAccountSession,
  loadPool,
  removeAccount,
  saveAccountCredential,
  updateAccount,
} from '../pool/store.js';
import {
  clearAccountSession,
  exportPool,
  importPool,
  suggestedFileName,
} from '../pool/transfer.js';
import { TeleAgentClient, parsePoints } from '../teleagent/client.js';
import { INSTANCE_STATUS_RUNNING } from '../teleagent/errors.js';
import {
  applyUpdate,
  checkUpdate,
  installRoot,
  isGitCheckout,
  readUpdateLog,
  stageUpdate,
} from '../update/updater.js';

/**
 * 创建路由处理器。
 *
 * @param {object} deps
 * @param {import('../pool/manager.js').PoolManager} deps.pool
 * @param {() => object} deps.info 服务信息（版本、启动时间等）
 * @param {() => string[]} [deps.recentLogs] 最近的日志行
 */
export function createRouter({
  pool,
  info,
  recentLogs,
  auth = null,
  tunnel = null,
  version = '',
}) {
  /**
   * 取隧道管理器。
   *
   * 支持传对象或取值函数：`main.js` 里 TunnelManager 要在 createHttpServer
   * 之后构造（它需要 hub 广播状态），所以那边传的是 `() => tunnel`。
   */
  const getTunnel = () => (typeof tunnel === 'function' ? tunnel() : tunnel);

  return async function handler(req, res, url, hub) {
    const path = url.pathname;
    const method = (req.method || 'GET').toUpperCase();

    // ── 面板登录（公开）────────────────────────────────────────
    if (path === '/api/auth/status' && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        authRequired: Boolean(auth),
        mustChange: auth ? auth.mustChange : false,
      });
      return true;
    }

    if (path === '/api/auth/login' && method === 'POST') {
      if (!auth) {
        sendJson(res, 200, { ok: true, token: '', mustChange: false });
        return true;
      }
      const body = await readJsonBody(req);
      // 用远端地址做失败退避的键：同一个人狂试才会被锁。
      const source = req.socket?.remoteAddress || 'unknown';
      const result = auth.login(body.password, source);
      if (!result.ok) {
        sendError(res, 401, result.error, { retryAfter: result.retryAfter });
        return true;
      }
      sendJson(res, 200, { ok: true, token: result.token, mustChange: result.mustChange });
      return true;
    }

    if (path === '/api/auth/logout' && method === 'POST') {
      if (auth) {
        const provided = extractToken(req, url);
        auth.logout(provided);
      }
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (path === '/api/auth/password' && method === 'POST') {
      if (!auth) {
        sendError(res, 400, '未启用面板密码');
        return true;
      }
      const body = await readJsonBody(req);
      const result = auth.changePassword(body.oldPassword, body.newPassword);
      if (!result.ok) {
        sendError(res, 400, result.error);
        return true;
      }
      // 改密后所有会话失效，必须重新登录 —— 前端据此回到登录页。
      sendJson(res, 200, { ok: true, reauth: true });
      return true;
    }

    if (!path.startsWith('/api/')) return false;

    // ── 服务信息 ──────────────────────────────────────────────
    if (path === '/api/info' && method === 'GET') {
      sendJson(res, 200, { ok: true, ...info(), poolSize: loadPool().accounts.length });
      return true;
    }

    // ── 账号列表 ──────────────────────────────────────────────
    if (path === '/api/accounts' && method === 'GET') {
      sendJson(res, 200, { ok: true, accounts: pool.snapshot() });
      return true;
    }

    // ── 新增账号 ──────────────────────────────────────────────
    if (path === '/api/accounts' && method === 'POST') {
      const body = await readJsonBody(req);
      const username = String(body.username ?? '').trim();
      if (!username) {
        sendError(res, 400, 'username 不能为空');
        return true;
      }
      const record = addAccount({ username, label: body.label });
      hub.broadcast('accounts', pool.snapshot());
      sendJson(res, 201, { ok: true, account: record });
      return true;
    }

    // ── 导入（批量新增/更新）──────────────────────────────────
    if (path === '/api/accounts/import' && method === 'POST') {
      const body = await readJsonBody(req, 8 << 20);
      const result = importPool(body.payload ?? body, {
        mode: body.mode,
        importSessions: body.importSessions,
      });
      hub.broadcast('accounts', pool.snapshot());
      sendJson(res, 200, { ok: true, ...result });
      return true;
    }

    // ── 导出（下载文件）───────────────────────────────────────
    if (path === '/api/accounts/export' && method === 'GET') {
      const includeSessions = url.searchParams.get('full') === '1';
      const idsParam = url.searchParams.get('ids');
      const ids = idsParam ? idsParam.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const data = exportPool({ includeSessions, ids });

      const filename = suggestedFileName(includeSessions);
      const body = JSON.stringify(data, null, 2);
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return true;
    }

    // ── 单个账号 ──────────────────────────────────────────────
    const accountMatch = path.match(/^\/api\/accounts\/([^/]+)(?:\/(.+))?$/);
    if (accountMatch) {
      const id = decodeURIComponent(accountMatch[1]);
      const action = accountMatch[2] || '';

      // 单账号导出预览（不下载）
      if (action === 'export' && method === 'GET') {
        const includeSessions = url.searchParams.get('full') === '1';
        sendJson(res, 200, { ok: true, data: exportPool({ includeSessions, ids: [id] }) });
        return true;
      }

      const account = findAccount(id);
      if (!account) {
        sendError(res, 404, `账号不存在: ${id}`);
        return true;
      }

      // 更新（启用/禁用、改标签）
      if (action === '' && method === 'PATCH') {
        const body = await readJsonBody(req);
        const patch = {};
        if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
        if (body.label !== undefined) patch.label = String(body.label);
        const updated = updateAccount(id, patch);

        // 启用状态变化要同步到运行循环。
        if (patch.enabled === true) await pool.startAccount(id);
        if (patch.enabled === false) pool.stopAccount(id);

        hub.broadcast('accounts', pool.snapshot());
        sendJson(res, 200, { ok: true, account: updated });
        return true;
      }

      // 删除
      if (action === '' && method === 'DELETE') {
        pool.stopAccount(id);
        removeAccount(id);
        hub.broadcast('accounts', pool.snapshot());
        sendJson(res, 200, { ok: true });
        return true;
      }

      // 登录
      if (action === 'login' && method === 'POST') {
        const body = await readJsonBody(req);
        try {
          const session = await pool.login(id, body.password);
          // 保存密码用于自动重登。
          //
          // 口令不再由前端传入 —— 服务端已自动托管（见 storage/passphrase.js），
          // 直接用 pool 持有的那个。前端只需要勾一下"保存密码"。
          if (body.savePassword === true && body.password) {
            saveAccountCredential(
              id,
              { username: account.username, password: body.password },
              pool.passphrase,
            );
          }
          hub.broadcast('accounts', pool.snapshot());
          sendJson(res, 200, {
            ok: true,
            account: session.accountName || account.username,
            expiresAt: session.expiresAt || '',
            savedPassword: body.savePassword === true && Boolean(body.password),
          });
        } catch (err) {
          updateAccount(id, { lastError: err.message });
          hub.broadcast('accounts', pool.snapshot());
          sendError(res, 400, err.message);
        }
        return true;
      }

      // 短信登录第一步：发验证码
      if (action === 'sms/send' && method === 'POST') {
        const body = await readJsonBody(req);
        try {
          const result = await pool.sendSmsCode(id, {
            phone: body.phone ? String(body.phone) : undefined,
            onProgress: (msg) => hub.broadcast('progress', { id, message: msg }),
          });
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          sendError(res, 400, err.message, { code: err.code || '' });
        }
        return true;
      }

      // 短信登录第二步：提交验证码
      if (action === 'sms/verify' && method === 'POST') {
        const body = await readJsonBody(req);
        const code = String(body.code ?? '').trim();
        if (!code) {
          sendError(res, 400, '验证码不能为空');
          return true;
        }
        try {
          const session = await pool.completeSmsLogin(id, code, {
            onProgress: (msg) => hub.broadcast('progress', { id, message: msg }),
          });
          hub.broadcast('accounts', pool.snapshot());
          sendJson(res, 200, {
            ok: true,
            account: session.accountName || account.username,
            expiresAt: session.expiresAt || '',
          });
        } catch (err) {
          updateAccount(id, { lastError: err.message });
          hub.broadcast('accounts', pool.snapshot());
          sendError(res, 400, err.message, { code: err.code || '' });
        }
        return true;
      }

      // 短信登录状态查询（面板刷新后恢复界面用）
      if (action === 'sms/pending' && method === 'GET') {
        sendJson(res, 200, { ok: true, pending: pool.hasPendingSms(id) });
        return true;
      }

      // 立即签到
      if (action === 'signin' && method === 'POST') {
        try {
          const result = await pool.signinNow(id);
          hub.broadcast('accounts', pool.snapshot());
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          sendError(res, 400, err.message);
        }
        return true;
      }
      // 立即续期（token refresh）
      //
      // 与自动续期的区别：不看「剩余 48 小时」窗口，用户点了就发。
      // 返回新的剩余天数，面板据此刷新显示。
      if (action === 'refresh' && method === 'POST') {
        try {
          const result = await pool.refreshNow(id);
          hub.broadcast('accounts', pool.snapshot());
          sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          sendError(res, 400, err.message, { code: err.code || '' });
        }
        return true;
      }

      // 立即保活
      if (action === 'keepalive' && method === 'POST') {
        try {
          const state = await pool.keepaliveNow(id);
          hub.broadcast('accounts', pool.snapshot());
          sendJson(res, 200, { ok: true, ...state });
        } catch (err) {
          sendError(res, 400, err.message);
        }
        return true;
      }

      // 实时状态（积分/实例/签到）
      if (action === 'connect' && method === 'POST') {
        // 一键远控：拿一次性连接地址。
        //
        // 平台的 `instance/connect` 只在实例**运行中**（status=100）才给 token，
        // 否则返回 ECPC_1000。这里不自动拉起实例 —— 拉起要几十秒且会消耗时长，
        // 交给用户自己决定（面板上「启动」是独立按钮）。这里只把原因讲清楚。
        const session = loadAccountSession(id);
        if (!session) {
          sendError(res, 400, '该账号未登录');
          return true;
        }

        const client = new TeleAgentClient({ session });
        const instances = await client.instances();
        if (instances.length === 0) {
          sendError(res, 400, '这个账号下没有云电脑实例');
          return true;
        }

        const payload = method === 'POST' ? await readJsonBody(req) : {};
        // 允许指定实例；不指定就取第一个（与保活逻辑一致）。
        const wanted = String(payload.instanceId ?? '').trim();
        const instance = wanted
          ? instances.find((candidate) => candidate.id === wanted)
          : instances[0];
        if (!instance) {
          sendError(res, 400, `找不到实例 ${wanted}`);
          return true;
        }

        if (instance.status !== INSTANCE_STATUS_RUNNING) {
          sendJson(res, 200, {
            ok: false,
            error: '云电脑未运行，先点「启动」等它开机后再远控',
            instanceId: instance.id,
            status: instance.status,
            needsStart: true,
          });
          return true;
        }

        const url = await client.connect(instance.id);
        if (!url) {
          sendError(res, 502, '平台没有返回连接地址');
          return true;
        }

        sendJson(res, 200, {
          ok: true,
          url,
          instanceId: instance.id,
          // 提示前端：这是一次性地址，刷新页面要重新申请。
          oneTime: true,
        });
        return true;
      }

      if (action === 'start' && method === 'POST') {
        const session = loadAccountSession(id);
        if (!session) {
          sendError(res, 400, '该账号未登录');
          return true;
        }
        const client = new TeleAgentClient({ session });
        const instances = await client.instances();
        const payload = method === 'POST' ? await readJsonBody(req) : {};
        const wanted = String(payload.instanceId ?? '').trim();
        const instance = wanted
          ? instances.find((candidate) => candidate.id === wanted)
          : instances[0];
        if (!instance) {
          sendError(res, 400, '这个账号下没有云电脑实例');
          return true;
        }
        if (instance.status === INSTANCE_STATUS_RUNNING) {
          sendJson(res, 200, { ok: true, already: true, instanceId: instance.id, status: instance.status });
          return true;
        }
        const result = await client.start(instance.id);
        hub.broadcast('accounts', pool.snapshot());
        sendJson(res, 200, { ok: true, instanceId: instance.id, status: result?.status ?? null });
        return true;
      }

      if (action === 'status' && method === 'GET') {
        const session = loadAccountSession(id);
        if (!session) {
          sendError(res, 400, '该账号未登录');
          return true;
        }
        const client = new TeleAgentClient({ session });
        const [center, instances, task] = await Promise.allSettled([
          client.userCenter(),
          client.instances(),
          client.dayTask(),
        ]);
        const payload = {
          ok: true,
          points: center.status === 'fulfilled' ? parsePoints(center.value) : null,
          instances: instances.status === 'fulfilled' ? instances.value : [],
          signedToday: null,
          errors: [],
        };
        if (center.status === 'rejected') payload.errors.push(`积分: ${center.reason?.message}`);
        if (instances.status === 'rejected') payload.errors.push(`实例: ${instances.reason?.message}`);
        if (task.status === 'fulfilled') {
          const activities = Array.isArray(task.value?.activity_data) ? task.value.activity_data : [];
          const sign = activities.find((a) => {
            const jump = String(a?.jump_url ?? '');
            const text = String(a?.action_text ?? '');
            return jump.includes('daily_login') || text.includes('已领') || text.includes('领取');
          });
          payload.signedToday = sign
            ? String(sign.action_status ?? '').toLowerCase() === 'completed'
            : null;
        } else {
          payload.errors.push(`签到: ${task.reason?.message}`);
        }
        sendJson(res, 200, payload);
        return true;
      }

      // 保存密码（供自动重登）
      if (action === 'credential' && method === 'POST') {
        const body = await readJsonBody(req);
        const password = String(body.password ?? '');
        if (!password) {
          sendError(res, 400, '密码不能为空');
          return true;
        }
        // 口令由服务端托管，前端不用传（传了也忽略，避免两处不一致）。
        saveAccountCredential(id, { username: account.username, password }, pool.passphrase);
        sendJson(res, 200, { ok: true });
        return true;
      }

      // 删除保存的密码
      if (action === 'credential' && method === 'DELETE') {
        deleteAccountCredential(id);
        sendJson(res, 200, { ok: true });
        return true;
      }

      // 清空登录态
      if (action === 'session' && method === 'DELETE') {
        pool.stopAccount(id);
        clearAccountSession(id);
        hub.broadcast('accounts', pool.snapshot());
        sendJson(res, 200, { ok: true });
        return true;
      }
    }

    // ── 全局操作 ──────────────────────────────────────────────
    if (path === '/api/pool/start' && method === 'POST') {
      await pool.startAll();
      hub.broadcast('accounts', pool.snapshot());
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (path === '/api/pool/stop' && method === 'POST') {
      pool.stopAll();
      hub.broadcast('accounts', pool.snapshot());
      sendJson(res, 200, { ok: true });
      return true;
    }

    // ── 日志尾部 ──────────────────────────────────────────────
    if (path === '/api/logs' && method === 'GET') {
      const lines = Number.parseInt(url.searchParams.get('lines') || '100', 10);
      const all = recentLogs ? recentLogs() : [];
      sendJson(res, 200, { ok: true, lines: all.slice(-Math.min(lines, 500)) });
      return true;
    }

    // ── 内网穿透（Cloudflare 隧道）─────────────────────────────
    //
    // `probe` 只读，用来决定面板上的按钮是否可点：
    //   找不到 cloudflared、或者找到了但跑不起来（架构不对），
    //   都会在用户点之前就把原因讲清楚。
    if (path === '/api/tunnel' && method === 'GET') {
      const t = getTunnel();
      if (!t) {
        sendJson(res, 200, { ok: true, available: false, state: 'disabled', reason: 'tunnel-unavailable' });
        return true;
      }
      const env = t.probe();
      sendJson(res, 200, {
        ok: true,
        // snapshot 先展开，probe 结果放后面覆盖 —— 两者都有 binarySource /
        // 版本字段，顺序反了会让 probe 的探测结果被空值盖掉（真实踩过）。
        ...t.snapshot(),
        available: env.available,
        reason: env.reason,
        hint: env.hint || '',
        binaryPath: env.path || '',
        binarySource: env.source || '',
        binaryVersion: env.version || '',
      });
      return true;
    }

    if (path === '/api/tunnel/start' && method === 'POST') {
      const t = getTunnel();
      if (!t) {
        sendError(res, 400, '当前环境未启用隧道功能');
        return true;
      }
      const body = await readJsonBody(req);
      try {
        await t.start({
          mode: body.mode === 'token' ? 'token' : 'quick',
          target: String(body.target || ''),
          token: String(body.token || ''),
        });
        sendJson(res, 200, { ok: true, ...t.snapshot() });
      } catch (err) {
        sendError(res, 400, err.message, { tunnel: t.snapshot() });
      }
      return true;
    }

    if (path === '/api/tunnel/stop' && method === 'POST') {
      const t = getTunnel();
      if (!t) {
        sendError(res, 400, '当前环境未启用隧道功能');
        return true;
      }
      await t.stop();
      sendJson(res, 200, { ok: true, ...t.snapshot() });
      return true;
    }

    // ── 更新 ──────────────────────────────────────────────────
    //
    // `apply` 会下载新版本、覆盖安装目录、然后重启服务。
    // 响应发出去之后才真正退出，否则前端看不到「已开始更新」。
    if (path === '/api/update/check' && method === 'GET') {
      try {
        const result = await checkUpdate(version);
        sendJson(res, 200, {
          ok: true,
          ...result,
          installRoot: installRoot(),
          gitCheckout: isGitCheckout(installRoot()),
        });
      } catch (err) {
        sendError(res, 502, err.message);
      }
      return true;
    }

    if (path === '/api/update/log' && method === 'GET') {
      sendJson(res, 200, { ok: true, ...readUpdateLog(installRoot()) });
      return true;
    }

    if (path === '/api/update/apply' && method === 'POST') {
      let staged;
      try {
        const info = await checkUpdate(version);
        if (!info.downloadable) throw new Error(info.reason || '当前平台没有可用的更新包');
        if (!info.hasUpdate) throw new Error(`已经是最新版本（${version}）`);
        staged = await stageUpdate({ info });
      } catch (err) {
        sendError(res, 400, err.message);
        return true;
      }

      const root = installRoot();
      let launched;
      try {
        launched = applyUpdate({
          stagingRoot: staged.stagingRoot,
          installRoot: root,
          version: staged.version,
        });
      } catch (err) {
        sendError(res, 500, `启动更新助手失败：${err.message}`);
        return true;
      }

      sendJson(res, 200, {
        ok: true,
        from: version,
        to: staged.version,
        files: staged.fileCount,
        verified: staged.verified,
        sha256: staged.sha256,
        logPath: launched.logPath,
        helperPid: launched.pid,
        message: '更新助手已启动，服务即将重启。页面会自动重连。',
      });

      // 给响应一点时间落盘，然后退出让 helper 接管覆盖文件。
      setTimeout(() => {
        pool.stopAll();
        getTunnel()?.dispose();
        hub.close();
        process.exit(0);
      }, 900).unref?.();
      return true;
    }

    // ── 深度保活（内置浏览器）──────────────────────────────────
    //
    // 与 /api/tunnel 分开：那个是「把面板暴露到公网」，这个才是
    // 「让云电脑不关机」。前端用两个独立卡片展示，别混在一起。
    if (path === '/api/deep' && method === 'GET') {
      const accounts = pool.snapshot();
      sendJson(res, 200, {
        ok: true,
        accounts: accounts.map((a) => ({
          id: a.id,
          label: a.label || a.username,
          deep: a.deep || null,
        })),
      });
      return true;
    }

    if (path === '/api/deep/start' && method === 'POST') {
      const body = await readJsonBody(req);
      const id = String(body.id || '');
      const worker = pool.workers.get(id);
      if (!worker?.deep) {
        sendError(res, 400, '该账号没有深度保活实例（可能未登录或已关闭）');
        return true;
      }
      try {
        await worker.deep.start();
        sendJson(res, 200, { ok: true, ...worker.deep.snapshot() });
      } catch (err) {
        sendError(res, 400, err.message, { deep: worker.deep.snapshot() });
      }
      return true;
    }

    if (path === '/api/deep/stop' && method === 'POST') {
      const body = await readJsonBody(req);
      const id = String(body.id || '');
      const worker = pool.workers.get(id);
      if (!worker?.deep) {
        sendError(res, 400, '该账号没有深度保活实例');
        return true;
      }
      await worker.deep.stop();
      sendJson(res, 200, { ok: true, ...worker.deep.snapshot() });
      return true;
    }

    return false;
  };
}