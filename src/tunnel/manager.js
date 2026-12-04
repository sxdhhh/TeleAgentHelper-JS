/**
 * Cloudflare 隧道的进程管理。
 *
 * ## 两种模式
 *
 * **快速隧道（quick）** —— 不需要 Cloudflare 账号：
 *
 *   cloudflared tunnel --url http://127.0.0.1:8799
 *
 *   启动后云端分配一个 `https://<随机词>.trycloudflare.com`，几分钟就能用。
 *   适合「临时给朋友看一下面板」这种场景。缺点是没有可用性保证，
 *   URL 每次启动都变。
 *
 * **命名隧道（token）** —— 需要账号，但域名固定：
 *
 *   cloudflared tunnel run --token <tunnel-token>
 *
 *   token 从 Cloudflare Zero Trust 面板复制，隧道本身和 DNS 记录在
 *   那边配好，这里只负责把连接跑起来。URL 固定，重启不变。
 *
 * ## 为什么自己解析 URL 而不是查 API
 *
 * cloudflared 没有「查询本进程分配的 URL」的接口。它把 URL 打在日志里
 * （形如 `INF |  https://xxx.trycloudflare.com  |`），所以只能从输出里抓。
 * 实测确认过格式，见下面的 TUNNEL_URL_RE。
 *
 * ## 为什么监听 stderr
 *
 * cloudflared 所有日志都走 stderr，stdout 是空的。只读 stdout 会永远
 * 拿不到 URL —— 这是个容易踩的坑，实测验证过。
 */

import { spawn } from 'node:child_process';

import { locateCloudflared, probeVersion, missingHint } from './cloudflared.js';

/**
 * 快速隧道 URL。
 *
 * 只认 `*.trycloudflare.com`：cloudflared 的日志里还会出现
 * `https://developers.cloudflare.com/...`、`https://www.cloudflare.com/website-terms/`
 * 这些提示链接，不加域名限定会把它们当成隧道地址。
 *
 * 用 `g` 标志是为了 `matchAll`；每次用完要重置 lastIndex，
 * 所以实际用的时候直接重新构造，不做全局复用。
 */
const TUNNEL_URL_SOURCE = 'https:\\/\\/[a-z0-9][a-z0-9-]*\\.trycloudflare\\.com';

/** 面板里保留的日志行数。 */
const MAX_LOG_LINES = 200;

/** 多久还没拿到 URL 就判失败。cloudflared 正常在 10 秒内出结果。 */
const START_TIMEOUT_MS = 90_000;

/** 停止时给 cloudflared 的优雅退出时间。 */
const STOP_GRACE_MS = 6_000;

/** 状态取值。 */
export const TUNNEL_IDLE = 'idle';
export const TUNNEL_STARTING = 'starting';
export const TUNNEL_RUNNING = 'running';
export const TUNNEL_ERROR = 'error';

export class TunnelManager {
  /**
   * @param {object} options
   * @param {(level: string, message: string, extra?: object) => void} [options.log]
   * @param {() => string} [options.defaultTarget] 默认转发目标（本机面板地址）
   * @param {() => void} [options.onChange] 状态变化时回调（用于广播）
   */
  constructor({ log = () => {}, defaultTarget = null, onChange = null } = {}) {
    this.log = log;
    this.defaultTarget = defaultTarget;
    this.onChange = onChange;

    this.state = TUNNEL_IDLE;
    this.mode = '';
    this.url = '';
    this.target = '';
    this.error = '';
    this.startedAt = null;
    /** @type {import('node:child_process').ChildProcess | null} */
    this.child = null;
    this.logs = [];
    this.timer = null;

    /** 二进制信息，面板上显示「用的是内置还是系统的」。 */
    this.binary = '';
    this.binarySource = '';
    this.version = '';
  }

