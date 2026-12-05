/**
 * 云电脑保活循环。
 *
 * ## 为什么不能只信 `instance/list` 的 status
 *
 * 实测发现同一台云电脑在不同接口上给出**不同的状态码**：
 *
 *   GET  instance/list      → status: 100
 *   POST instance/connect   → status: 2
 *   POST instance/start     → status: 2
 *   POST instance/restart   → status: 6
 *
 * 这些码属于不同的语义空间，用 `status === 100` 单点判断会误判。
 * 之前就出过这个问题：云电脑已经关机，但缓存里的 100 仍被当成
 * 「运行中」，于是 `autoStart` 分支永远不执行，`startAttempts` 一直是 0。
 *
 * ## 现在的判定策略（两段式）
 *
 * 1. **快速判定**：`instance/list` 的 status（带缓存，省请求）
 * 2. **权威判定**：能否拿到 `connectURL`
 *
 * `connect` 接口只有在云电脑**真正运行中**时才返回带 token 的连接地址；
 * 停止态会报 `ECPC_1000 云电脑状态不是运行状态，无法生成连接token`。
 * 这是服务端给出的、无法伪装的信号，比任何状态码都可靠。
 *
 * 关键：**权威判定不走缓存**。只要心跳周期到了就真打一次 `connect`，
 * 这样云电脑关机后最迟一个心跳周期（30 秒）内就能发现并拉起，
 * 而不是像原来那样被 5 分钟缓存挡住。
 */

import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_START_COOLDOWN_MS,
  DEFAULT_STATUS_INTERVAL_MS,
  ERR_NO_INSTANCE,
  INSTANCE_STATUS_RUNNING,
  MAX_KEEPALIVE_BACKOFF_MS,
  HelperError,
  isSessionExpired,
} from './errors.js';

/** 保活状态的对外快照。 */
export function emptyKeepaliveState() {
  return {
    instanceId: '',
    status: 0,
    running: false,
    lastHeartbeat: null,
    lastCheck: null,
    startAttempts: 0,
    lastError: '',
    /** 最近一次 connect 探测的结果，用于面板展示「服务端说它到底在不在跑」。 */
    connectOk: false,
    /** 连续多少次判定为未运行（用来看出它到底卡了多久）。 */
    notRunningStreak: 0,
  };
}

/** 保活循环。 */
export class Keepalive {
  /**
   * @param {import('./client.js').TeleAgentClient} client
   * @param {object} [options]
   * @param {string} [options.instanceId] 指定实例；不给则取列表第一个
   * @param {number} [options.heartbeatInterval]
   * @param {number} [options.statusInterval]
   * @param {number} [options.startCooldown]
   * @param {boolean} [options.autoStart] 实例停止时自动拉起
   * @param {boolean} [options.probeConnect] 用 connect 做权威判定（默认开）
   * @param {(state: object) => void} [options.onState]
   * @param {(level: string, message: string, extra?: object) => void} [options.log]
   * @param {() => number} [options.clock]
   */
  constructor(client, options = {}) {
    this.client = client;
    this.instanceId = options.instanceId || '';
    this.heartbeatInterval = options.heartbeatInterval || DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.statusInterval = options.statusInterval || DEFAULT_STATUS_INTERVAL_MS;
    this.startCooldown = options.startCooldown || DEFAULT_START_COOLDOWN_MS;
    this.autoStart = options.autoStart !== false;
    this.probeConnect = options.probeConnect !== false;
    this.onState = options.onState || null;
    this.log = options.log || null;
    this.clock = options.clock || (() => Date.now());

    this.state = emptyKeepaliveState();
    this.cachedInstance = null;
    this.cachedAt = 0;
    this.lastStartAttempt = 0;
  }

  /** 当前状态快照。 */
  getState() {
    return { ...this.state };
  }

