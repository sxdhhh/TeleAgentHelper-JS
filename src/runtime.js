/**
 * 运行时编排：把客户端、保活、签到、续期串成一个 daemon。
 *
 * 对应 Go 版 `cmd/teleagent/main.go` 的 `runDaemon` + `runWithRelogin`：
 * 后台跑保活与签到，登录态快过期时自动续期，续期不可用/失效时
 * 用保存的账号密码重新登录，然后继续 —— 用户不需要盯着。
 */

import { TeleAgentClient } from './teleagent/client.js';
import { Keepalive, sleep } from './teleagent/keeper.js';
import { claimDailyPoints, runSignInLoop } from './teleagent/signin.js';
import { isRefreshUnavailable, refreshSession } from './teleagent/refresh.js';
import { passwordLogin } from './teleagent/login.js';
import {
  DEFAULT_REFRESH_INTERVAL_MS,
  ERR_SESSION_EXPIRED,
  REFRESH_THRESHOLD_MS,
  isSessionExpired,
} from './teleagent/errors.js';
import { normalizeSession, sessionValid } from './teleagent/session.js';

/**
 * 运行时。
 *
 * 所有依赖通过构造参数注入，方便测试里替换成假实现。
 */
export class Runtime {
  /**
   * @param {object} options
   * @param {import('./teleagent/session.js').SessionData} options.session
   * @param {(session: object) => void} [options.onSessionChange] 会话变化时持久化
   * @param {() => Promise<{username: string, password: string}|null>} [options.relogin] 重新登录时取凭据
   * @param {(level: string, message: string, extra?: object) => void} [options.log]
   * @param {string} [options.instanceId]
   * @param {number} [options.heartbeatInterval]
   * @param {number} [options.signinInterval]
   * @param {number} [options.refreshInterval]
   * @param {boolean} [options.autoStart]
   */
  constructor(options) {
    this.log = options.log || (() => {});
    this.onSessionChange = options.onSessionChange || null;
    this.relogin = options.relogin || null;
    this.instanceId = options.instanceId || '';
    this.heartbeatInterval = options.heartbeatInterval;
    this.signinInterval = options.signinInterval;
    this.refreshInterval = options.refreshInterval || DEFAULT_REFRESH_INTERVAL_MS;
    this.autoStart = options.autoStart !== false;

    this.client = new TeleAgentClient({
      session: options.session,
      onSessionChange: (session) => {
        if (this.onSessionChange) this.onSessionChange(session);
      },
    });

    this.keepalive = null;
    this.abort = new AbortController();
    /** 记录最近一次续期失败的原因，供 status 展示。 */
    this.lastRefreshError = '';
    this.startedAt = new Date();
  }

  /** 中止所有循环。 */
  stop() {
    this.abort.abort();
  }

  /** 当前会话。 */
  get session() {
    return this.client.getSession();
  }

  /**
   * 登录态快过期时续期。
   *
   * 三条分支的处理方式不同，见 refresh.js 顶部说明。
   */
  async maybeRefresh() {
    const session = this.client.getSession();
    if (!sessionValid(session, new Date())) {
      return { action: 'expired' };
    }
    const expiresAt = session.expiresAt ? new Date(session.expiresAt).getTime() : 0;
    const remaining = expiresAt ? expiresAt - Date.now() : Number.POSITIVE_INFINITY;
    if (remaining > REFRESH_THRESHOLD_MS) {
      return { action: 'skipped', remainingMs: remaining };
    }

    try {
      await refreshSession(this.client, this.abort.signal);
      this.lastRefreshError = '';
      this.log('info', '登录态已续期', {
        expiresAt: this.client.getSession().expiresAt,
      });
      return { action: 'refreshed' };
    } catch (err) {
      if (isRefreshUnavailable(err)) {
        // 不能续期，但 token 过期前仍然可用 —— 不触发重登。
        this.lastRefreshError = err.message;
        this.log('warn', '登录态无法续期，继续使用当前 token', { error: err.message });
        return { action: 'unavailable' };
      }
      this.lastRefreshError = err.message;
      this.log('warn', '续期失败', { error: err.message });
      return { action: 'failed', error: err };
    }
  }

