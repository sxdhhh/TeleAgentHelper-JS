/**
 * 深度保活会话：用一个真实浏览器维持云电脑的 Clink 长连接。
 *
 * ## 为什么要这么做
 *
 * 云电脑「不关机」的条件是有客户端通过 Clink WebSocket 长期连着它：
 *
 *   wss://deskmsgz.ctyun.cn:9011/clinkProxy/<desktopId>
 *
 * 这条连接要求 mTLS 客户端证书，证书由天翼的 connect 接口下发，
 * 而那个接口要天翼专属签名。TeleAI 的会话拿不到这些（详见 launcher.js）。
 *
 * 所以这里不自己连，而是**打开官方网页端**，让官方 JS 去连：
 *
 *   1. 启动无头 Chromium
 *   2. 用 CDP 打开 connectURL（带一次性 token 的桌面入口）
 *   3. 官方前端自动完成证书获取 + Clink 握手 + 30 秒心跳
 *   4. 我们只负责盯着页面别死、token 快过期时换新的
 *
 * 云电脑侧看到的是「一个真实浏览器客户端在线」，因此不会关机。
 *
 * ## 健康检查
 *
 * 只靠「页面没崩」不够 —— 官方 JS 可能因为 token 失效而断开，
 * 页面却还在。所以定期轮询：
 *
 *   - 页面是否还活着（CDP Runtime.evaluate 一次）
 *   - connectURL 的 token 是否还有效（重新调一次 connect 接口）
 *
 * token 失效就换新的并重新导航。
 */

import { CdpConnection, newTab } from './cdp.js';
import { launchChrome, locateChrome, missingChromeHint, stopChrome } from './launcher.js';

/** 会话状态。 */
export const DEEP_IDLE = 'idle';
export const DEEP_STARTING = 'starting';
export const DEEP_RUNNING = 'running';
export const DEEP_ERROR = 'error';

/** 多久做一次健康检查。 */
const HEALTH_INTERVAL_MS = 60_000;

/** token 提前多久换新（桌面 token 通常有效期不长）。 */
const TOKEN_REFRESH_MS = 40 * 60_000;

export class DeepKeepalive {
  /**
   * @param {object} options
   * @param {() => Promise<{connectURL: string, instanceId: string}>} options.acquireUrl
   *   取一次新的 connectURL；由调用方注入（通常是 client.connectDetail）
   * @param {(level: string, message: string, extra?: object) => void} [options.log]
   * @param {(snapshot: object) => void} [options.onChange]
   */
  constructor({ acquireUrl, log = () => {}, onChange = null }) {
    this.acquireUrl = acquireUrl;
    this.log = log;
    this.onChange = onChange;

    this.state = DEEP_IDLE;
    this.error = '';
    this.startedAt = null;
    this.currentUrl = '';
    this.instanceId = '';
    this.navigations = 0;
    this.lastHealthAt = null;
    this.lastHealthOk = false;

    this.chrome = null;
    this.chromeProfile = '';
    this.cdp = null;
    this.healthTimer = null;
    this.urlAt = 0;
    this.browserSource = '';
  }

  /** 对外快照。 */
  snapshot() {
    return {
      state: this.state,
      error: this.error,
      startedAt: this.startedAt,
      uptimeSeconds: this.startedAt
        ? Math.max(0, Math.round((Date.now() - new Date(this.startedAt).getTime()) / 1000))
        : 0,
      instanceId: this.instanceId,
      navigations: this.navigations,
      lastHealthAt: this.lastHealthAt,
      lastHealthOk: this.lastHealthOk,
      browser: this.chrome ? this.browserSource : '',
    };
  }