  #notify() {
    if (this.onState) this.onState(this.getState());
  }

  #warn(message, extra) {
    if (this.log) this.log('warn', message, extra);
  }

  #info(message, extra) {
    if (this.log) this.log('info', message, extra);
  }

  /**
   * 解析要保活的实例。
   *
   * 缓存只用来确定「是哪个实例」，不用来决定「它在不在运行」——
   * 运行状态由 #probeRunning 单独实时判定。
   */
  async #resolve(now, signal) {
    if (this.cachedInstance && now - this.cachedAt < this.statusInterval) {
      return this.cachedInstance;
    }
    const instances = await this.client.instances(signal);
    if (instances.length === 0) {
      throw new HelperError(ERR_NO_INSTANCE, '账号下没有云电脑实例');
    }
    let instance = instances[0];
    if (this.instanceId) {
      const found = instances.find((candidate) => candidate.id === this.instanceId);
      if (!found) {
        throw new HelperError(
          ERR_NO_INSTANCE,
          `实例 ${this.instanceId} 不在账号的实例列表中`,
        );
      }
      instance = found;
    }
    this.cachedInstance = instance;
    this.cachedAt = now;
    return instance;
  }

  /**
   * 权威判定：云电脑现在到底是不是运行中。
   *
   * 判据是「能不能拿到 connectURL」——服务端只在真正运行中时才给。
   * 这个调用**不走缓存**，每次心跳都真打一次，代价是一次轻量 POST。
   *
   * @returns {Promise<{running: boolean, reason: string}>}
   */
  async #probeRunning(instance, signal) {
    if (!this.probeConnect) {
      // 关闭权威判定时退回状态码（保留给不想多打一次请求的场景）。
      return {
        running: instance.status === INSTANCE_STATUS_RUNNING,
        reason: `status=${instance.status}`,
      };
    }

    try {
      // 用 connectDetail 而不是 connect：保留服务端给的全部字段，
      // 面板上能直接看到「服务端眼里的 status」和「有没有拿到连接地址」。
      const detail = await this.client.connectDetail(instance.id, signal);
      if (detail.connectURL) {
        return {
          running: true,
          reason: 'connectURL 已获取',
          connectStatus: detail.status,
        };
      }
      // 接口成功但没有地址：按未运行处理。
      return {
        running: false,
        reason: 'connect 没有返回连接地址',
        connectStatus: detail.status,
      };
    } catch (err) {
      if (isSessionExpired(err)) throw err;

      // ECPC_1000 = 「云电脑状态不是运行状态，无法生成连接token」。
      // 这是明确的「没在跑」信号，不是错误。
      const message = err?.message || '';
      if (/ECPC_1000|不是运行状态|无法生成连接token/.test(message)) {
        return { running: false, reason: '服务端报告云电脑未运行（ECPC_1000）' };
      }
      // 其它错误（网络抖动等）不能被当成「已关机」去反复拉起，
      // 否则会把正常运行的实例反复 start。抛出去交给退避处理。
      throw err;
    }
  }

  #canStart(now) {
    if (!this.lastStartAttempt) return true;
    return now - this.lastStartAttempt >= this.startCooldown;
  }

  /**
   * 执行一次「复查状态 + 必要时启动 + 心跳」。
   *
   * @param {AbortSignal} [signal]
   */
  async step(signal) {
    const now = this.clock();
    let instance;
    try {
      instance = await this.#resolve(now, signal);
    } catch (err) {
      this.#recordError(err, now);
      throw err;
    }

    // ── 权威判定：它现在到底跑没跑 ──────────────────────────────
    let probe;
    try {
      probe = await this.#probeRunning(instance, signal);
    } catch (err) {
      this.#recordError(err, now);
      throw err;
    }

    let running = probe.running;
    let startAttempted = false;

    // ── 没在跑就拉起来 ──────────────────────────────────────────
    if (!running && this.autoStart) {
      if (this.#canStart(now)) {
        this.lastStartAttempt = now;
        this.state.startAttempts += 1;
        startAttempted = true;
        this.#warn('云电脑未运行，发起启动', {
          instance: instance.id,
          reason: probe.reason,
        });
        try {
          await this.client.start(instance.id, signal);
        } catch (err) {
          this.#recordError(err, now);
          throw err;
        }
        // start 是异步的：服务端受理后云电脑要几十秒才真正起来。
        // 不能立刻断言 running=true，否则面板又会撒谎。
        running = false;
      } else {
        const waitSec = Math.ceil(
          (this.startCooldown - (now - this.lastStartAttempt)) / 1000,
        );
        this.#info('云电脑仍未运行，等冷却结束后重试', {
          instance: instance.id,
          retryInSeconds: waitSec,
        });
      }
    }

    // ── 心跳续约 ────────────────────────────────────────────────
    // 无论运行与否都发一次：运行中是续命；未运行时服务端返回 null，
    // 但能让面板区分「服务端可达」与「不可达」。
    try {
      await this.client.heartbeat(instance.id, signal);
    } catch (err) {
      this.#recordError(err, now);
      throw err;
    }

    // ── 更新状态 ────────────────────────────────────────────────
    const streak = running ? 0 : (this.state.notRunningStreak || 0) + 1;
    this.state = {
      ...this.state,
      instanceId: instance.id,
      status: instance.status,
      running,
      connectOk: probe.running,
      notRunningStreak: streak,
      lastHeartbeat: new Date(now).toISOString(),
      lastCheck: new Date(now).toISOString(),
      lastError: running || startAttempted ? '' : `云电脑未运行：${probe.reason}`,
    };
    this.#notify();
    return this.getState();
  }

  #recordError(err, now) {
    this.state = {
      ...this.state,
      lastError: err?.message || String(err),
      lastCheck: new Date(now ?? this.clock()).toISOString(),
    };
    this.#warn('保活失败', { error: err?.message || String(err) });
    this.#notify();
  }

  /**
   * 持续保活，直到 signal 结束或登录态失效。
   *
   * @param {AbortSignal} [signal]
   * @returns {Promise<{reason: string}>} 正常返回表示被取消；抛错表示登录失效
   */
  async run(signal) {
    const interval = this.heartbeatInterval;
    let backoff = interval;

    while (!signal?.aborted) {
      try {
        await this.step(signal);
        backoff = interval;
        await sleep(interval, signal);
      } catch (err) {
        if (isSessionExpired(err)) throw err;
        const wait = backoff;
        backoff = Math.min(backoff * 2, MAX_KEEPALIVE_BACKOFF_MS);
        this.#info('保活失败，稍后重试', { waitMs: wait });
        await sleep(wait, signal);
      }
    }
    return { reason: 'aborted' };
  }
}

/**
 * 可被 signal 打断的 sleep。
 *
 * 不用 `await new Promise(r => setTimeout(r, ms))` 直接了事：那样收到 abort
 * 也要等满整段时间才退出，进程无法及时收敛。
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 */
export function sleep(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve();
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}