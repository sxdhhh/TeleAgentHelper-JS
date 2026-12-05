/**
 * 号池调度器：为每个账号跑一套独立的保活 + 签到 + 续期。
 *
 * ## 设计要点
 *
 * **每个账号一个 Runtime，互不影响。** 一个账号登录失效不应该让其它账号停摆，
 * 所以不用 Promise.all 把大家绑在一起，而是各自独立启动、独立重试。
 *
 * **状态集中在一处。** 每个账号的运行态（在线/失效/错误）放在内存里，
 * HTTP 层直接读这份快照做展示，不再重复请求上游。
 *
 * **并发上限。** 号池可能有几十个账号，每个 30 秒一次心跳。
 * 这里用信号量把「同时在飞的请求」压住，避免瞬间打出上百个连接
 * （既可能被风控，也会把自己的出口带宽打满）。
 */

import { TeleAgentClient } from '../teleagent/client.js';
import { Keepalive } from '../teleagent/keeper.js';
import { claimDailyPoints } from '../teleagent/signin.js';
import { isRefreshUnavailable, refreshSession } from '../teleagent/refresh.js';
import { passwordLogin } from '../teleagent/login.js';
import { sendSmsCode, completeSmsLogin } from '../teleagent/smslogin.js';
import {
  DEFAULT_REFRESH_INTERVAL_MS,
  REFRESH_THRESHOLD_MS,
  isSessionExpired,
} from '../teleagent/errors.js';
import { normalizeSession, sessionValid } from '../teleagent/session.js';
import { sleep } from '../teleagent/keeper.js';
import { DeepKeepalive } from '../browser/keepalive.js';

import {
  findAccount,
  loadAccountCredential,
  loadAccountSession,
  loadPool,
  saveAccountSession,
  updateAccount,
} from './store.js';

/** 简单信号量：限制同时在飞的请求数。 */
class Semaphore {
  constructor(limit) {
    this.limit = Math.max(1, limit);
    this.active = 0;
    this.queue = [];
  }

  async acquire() {
    if (this.active < this.limit) {
      this.active += 1;
      return;
    }
    await new Promise((resolve) => this.queue.push(resolve));
    this.active += 1;
  }

  release() {
    this.active -= 1;
    const next = this.queue.shift();
    if (next) next();
  }