  /**
   * 用保存的账号密码重新登录。
   *
   * @returns {Promise<boolean>} 是否成功
   */
  async reloginWithSavedCredential() {
    if (!this.relogin) return false;
    let credential;
    try {
      credential = await this.relogin();
    } catch (err) {
      this.log('warn', '读取保存的账号密码失败', { error: err.message });
      return false;
    }
    if (!credential?.username || !credential?.password) return false;

    try {
      const session = await passwordLogin({
        username: credential.username,
        password: credential.password,
      });
      this.client.setSession(normalizeSession(session));
      this.log('info', '已用保存的账号密码重新登录', {
        account: this.client.getSession().accountName || credential.username,
      });
      return true;
    } catch (err) {
      this.log('error', '重新登录失败', { error: err.message });
      return false;
    }
  }

  /**
   * 跑一次保活（供 status/单次命令使用）。
   *
   * @param {AbortSignal} [signal]
   */
  async keepaliveOnce(signal) {
    const keeper = this.#keeper();
    return keeper.step(signal ?? this.abort.signal);
  }

  /** 跑一次签到。 */
  async signinOnce(signal) {
    return claimDailyPoints(this.client, {
      log: this.log,
      signal: signal ?? this.abort.signal,
    });
  }

  #keeper() {
    if (!this.keepalive) {
      this.keepalive = new Keepalive(this.client, {
        instanceId: this.instanceId,
        heartbeatInterval: this.heartbeatInterval,
        autoStart: this.autoStart,
        log: this.log,
        onState: (state) => {
          if (state.lastError) {
            this.log('warn', '保活状态异常', { error: state.lastError });
          }
        },
      });
    }
    return this.keepalive;
  }

  /**
   * 常驻：保活 + 签到 + 续期，全部并发跑。
   *
   * 任一循环遇到「登录失效」时，尝试用保存的凭据重登；成功则重启循环，
   * 失败则整体退出并返回失败原因 —— 不无限重试，避免把账号打到风控。
   *
   * @returns {Promise<{ok: boolean, reason: string}>}
   */
  async runDaemon() {
    const signal = this.abort.signal;

    while (!signal.aborted) {
      try {
        // 先做一次续期检查，避免带着快过期的 token 开跑。
        const refresh = await this.maybeRefresh();
        if (refresh.action === 'expired') {
          throw Object.assign(new Error('登录态已过期'), { code: ERR_SESSION_EXPIRED });
        }

        await Promise.all([
          this.#keeper().run(signal),
          this.#signinLoop(signal),
          this.#refreshLoop(signal),
        ]);

        // 只有 abort 才会让三个循环同时正常返回。
        if (signal.aborted) break;
      } catch (err) {
        if (signal.aborted) break;
        if (!isSessionExpired(err)) {
          this.log('error', '守护循环异常退出', { error: err.message });
          return { ok: false, reason: err.message };
        }

        this.log('warn', '登录态失效，尝试重新登录');
        const relogged = await this.reloginWithSavedCredential();
        if (!relogged) {
          return { ok: false, reason: '登录态失效且没有可用的保存凭据，请重新登录' };
        }
        // 重登成功，继续外层 while 重新起循环。
      }
    }
    return { ok: true, reason: 'aborted' };
  }

  /** 签到巡检。 */
  async #signinLoop(signal) {
    return runSignInLoop(this.client, {
      interval: this.signinInterval,
      log: this.log,
      signal,
    });
  }

  /** 续期巡检。 */
  async #refreshLoop(signal) {
    while (!signal.aborted) {
      await sleep(this.refreshInterval, signal);
      if (signal.aborted) break;
      try {
        await this.maybeRefresh();
      } catch (err) {
        if (isSessionExpired(err)) throw err;
        this.log('warn', '续期巡检失败', { error: err.message });
      }
    }
  }
}