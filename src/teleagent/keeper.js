/**
 * 云电脑保活循环。
 *
 * 与 Go 版 `keeper.go` 行为等价：
 *  - 实例状态缓存 STATUS_INTERVAL，避免每次心跳都拉列表
 *  - 实例停止且允许自动拉起时，受 START_COOLDOWN 限制发起启动
 *  - 失败按 2 倍退避，上限 MAX_BACKOFF；登录失效直接抛出让上层重登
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

  /** 解析要保活的实例（带缓存）。 */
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

    const running = instance.status === INSTANCE_STATUS_RUNNING;

    if (!running && this.autoStart && this.#canStart(now)) {
      this.lastStartAttempt = now;
      this.state.startAttempts += 1;
      try {
        await this.client.start(instance.id, signal);
      } catch (err) {
        this.#recordError(err, now);
        throw err;
      }
      this.#warn('云电脑未运行，已发起启动', {
        instance: instance.id,
        status: instance.status,
      });
      instance = { ...instance, status: INSTANCE_STATUS_RUNNING };
      this.cachedInstance = instance;
    }

    try {
      await this.client.heartbeat(instance.id, signal);
    } catch (err) {
      this.#recordError(err, now);
      throw err;
    }

    this.state = {
      ...this.state,
      instanceId: instance.id,
      status: instance.status,
      running: instance.status === INSTANCE_STATUS_RUNNING,
      lastHeartbeat: new Date(now).toISOString(),
      lastCheck: new Date(now).toISOString(),
      lastError: '',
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