  async run(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

/**
 * @typedef {object} AccountState
 * @property {string} id
 * @property {string} username
 * @property {string} label
 * @property {boolean} enabled
 * @property {'idle'|'running'|'expired'|'error'|'stopped'} status
 * @property {boolean} running 云电脑是否运行中
 * @property {string} instanceId
 * @property {number} points 积分
 * @property {boolean} signedToday 今日是否已签到
 * @property {string} lastHeartbeat
 * @property {string} lastCheck
 * @property {string} lastError
 * @property {string} expiresAt 登录态过期时间
 * @property {number} startAttempts
 */

/** 号池管理器。 */
export class PoolManager {
  /**
   * @param {object} [options]
   * @param {(level: string, message: string, extra?: object) => void} [options.log]
   * @param {string} [options.passphrase] 读已保存密码用的口令
   * @param {number} [options.concurrency] 同时进行的账号数上限
   * @param {number} [options.heartbeatInterval]
   * @param {number} [options.signinInterval]
   * @param {boolean} [options.deepKeepalive] 用内置浏览器做深度保活（默认开）
   */
  constructor(options = {}) {
    this.log = options.log || (() => {});
    this.passphrase = options.passphrase || process.env.TELEAGENT_PASSPHRASE || '';
    this.heartbeatInterval = options.heartbeatInterval;
    this.signinInterval = options.signinInterval;
    // 深度保活开关：默认开。它需要内置浏览器，找不到时会在 startAccount
    // 里退化成「关机后自动拉起」模式，不会让整个账号起不来。
    this.deepKeepalive = options.deepKeepalive !== false;
    this.semaphore = new Semaphore(options.concurrency ?? 4);

    /** @type {Map<string, {runtime: object, state: AccountState, abort: AbortController}>} */
    this.workers = new Map();

    /**
     * 待验证的短信登录会话（按账号 id 存）。
     *
     * 短信登录是「两步交互」：先发码、再提交。中间态必须留着 ——
     * 它持有本轮登录的 cookie、lt/reqId、RSA 公钥。
     *
     * 存内存而不是落盘：它是短生命周期的（4 分钟），
     * 落盘反而增加了敏感数据在磁盘上的暴露面。
     *
     * @type {Map<string, object>}
     */
    this.pendingSms = new Map();

    this.started = false;
  }

  /** 全部账号的状态快照（供 HTTP 层）。 */
  snapshot() {
    const pool = loadPool();
    return pool.accounts.map((account) => {
      const worker = this.workers.get(account.id);
      return (
        worker?.state ?? {
          id: account.id,
          username: account.username,
          label: account.label || account.username,
          enabled: account.enabled,
          status: 'idle',
          running: false,
          instanceId: '',
          points: 0,
          signedToday: false,
          lastHeartbeat: '',
          lastCheck: '',
          lastError: '',
          expiresAt: '',
          startAttempts: 0,
          daysLeft: 0,
          lastRefreshAt: '',
          nextRefreshAt: '',
          refreshCount: 0,
          lastRefreshError: '',
          canRefresh: true,
        }
      );
    });
  }

  /** 单个账号状态。 */
  stateOf(id) {
    return this.workers.get(id)?.state ?? null;
  }

  /** 启动全部启用的账号。 */
  async startAll() {
    if (this.started) return;
    this.started = true;

    const pool = loadPool();
    this.log('info', '号池启动', { total: pool.accounts.length });
    for (const account of pool.accounts) {
      if (!account.enabled) continue;
      this.startAccount(account.id).catch((err) => {
        this.log('error', '账号启动失败', { id: account.id, error: err.message });
      });
    }
  }

  /** 停止全部账号。 */
  stopAll() {
    for (const [id, worker] of this.workers) {
      worker.abort.abort();
      // 浏览器进程不跟着 abort 走，必须显式收掉。
      worker.deep?.dispose();
      this.log('info', '账号已停止', { id });
    }
    this.workers.clear();
    this.started = false;
  }

  /**
   * 启动单个账号的常驻循环。
   *
   * @param {string} id
   */
  async startAccount(id) {
    const account = findAccount(id);
    if (!account) throw new Error(`账号不存在: ${id}`);

    // 已在跑就先停掉，避免同一账号两个循环抢心跳。
    const existing = this.workers.get(id);
    if (existing) {
      existing.abort.abort();
      this.workers.delete(id);
    }

    const session = loadAccountSession(id);
    if (!session) {
      // 没有会话时先尝试用保存的凭据自动登录。
      //
      // 之前这里直接标记「未登录」就返回了，于是「保存密码以便自动重登」
      // 完全不起作用：重启服务或会话文件丢失后，账号就永远卡在未登录状态，
      // 面板上看着是 enabled 却什么都不做，也不报错。
      //
      // 现在先查 cred.enc：有密码就自动重登一次；没有才标记未登录。
      const state = this.#baseState(account, 'expired');
      const saved = this.passphrase ? loadAccountCredential(id, this.passphrase) : null;

      if (saved?.password) {
        state.status = 'logging-in';
        state.lastError = '正在用保存的密码自动登录…';
        this.workers.set(id, { runtime: null, state, abort: new AbortController() });
        this.log('info', '会话缺失，尝试用保存的密码自动登录', { id });

        try {
          const fresh = await this.semaphore.run(() =>
            passwordLogin({ username: account.username, password: saved.password }),
          );
          saveAccountSession(id, normalizeSession(fresh));
          updateAccount(id, { lastLoginAt: new Date().toISOString(), lastError: '' });
          this.log('info', '自动登录成功', { id });
          // 递归重入：这次能读到 session 了。
          return await this.startAccount(id);
        } catch (err) {
          state.status = 'expired';
          state.lastError = `自动登录失败：${err.message}`;
          updateAccount(id, { lastError: state.lastError });
          this.log('error', '自动登录失败', { id, error: err.message });
          return;
        }
      }

      state.lastError = this.passphrase
        ? '未登录（没有保存密码，请在面板上登录一次）'
        : '未登录（未配置 TELEAGENT_PASSPHRASE，无法自动重登）';
      this.workers.set(id, { runtime: null, state, abort: new AbortController() });
      return;
    }

    const abort = new AbortController();
    const state = this.#baseState(account, 'running');
    this.#syncExpiry(state, session.expiresAt || '');

    const client = new TeleAgentClient({
      session,
      onSessionChange: (next) => {
        // 续期会换 token，必须落盘，否则重启后又用旧的。
        try {
          saveAccountSession(id, next);
          this.#syncExpiry(state, next.expiresAt || '');
        } catch (err) {
          this.log('warn', '会话落盘失败', { id, error: err.message });
        }
      },
    });

    const worker = { runtime: { client }, state, abort };

    // 深度保活：用内置浏览器打开云电脑桌面，让官方 JS 维持 Clink 长连接。
    //
    // 这一层是「根本不关机」的关键。普通心跳（HTTP heartbeat）只续约会话，
    // 不会让云电脑保持在线；只有真实客户端连着才行。详见 src/browser/。
    //
    // 失败不阻断账号本体：浏览器起不来时，退化成「关机后自动拉起」模式
    // （那套逻辑在 keeper.js 里，已经实测有效）。
    if (this.deepKeepalive) {
      const deep = new DeepKeepalive({
        acquireUrl: async () => {
          const list = await client.instances(abort.signal);
          const target = list.find((i) => i.id === state.instanceId) || list[0];
          if (!target) throw new Error('没有云电脑实例');
          const detail = await client.connectDetail(target.id, abort.signal);
          return { connectURL: detail.connectURL, instanceId: target.id };
        },
        log: this.log,
        onChange: (snap) => {
          state.deep = snap;
          if (snap.state === 'error' && snap.error) {
            state.lastError = `深度保活：${snap.error}`;
          }
        },
      });
      worker.deep = deep;
      state.deep = deep.snapshot();

      // 看门狗：浏览器崩了、页面挂了、连接断了之后必须自己回来。
      //
      // 没有这一层的话，浏览器进程一旦退出（内存不足、被杀、崩溃），
      // 状态会永远停在 error，云电脑就再也没人保活了 —— 这正是
      // 「面板显示异常、但其实早就关机」的成因。
      //
      // 具体「该重开页面还是该重启浏览器」交给 deep.tick() 判断：
      // 它掌握健康检查的结果（needReopen）与进程状态，判断更准；
      // 这里只负责按节奏叫醒它，并在连续失败时退避。
      let watchdogTick = 0;
      let watchdogFails = 0;
      const watchdog = setInterval(async () => {
        if (abort.signal.aborted) return;
        watchdogTick += 1;

        // 连续失败要退避：60 秒 → 2 分钟 → 4 分钟 …最多 10 分钟。
        // 否则浏览器一直起不来（比如机器没装依赖）时，会每 60 秒
        // 重复下载/启动，把日志刷满、CPU 拉高。
        const backoffTicks = Math.min(2 ** watchdogFails, 10);
        if (watchdogTick % backoffTicks !== 0) return;

        try {
          const action = await deep.tick();
          if (action === 'none') {
            const snap = deep.snapshot();
            // 真健康才重置退避；只是「不用动手」不算健康。
            if (snap.state === 'running' && snap.clinkOpen) watchdogFails = 0;
            else if (snap.state === 'error') watchdogFails += 1;
          } else {
            // 动手了（重开或重启），下一轮重新算。
            watchdogFails = 0;
          }
        } catch (err) {
          watchdogFails += 1;
          this.log('warn', '深度保活看门狗执行失败', { id, error: err.message });
        }
      }, 60_000);
      watchdog.unref?.();
      abort.signal.addEventListener('abort', () => clearInterval(watchdog), { once: true });

      deep.start().catch((err) => {
        this.log('warn', '深度保活启动失败（退化为关机后拉起模式）', {
          id,
          error: err.message,
        });
        state.deep = deep.snapshot();
      });
    }

    this.workers.set(id, worker);

    // 后台跑，不 await —— startAll 不该被某个账号卡住。
    this.#loop(id, client, state, abort.signal).catch((err) => {
      this.log('error', '账号循环异常退出', { id, error: err.message });
      state.status = 'error';
      state.lastError = err.message;
      updateAccount(id, { lastError: err.message });
    });

    return worker;
  }