  #emit() {
    if (!this.onChange) return;
    try {
      this.onChange(this.snapshot());
    } catch {
      // 广播失败不影响保活本身。
    }
  }

  /** 探测环境：找得到浏览器吗。 */
  probe() {
    const found = locateChrome();
    if (!found) {
      return { available: false, reason: 'missing', hint: missingChromeHint() };
    }
    return {
      available: true,
      reason: '',
      path: found.path,
      source: found.source,
    };
  }

  /** 启动。 */
  async start() {
    if (this.state === DEEP_RUNNING || this.state === DEEP_STARTING) {
      await this.stop();
    }

    const env = this.probe();
    if (!env.available) {
      this.state = DEEP_ERROR;
      this.error = env.hint;
      this.#emit();
      throw new Error(env.hint);
    }
    this.browserSource = env.source;

    this.state = DEEP_STARTING;
    this.error = '';
    this.startedAt = new Date().toISOString();
    this.navigations = 0;
    this.#emit();

    this.log('info', '正在启动深度保活（内置浏览器）', { browser: env.path });

    // 1) 起浏览器
    let launched;
    try {
      launched = await launchChrome({
        executable: env.path,
        onLog: (line) => this.log('debug', line),
      });
    } catch (err) {
      this.state = DEEP_ERROR;
      this.error = err.message;
      this.#emit();
      throw err;
    }
    this.chrome = launched.process;
    this.chromeProfile = launched.userDataDir;
    // Chrome 的调试端口是启动时随机分配的，必须记下来 —— 后面开标签页、
    // 做健康检查都要用它。漏记会导致「内部错误：调试端口未记录」。
    this._port = launched.port;

    // 浏览器自己退出要能感知到，否则状态会一直停在 running。
    this.chrome.once('exit', (code, signal) => {
      if (this.state === DEEP_IDLE) return;
      this.state = DEEP_ERROR;
      this.error = `浏览器进程退出（${signal || `code ${code}`}）`;
      this.#clearHealth();
      this.#emit();
      this.log('error', '浏览器进程退出', { code, signal });
    });

    // 2) 取 connectURL 并打开
    try {
      await this.#openDesktop();
    } catch (err) {
      this.state = DEEP_ERROR;
      this.error = err.message;
      this.#emit();
      await this.stop();
      throw err;
    }

    this.state = DEEP_RUNNING;
    this.#emit();

    // 3) 定期健康检查
    this.#clearHealth();
    this.healthTimer = setInterval(() => {
      this.#healthCheck().catch((err) => {
        this.log('warn', '深度保活健康检查失败', { error: err.message });
      });
    }, HEALTH_INTERVAL_MS);
    this.healthTimer.unref?.();

    this.log('info', '深度保活已启动，云电脑将保持在线');
    return this.snapshot();
  }

  /** 取 URL 并在浏览器里打开。 */
  async #openDesktop() {
    const info = await this.acquireUrl();
    const url = String(info?.connectURL || '').trim();
    if (!url) throw new Error('没有拿到云电脑连接地址（云电脑可能未运行）');

    this.currentUrl = url;
    this.instanceId = String(info.instanceId || '');
    this.urlAt = Date.now();

    // CDP 端口来自浏览器启动日志
    const port = this.#cdpPort();
    const tab = await newTab(port, url);
    this.navigations += 1;

    // 连上这个标签页，订阅崩溃事件
    if (tab?.webSocketDebuggerUrl) {
      try {
        this.cdp?.close();
        const conn = new CdpConnection(tab.webSocketDebuggerUrl);
        await conn.connect();
        this.cdp = conn;
        conn.on('Inspector.targetCrashed', () => {
          this.log('warn', '页面崩溃，准备重开');
          this.#reopen().catch((err) => {
            this.log('error', '重开页面失败', { error: err.message });
          });
        });
      } catch (err) {
        // 连不上调试端点不影响页面本身在跑，只记日志。
        this.log('warn', '连接页面调试端点失败（不影响保活）', { error: err.message });
      }
    }

    this.log('info', '已在浏览器中打开云电脑桌面', {
      instance: this.instanceId,
      navigation: this.navigations,
    });
  }

  /** 调试端口（Chrome 启动时随机分配，写在 _port 上）。 */
  #cdpPort() {
    if (!this._port) {
      throw new Error('内部错误：浏览器调试端口未记录');
    }
    return this._port;
  }

  /** 重新导航（token 过期后换新地址）。 */
  async #reopen() {
    if (this.state !== DEEP_RUNNING) return;
    try {
      await this.#openDesktop();
      this.lastHealthOk = true;
    } catch (err) {
      this.state = DEEP_ERROR;
      this.error = `重新打开桌面失败：${err.message}`;
      this.#emit();
      throw err;
    }
  }

  /** 健康检查。 */
  async #healthCheck() {
    if (this.state !== DEEP_RUNNING) return;

    // 1) 页面还在吗
    let alive = false;
    try {
      if (this.cdp && !this.cdp.closed) {
        await this.cdp.call('Runtime.evaluate', { expression: '1+1' }, 8000);
        alive = true;
      }
    } catch {
      alive = false;
    }

    // 2) token 该不该换
    const age = Date.now() - this.urlAt;
    const needRefresh = age > TOKEN_REFRESH_MS;

    this.lastHealthAt = new Date().toISOString();
    this.lastHealthOk = alive;

    if (!alive || needRefresh) {
      this.log('info', alive ? '连接地址到期，换新地址' : '页面已失效，重新打开', {
        ageMinutes: Math.round(age / 60000),
      });
      try {
        await this.#reopen();
      } catch (err) {
        this.log('warn', '健康检查重开失败', { error: err.message });
      }
    }
    this.#emit();
  }

  #clearHealth() {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }

  /** 停止。 */
  async stop() {
    this.#clearHealth();
    this.cdp?.close();
    this.cdp = null;
    if (this.chrome) {
      stopChrome(this.chrome, this.chromeProfile);
      this.chrome = null;
      this.chromeProfile = '';
    }
    if (this.state !== DEEP_ERROR) this.state = DEEP_IDLE;
    this.#emit();
    return this.snapshot();
  }

  /** 进程退出时兜底清理。 */
  dispose() {
    this.#clearHealth();
    this.cdp?.close();
    this.cdp = null;
    const proc = this.chrome;
    this.chrome = null;
    if (proc) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // 已经退了。
      }
    }
    this.state = DEEP_IDLE;
  }
}