  /** 对外快照。前端直接拿这个渲染。 */
  snapshot() {
    return {
      state: this.state,
      mode: this.mode,
      url: this.url,
      target: this.target,
      error: this.error,
      startedAt: this.startedAt,
      uptimeSeconds: this.startedAt
        ? Math.max(0, Math.round((Date.now() - new Date(this.startedAt).getTime()) / 1000))
        : 0,
      binary: this.binary,
      binarySource: this.binarySource,
      version: this.version,
      logs: this.logs.slice(-80),
    };
  }

  /** 探测环境：找得到 cloudflared 吗、能不能跑。面板用来决定按钮是否可点。 */
  probe() {
    const found = locateCloudflared();
    if (!found) {
      return { available: false, reason: 'missing', hint: missingHint() };
    }
    const info = probeVersion(found.path);
    if (!info.ok) {
      return {
        available: false,
        reason: 'broken',
        path: found.path,
        source: found.source,
        hint:
          `找到了 ${found.path}（${found.source}），但它跑不起来：${info.error}\n\n` +
          '最常见的原因是架构不对 —— 比如在 arm64 机器上放了 amd64 的二进制。' +
          '请换成对应架构的版本，或直接使用官方发布包。',
      };
    }
    return {
      available: true,
      reason: '',
      path: found.path,
      source: found.source,
      version: info.version,
    };
  }

  /**
   * 启动隧道。
   *
   * @param {object} [options]
   * @param {'quick'|'token'} [options.mode]
   * @param {string} [options.target] 转发目标，默认本机面板
   * @param {string} [options.token] 命名隧道的 token（mode=token 时必填）
   * @returns {Promise<object>} 启动后的快照
   */
  async start({ mode = 'quick', target = '', token = '' } = {}) {
    if (this.state === TUNNEL_STARTING || this.state === TUNNEL_RUNNING) {
      await this.stop();
    }

    if (mode !== 'quick' && mode !== 'token') {
      throw new Error(`不支持的隧道模式：${mode}（可用：quick / token）`);
    }

    // 先探一遍环境，把「没装」「架构不对」这类问题在启动前就变成
    // 一句人话，而不是让 spawn 抛一个 ENOENT 给前端。
    const env = this.probe();
    if (!env.available) {
      this.error = env.hint;
      this.state = TUNNEL_ERROR;
      this.#emit();
      throw new Error(env.hint);
    }

    this.binary = env.path;
    this.binarySource = env.source;
    this.version = env.version;

    let args;
    let forwardTo = '';
    if (mode === 'quick') {
      forwardTo = String(target || (this.defaultTarget ? this.defaultTarget() : '')).trim();
      if (!forwardTo) throw new Error('快速隧道需要一个转发目标地址');
      if (!/^https?:\/\//i.test(forwardTo)) {
        throw new Error('转发目标必须以 http:// 或 https:// 开头');
      }
      args = ['tunnel', '--url', forwardTo, '--no-autoupdate'];
    } else {
      const value = String(token || '').trim();
      if (!value) throw new Error('命名隧道需要 tunnel token');
      // token 是敏感信息，日志里只记录长度，不打印内容。
      args = ['tunnel', 'run', '--token', value, '--no-autoupdate'];
    }

    this.state = TUNNEL_STARTING;
    this.mode = mode;
    this.target = forwardTo;
    this.url = '';
    this.error = '';
    this.startedAt = new Date().toISOString();
    this.logs = [];
    this.#emit();

    this.log('info', '正在启动 Cloudflare 隧道', {
      mode,
      target: forwardTo || '(命名隧道)',
      binary: env.path,
      version: env.version,
    });

    const child = spawn(env.path, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      // 不设 shell：路径里有空格时 shell 反而会拆错参数。
    });
    this.child = child;

    const consume = (chunk, stream) => {
      for (const line of String(chunk).split('\n')) {
        const text = line.trim();
        if (!text) continue;
        this.#pushLog(`${stream} ${text}`);

        // 已经有 URL 就不重复匹配，避免日志里重复链接把状态改乱。
        if (this.url) continue;
        const match = text.match(new RegExp(TUNNEL_URL_SOURCE, 'i'));
        if (match) this.#onUrl(match[0]);
      }
    };