  /** 停单个账号。 */
  stopAccount(id) {
    const worker = this.workers.get(id);
    if (!worker) return false;
    worker.abort.abort();
    // 深度保活的浏览器进程必须显式收掉，否则会一直挂着占内存。
    worker.deep?.dispose();
    this.workers.delete(id);
    return true;
  }

  /** 立即为某账号执行一次签到。 */
  async signinNow(id) {
    const worker = this.workers.get(id);
    const client =
      worker?.runtime?.client ??
      (() => {
        const session = loadAccountSession(id);
        if (!session) throw new Error('该账号未登录');
        return new TeleAgentClient({
          session,
          onSessionChange: (next) => saveAccountSession(id, next),
        });
      })();

    return this.semaphore.run(() =>
      claimDailyPoints(client, {
        log: this.log,
      }),
    );
  }

  /** 立即为某账号执行一次保活心跳。 */
  async keepaliveNow(id) {
    const worker = this.workers.get(id);
    const client =
      worker?.runtime?.client ??
      (() => {
        const session = loadAccountSession(id);
        if (!session) throw new Error('该账号未登录');
        return new TeleAgentClient({
          session,
          onSessionChange: (next) => saveAccountSession(id, next),
        });
      })();

    const keeper = new Keepalive(client, {
      log: this.log,
      autoStart: true,
      onState: (s) => {
        const state = this.workers.get(id)?.state;
        if (!state) return;
        state.running = s.running;
        state.instanceId = s.instanceId;
        state.lastHeartbeat = s.lastHeartbeat || '';
        state.lastCheck = s.lastCheck || '';
        state.lastError = s.lastError || '';
        state.startAttempts = s.startAttempts;
      },
    });
    return this.semaphore.run(() => keeper.step());
  }

  /** 给某账号登录（用已有密码重登或首次登录）。 */
  async login(id, password) {
    const account = findAccount(id);
    if (!account) throw new Error(`账号不存在: ${id}`);

    let credential = password;
    if (!credential) {
      const saved = loadAccountCredential(id, this.passphrase);
      if (!saved?.password) {
        throw new Error('没有可用的密码：请提供密码，或先保存过凭据并配置 TELEAGENT_PASSPHRASE');
      }
      credential = saved.password;
    }

    const session = await this.semaphore.run(() =>
      passwordLogin({ username: account.username, password: credential }),
    );

    saveAccountSession(id, normalizeSession(session));
    updateAccount(id, {
      lastLoginAt: new Date().toISOString(),
      lastError: '',
    });

    // 登录成功后自动开始跑。
    await this.startAccount(id);
    return normalizeSession(session);
  }

  /**
   * 短信登录第一步：发送验证码。
   *
   * 成功后会话存在内存里等第二步。同一账号重复调用会覆盖上一次
   * （用户可能没收到短信，重新发一次）。
   *
   * @param {string} id 账号 id
   * @param {object} [options]
   * @param {string} [options.phone] 手机号；不给则用账号名（账号名通常就是手机号）
   * @param {(msg: string) => void} [options.onProgress]
   * @returns {Promise<{phone: string, hint: string}>}
   */
  async sendSmsCode(id, options = {}) {
    const account = findAccount(id);
    if (!account) throw new Error(`账号不存在: ${id}`);

    // 账号名本身常是手机号；允许显式覆盖（账号名可能是别名）。
    const phone = options.phone || account.username;

    const session = await this.semaphore.run(() =>
      sendSmsCode({
        phone,
        onProgress: options.onProgress,
      }),
    );

    this.pendingSms.set(id, session);
    this.log('info', '短信验证码已发送', { id, phone: session.phone });
    return {
      phone: session.phone,
      // 前端据此提示用户「4 分钟内有效」
      hint: '验证码 4 分钟内有效',
    };
  }