    child.stdout?.on('data', (chunk) => consume(chunk, 'OUT'));
    child.stderr?.on('data', (chunk) => consume(chunk, 'ERR'));

    child.on('error', (err) => {
      this.state = TUNNEL_ERROR;
      this.error = `无法执行 cloudflared：${err.message}`;
      this.#clearTimer();
      this.child = null;
      this.log('error', '隧道启动失败', { error: err.message });
      this.#emit();
    });

    child.on('exit', (code, signal) => {
      this.#clearTimer();
      this.child = null;
      const wasRunning = this.state === TUNNEL_RUNNING || this.state === TUNNEL_STARTING;
      if (!wasRunning) return;

      // 正常 stop() 会先把 state 置成 idle，走到这里的都是意外退出。
      const tail = this.logs.slice(-6).join('\n');
      this.state = TUNNEL_ERROR;
      this.url = '';
      this.error =
        code === 0
          ? 'cloudflared 已退出（退出码 0）'
          : `cloudflared 异常退出（${signal ? `信号 ${signal}` : `退出码 ${code}`}）`;
      this.log('warn', '隧道已断开', { code, signal, tail });
      this.#emit();
    });

    // 超时兜底：起不来就明确失败，不要让前端永远转圈。
    this.timer = setTimeout(() => {
      if (this.state === TUNNEL_STARTING) {
        this.error =
          '等了 90 秒还没拿到隧道地址。常见原因：\n' +
          '  · 出站 7844 端口被防火墙拦了（cloudflared 需要它连 Cloudflare 边缘）\n' +
          '  · DNS 解析不了 region1.v2.argotunnel.com\n' +
          '  · 网络需要代理';
        this.state = TUNNEL_ERROR;
        this.log('error', '隧道启动超时');
        this.#emit();
        // 进程还挂着就收掉，否则会一直占着。
        this.stop().catch(() => {});
      }
    }, START_TIMEOUT_MS);
    this.timer.unref?.();

    return this.snapshot();
  }

  /** 停止隧道。幂等：没在跑也返回成功。 */
  async stop() {
    this.#clearTimer();
    const child = this.child;
    this.child = null;

    if (!child || child.exitCode !== null) {
      this.state = TUNNEL_IDLE;
      this.url = '';
      this.error = '';
      this.#emit();
      return this.snapshot();
    }

    this.state = TUNNEL_IDLE;
    this.url = '';
    this.#emit();

    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      child.once('exit', done);
      try {
        child.kill('SIGTERM');
      } catch {
        done();
      }

      // SIGTERM 之后还没走就强杀（Windows 上 kill 会走 TerminateProcess）。
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 已经没了。
        }
        done();
      }, STOP_GRACE_MS);
      timer.unref?.();
    });

    this.log('info', '隧道已停止');
    this.#emit();
    return this.snapshot();
  }

  /** 进程退出时兜底清理（服务关停时调用）。 */
  dispose() {
    this.#clearTimer();
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // 无所谓，进程要退了。
      }
    }
  }

  // ── 内部 ──────────────────────────────────────────────────

  #onUrl(url) {
    this.url = url;
    if (this.state !== TUNNEL_RUNNING) {
      this.state = TUNNEL_RUNNING;
      this.#clearTimer();
      this.log('info', '隧道已建立', { url });
      this.#emit();
    }
  }

  #pushLog(line) {
    this.logs.push(line);
    if (this.logs.length > MAX_LOG_LINES) this.logs.shift();
  }

  #clearTimer() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  #emit() {
    if (!this.onChange) return;
    try {
      this.onChange(this.snapshot());
    } catch {
      // 广播失败不影响隧道本身。
    }
  }
}