  /**
   * 短信登录第二步：提交验证码。
   *
   * @param {string} id
   * @param {string} code 短信验证码
   * @param {object} [options]
   * @param {(msg: string) => void} [options.onProgress]
   * @returns {Promise<object>} 会话
   */
  async completeSmsLogin(id, code, options = {}) {
    const account = findAccount(id);
    if (!account) throw new Error(`账号不存在: ${id}`);

    const pending = this.pendingSms.get(id);
    if (!pending) {
      throw new Error('没有待验证的短信登录：请先点「获取验证码」');
    }

    let session;
    try {
      session = await this.semaphore.run(() =>
        completeSmsLogin(pending, code, { onProgress: options.onProgress }),
      );
    } finally {
      // 无论成败都清掉 —— 一次验证码只能用一次。
      this.pendingSms.delete(id);
    }

    saveAccountSession(id, normalizeSession(session));
    updateAccount(id, {
      lastLoginAt: new Date().toISOString(),
      lastError: '',
    });

    this.log('info', '短信登录成功', { id });
    await this.startAccount(id);
    return normalizeSession(session);
  }

  /** 是否有待验证的短信登录（面板据此决定按钮状态）。 */
  hasPendingSms(id) {
    const pending = this.pendingSms.get(id);
    if (!pending) return false;
    // 过期的视为没有。
    if (!pending.isFresh()) {
      this.pendingSms.delete(id);
      return false;
    }
    return true;
  }

  #baseState(account, status) {
    return {
      id: account.id,
      username: account.username,
      label: account.label || account.username,
      enabled: account.enabled,
      status,
      running: false,
      instanceId: '',
      points: 0,
      signedToday: false,
      lastHeartbeat: '',
      lastCheck: '',
      lastError: '',
      expiresAt: '',
      startAttempts: 0,
      // ── 登录态续期（token refresh）──────────────────────────
      /** 剩余天数（向上取整到 1 位小数；已过期为 0）。 */
      daysLeft: 0,
      /** 上次续期成功的时刻（ISO）。 */
      lastRefreshAt: '',
      /** 下次将要尝试续期的时刻（ISO）。 */
      nextRefreshAt: '',
      /** 累计续期成功次数。 */
      refreshCount: 0,
      /** 上次续期失败的原因（成功后续期会清空）。 */
      lastRefreshError: '',
      /** 是否还能续期（false = 服务端说需要重登）。 */
      canRefresh: true,
      /**
       * 深度保活快照（用浏览器维持 Clink 长连接）。
       *
       * 普通心跳只续约会话，不会让云电脑保持在线；这一层才是「不关机」
       * 的关键。state 为空表示还没启动过。
       */
      deep: null,
    };
  }

  /**
   * 根据会话的 expiresAt 算出剩余天数。
   *
   * 前端要显示「还剩几天」，但每次都自己算会与时区/时钟漂移打架，
   * 所以由服务端统一算好下发。保留 1 位小数：剩 29.4 天比「29 天」更有用，
   * 又能避免显示 29.38472 这种噪声。
   *
   * @param {string} expiresAt ISO 时间
   * @returns {number} 剩余天数，已过期为 0
   */
  static daysLeft(expiresAt) {
    if (!expiresAt) return 0;
    const ms = new Date(expiresAt).getTime() - Date.now();
    if (!Number.isFinite(ms) || ms <= 0) return 0;
    return Math.round((ms / 86_400_000) * 10) / 10;
  }

  /**
   * 把会话的过期时间同步进状态，并算出剩余天数与下次续期时刻。
   *
   * @param {object} state
   * @param {string} expiresAt
   */
  #syncExpiry(state, expiresAt) {
    state.expiresAt = expiresAt || '';
    state.daysLeft = PoolManager.daysLeft(expiresAt);

    if (!expiresAt) {
      state.nextRefreshAt = '';
      return;
    }
    const expiresMs = new Date(expiresAt).getTime();
    if (!Number.isFinite(expiresMs)) {
      state.nextRefreshAt = '';
      return;
    }
    // 与 #maybeRefresh 的判定保持一致：进入「剩余 48 小时」窗口就开始续期。
    const nextAt = expiresMs - REFRESH_THRESHOLD_MS;
    state.nextRefreshAt = nextAt > Date.now() ? new Date(nextAt).toISOString() : new Date().toISOString();
  }

  /**
   * 账号主循环：保活 + 签到 + 续期，任一环节登录失效就尝试自动重登。
   *
   * @param {string} id
   * @param {TeleAgentClient} client
   * @param {AccountState} state
   * @param {AbortSignal} signal
   */
  async #loop(id, client, state, signal) {
    const keeper = new Keepalive(client, {
      heartbeatInterval: this.heartbeatInterval,
      log: this.log,
      onState: (s) => {
        state.running = s.running;
        state.instanceId = s.instanceId;
        state.lastHeartbeat = s.lastHeartbeat || '';
        state.lastCheck = s.lastCheck || '';
        state.startAttempts = s.startAttempts;
        if (s.lastError) state.lastError = s.lastError;
        else state.lastError = '';
      },
    });

    while (!signal.aborted) {
      try {
        // 先确认登录态，快过期就续。
        await this.#maybeRefresh(id, client, state, signal);

        // 保活一轮。
        await this.semaphore.run(() => keeper.step(signal));
        state.status = 'running';
        state.lastError = '';

        // 顺手刷一次积分与签到状态（每轮都刷太浪费，这里靠节流）。
        await this.#maybeSignin(client, state, signal);
      } catch (err) {
        if (signal.aborted) break;

        if (isSessionExpired(err)) {
          state.status = 'expired';
          state.lastError = '登录态失效';
          const recovered = await this.#relogin(id, state);
          if (!recovered) {
            this.log('warn', '账号需要重新登录', { id, username: state.username });
            // 不退出循环：等用户在前端点「登录」，或凭据恢复后自动接上。
            await sleep(60_000, signal);
            continue;
          }
          continue;
        }

        state.status = 'error';
        state.lastError = err.message;
        updateAccount(id, { lastError: err.message });
        this.log('warn', '账号运行出错', { id, error: err.message });
        await sleep(30_000, signal);
      }

      await sleep(this.heartbeatInterval || 30_000, signal);
    }
  }

  /**
   * 快过期时续期；40115 只记录不重登。
   *
   * ## 续期策略
   *
   * 进入「剩余 48 小时」窗口就续一次（`REFRESH_THRESHOLD_MS`）。
   * 续期成功会把新 token 与新的过期时间写回会话并落盘，同时把
   * `daysLeft` / `lastRefreshAt` / `refreshCount` 同步给面板。
   *
   * 两种「不致命」的情况只记录、继续用旧 token：
   *  - `40115`（会话被轮换）：旧 token 在过期前仍可用，立刻重登反而招风控
   *  - 续期接口临时不可用（网络抖动等）
   *
   * @param {string} id
   * @param {import('../teleagent/client.js').TeleAgentClient} client
   * @param {object} state
   * @param {AbortSignal} signal
   */
  async #maybeRefresh(id, client, state, signal) {
    const session = client.getSession();
    if (!sessionValid(session)) {
      state.status = 'expired';
      state.lastError = '登录态已过期';
      state.daysLeft = 0;
      return;
    }

    // 每轮都同步一次，保证面板上的剩余天数不会因为长时间不续期而失真。
    this.#syncExpiry(state, session.expiresAt || '');

    const expiresAt = session.expiresAt ? new Date(session.expiresAt).getTime() : 0;
    const remaining = expiresAt ? expiresAt - Date.now() : Number.POSITIVE_INFINITY;
    if (remaining > REFRESH_THRESHOLD_MS) return;

    try {
      const next = await this.semaphore.run(() => refreshSession(client, signal));
      this.#syncExpiry(state, next.expiresAt || '');
      state.lastRefreshAt = new Date().toISOString();
      state.refreshCount = (state.refreshCount || 0) + 1;
      state.lastRefreshError = '';
      state.canRefresh = true;
      this.log('info', '账号登录态已续期', {
        id,
        daysLeft: state.daysLeft,
        expiresAt: state.expiresAt,
      });
    } catch (err) {
      state.lastRefreshError = err.message;
      if (isRefreshUnavailable(err)) {
        // 不能续期但 token 还能用，继续跑。
        state.canRefresh = false;
        this.log('warn', '账号无法续期，继续使用当前 token', {
          id,
          daysLeft: state.daysLeft,
        });
        return;
      }
      throw err;
    }
  }

  /**
   * 手动续期一次（面板「立即续期」按钮）。
   *
   * 与自动续期的差别：不看 48 小时窗口，立刻发一次续期请求，
   * 让用户能主动把剩余天数拉长、也能立刻验证凭据是否还有效。
   *
   * @param {string} id
   * @returns {Promise<{expiresAt: string, daysLeft: number, refreshCount: number}>}
   */
  async refreshNow(id) {
    const worker = this.workers.get(id);
    if (!worker?.runtime?.client) {
      throw new Error('该账号未在运行，无法续期（请先登录）');
    }
    // client 挂在 worker.runtime 上，state 挂在 worker 上。
    const { client } = worker.runtime;
    const { state } = worker;

    try {
      const next = await this.semaphore.run(() => refreshSession(client));
      this.#syncExpiry(state, next.expiresAt || '');
      state.lastRefreshAt = new Date().toISOString();
      state.refreshCount = (state.refreshCount || 0) + 1;
      state.lastRefreshError = '';
      state.canRefresh = true;
      // 续期换了 token，必须落盘，否则重启后又用旧的。
      saveAccountSession(id, client.getSession());
      this.log('info', '手动续期成功', { id, daysLeft: state.daysLeft });
      return {
        expiresAt: state.expiresAt,
        daysLeft: state.daysLeft,
        refreshCount: state.refreshCount,
      };
    } catch (err) {
      state.lastRefreshError = err.message;
      if (isRefreshUnavailable(err)) state.canRefresh = false;
      this.log('warn', '手动续期失败', { id, error: err.message });
      throw err;
    }
  }

  /** 签到（带节流：同一账号 30 分钟内不重复查）。 */
  async #maybeSignin(client, state, signal) {
    const now = Date.now();
    if (state._lastSigninAt && now - state._lastSigninAt < 30 * 60_000) return;
    state._lastSigninAt = now;

    try {
      const result = await this.semaphore.run(() =>
        claimDailyPoints(client, { log: this.log, signal }),
      );
      state.points = result.pointsAfter || result.pointsBefore || 0;
      state.signedToday = result.already || result.claimed;
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      // 签到失败不影响保活，只记录。
      this.log('debug', '签到巡检失败', { id: state.id, error: err.message });
    }
  }

  /** 用保存的凭据重登。 */
  async #relogin(id, state) {
    if (!this.passphrase) return false;
    const saved = loadAccountCredential(id, this.passphrase);
    if (!saved?.password) return false;

    try {
      const session = await this.semaphore.run(() =>
        passwordLogin({ username: state.username, password: saved.password }),
      );
      saveAccountSession(id, normalizeSession(session));

      const worker = this.workers.get(id);
      if (worker?.runtime?.client) {
        worker.runtime.client.setSession(normalizeSession(session));
      }
      state.status = 'running';
      state.lastError = '';
      // 重登拿到的是全新 token，剩余天数要跟着刷新，
      // 否则面板会继续显示旧 token 的倒数。
      this.#syncExpiry(state, session.expiresAt || '');
      state.lastRefreshError = '';
      state.canRefresh = true;
      this.log('info', '账号已自动重新登录', {
        id,
        daysLeft: state.daysLeft,
      });
      return true;
    } catch (err) {
      state.lastError = `自动重登失败: ${err.message}`;
      this.log('warn', '账号自动重登失败', { id, error: err.message });
      return false;
    }
  }
}

export { Semaphore, DEFAULT_REFRESH_INTERVAL_MS };