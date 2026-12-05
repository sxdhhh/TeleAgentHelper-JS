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
import { CLINK_STATE_EXPRESSION, wsMonitorSource } from './wsmonitor.js';

/** 会话状态。 */
export const DEEP_IDLE = 'idle';
export const DEEP_STARTING = 'starting';
export const DEEP_RUNNING = 'running';
export const DEEP_ERROR = 'error';

/** 多久做一次健康检查。 */
const HEALTH_INTERVAL_MS = 60_000;

/** token 提前多久换新（桌面 token 通常有效期不长）。 */
const TOKEN_REFRESH_MS = 40 * 60_000;

/**
 * 打开页面后的宽限期。
 *
 * 这段时间内不做健康检查：页面还在加载，CDP 可能连不上、
 * Clink 也还没建连。不设宽限的话，刚启动就会被自己判成失效，
 * 然后重开 —— 重开后又立刻判失效，形成死循环。
 */
const GRACE_MS = 90_000;

/**
 * 两次重开之间至少间隔多久。
 *
 * 没有冷却的话可能出现「重开 → 立刻又判失效 → 再重开」的高频循环：
 * 每次重开都要取一次 connect 接口、建一个标签页、加载整个前端，
 * 循环起来既打服务端也吃内存。
 */
const REOPEN_COOLDOWN_MS = 3 * 60_000;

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
    /** Clink 长连接是否 OPEN（健康检查的权威信号）。 */
    this.clinkOpen = false;
    /** 页面上观测到的 Clink 连接条数。 */
    this.clinkCount = 0;
    /** 连续健康检查失败次数（用于避免网络抖动导致频繁重开）。 */
    this.healthFailures = 0;
    /**
     * 「用户希望它跑着吗」。
     *
     * 看门狗据此决定要不要重启：用户点了停止就是 false，
     * 不能自己又拉起来 —— 否则用户永远停不掉。
     * 崩溃/出错导致的退出不算用户意图，这个标志保持 true。
     */
    this.wantRunning = false;
    /**
     * 浏览器进程代际号。
     *
     * 每次启动自增。exit 回调里比对，用来忽略「上一个进程」的
     * 退出事件 —— 重启时旧进程的退出是异步到达的，不区分会把
     * 新会话误判成已崩溃。
     */
    this.generation = 0;
    /**
     * 健康检查判定需要重开时置位，由看门狗执行。
     *
     * 不在健康检查里同步重开：那要取新 URL、建标签页、加载页面，
     * 可能十几秒，会把下一轮检查堵住。
     */
    this.needReopen = false;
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
      /** Clink 长连接是否 OPEN —— 面板上「真的在保活」的判据。 */
      clinkOpen: this.clinkOpen,
      /** 页面上观测到的 Clink 连接条数。 */
      clinkCount: this.clinkCount,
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
    // 用户意图是「要它跑」。崩溃重启走的也是这条路，所以置 true 是对的。
    this.wantRunning = true;

    if (this.state === DEEP_RUNNING || this.state === DEEP_STARTING) {
      await this.stop({ keepIntent: true });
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
    // 上一轮的连接状态必须清掉，否则面板会显示「连接正常」
    // 但其实这一轮还没连上 —— 又是一个假绿。
    this.clinkOpen = false;
    this.clinkCount = 0;
    this.healthFailures = 0;
    this.lastHealthOk = false;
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
    //
    // 必须绑定代际号：重启时旧进程的 exit 事件是异步到达的，
    // 不区分的话它会把**新**会话的状态改成 error，看起来像
    // 「刚启动就崩了」，实际是新浏览器活得好好的。
    const generation = ++this.generation;
    this.chrome.once('exit', (code, signal) => {
      if (generation !== this.generation) return;   // 旧进程，忽略
      if (this.state === DEEP_IDLE) return;
      this.state = DEEP_ERROR;
      this.error = `浏览器进程退出（${signal || `code ${code}`}）`;
      this.chrome = null;
      this.chromeProfile = '';
      this.clinkOpen = false;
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
      // 这里必须保留「要它跑」的意图。
      //
      // 用 stop() 会把它清成 false，于是看门狗再也不重试 ——
      // 一次偶发失败（网络抖动、云电脑正在启动中）就会让保活
      // 永久放弃。这不是我们想要的：失败应该重试，只有用户
      // 主动点停止才该放弃。
      await this.stop({ keepIntent: true });
      this.state = DEEP_ERROR;
      this.error = err.message;
      this.#emit();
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

    const port = this.#cdpPort();

    // 先建一个空白页并连上 CDP，注入监控脚本后再导航。
    //
    // 顺序很重要：如果先 newTab(url) 再注入，页面可能已经建好 Clink
    // 连接，劫持就漏了 —— 那样健康检查永远看不到真实状态。
    const tab = await newTab(port, 'about:blank');
    this.navigations += 1;

    if (!tab?.webSocketDebuggerUrl) {
      throw new Error('浏览器没有返回可用的调试端点');
    }
    // 记下标签页 id，重开时要先关掉它，避免标签页越积越多。
    this.tabId = String(tab.id || '');

    this.cdp?.close();
    const conn = new CdpConnection(tab.webSocketDebuggerUrl);
    await conn.connect();
    this.cdp = conn;

    // 页面崩溃要能感知并重开。
    conn.on('Inspector.targetCrashed', () => {
      this.log('warn', '页面崩溃，准备重开');
      this.#reopen().catch((err) => {
        this.log('error', '重开页面失败', { error: err.message });
      });
    });

    // 注入 WebSocket 监控：必须在页面任何 JS 之前执行。
    try {
      await conn.call('Page.enable', {});
      await conn.call('Page.addScriptToEvaluateOnNewDocument', {
        source: wsMonitorSource(),
      });
    } catch (err) {
      // 注入失败不阻断保活本身，只是健康检查退化成「只看页面存活」。
      this.log('warn', '注入连接监控失败（健康检查将退化）', { error: err.message });
    }

    // 现在导航到真正的桌面页。
    await conn.call('Page.navigate', { url });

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
      // 关掉旧标签页再开新的。不关的话每次重开都多一个标签页，
      // 每个标签页都跑着官方前端（含各自的 Clink 连接），
      // 几小时下来内存会被吃光。
      await this.#closeTab();
      await this.#openDesktop();
      this.healthFailures = 0;
    } catch (err) {
      this.state = DEEP_ERROR;
      this.error = `重新打开桌面失败：${err.message}`;
      this.#emit();
      throw err;
    }
  }

  /** 关掉当前标签页（如果有）。 */
  async #closeTab() {
    if (!this.tabId) return;
    try {
      await fetch(`http://127.0.0.1:${this.#cdpPort()}/json/close/${this.tabId}`, {
        method: 'GET',
      });
    } catch {
      // 关不掉也无所谓，Chrome 退出时会一起清。
    }
    this.cdp?.close();
    this.cdp = null;
    this.tabId = '';
  }

  /**
   * 健康检查。
   *
   * ## 判定顺序（从强到弱）
   *
   * 1. **Clink 连接是否 OPEN** —— 最可靠的信号。连着就说明云电脑
   *    确实收到了客户端在线，不会关机。
   * 2. **页面是否还活着** —— 连接监控没注入成功时的退化判断。
   * 3. **token 是否该换** —— 兜底，防止 token 过期后连接被服务端断开。
   *
   * 只有第 1 条为真才算健康。第 2 条为真但第 1 条为假，说明
   * 「页面在、连接断了」—— 这正是保活静默失效的典型形态，必须重开。
   */
  async #healthCheck() {
    if (this.state !== DEEP_RUNNING) return;

    // 刚打开就检查会误判：页面还在加载，CDP 可能连不上或页面还没建连。
    // 给一个宽限期，别自己把自己搅黄。
    const sinceOpen = Date.now() - this.urlAt;
    if (sinceOpen < GRACE_MS) {
      this.log('debug', '健康检查跳过（启动宽限期内）', {
        seconds: Math.round(sinceOpen / 1000),
      });
      return;
    }

    this.lastHealthAt = new Date().toISOString();

    // 1) 读 Clink 连接状态
    let clink = { injected: false, open: false, count: 0 };
    let pageAlive = false;
    try {
      if (this.cdp && !this.cdp.closed) {
        const result = await this.cdp.call(
          'Runtime.evaluate',
          { expression: CLINK_STATE_EXPRESSION, returnByValue: true },
          8000,
        );
        pageAlive = true;
        const raw = result?.result?.value;
        if (typeof raw === 'string') {
          try {
            clink = JSON.parse(raw);
          } catch {
            // 解析失败按「没注入」处理。
          }
        }
      }
    } catch {
      pageAlive = false;
    }

    this.clinkOpen = Boolean(clink.open);
    this.clinkCount = Number(clink.count || 0);
    this.lastHealthOk = pageAlive && (clink.injected ? this.clinkOpen : true);

    // 2) 判断要不要重开
    const age = Date.now() - this.urlAt;
    const tokenExpired = age > TOKEN_REFRESH_MS;

    let reason = '';
    if (!pageAlive) reason = '页面已失效';
    else if (clink.injected && !clink.open) reason = 'Clink 连接已断开';
    else if (tokenExpired) reason = '连接地址到期';

    if (reason) {
      // 连续失败计数：偶发断开（网络抖动）不该立刻重开，
      // 但连续两次都不行就必须动手，否则保活会一直失效。
      this.healthFailures = (this.healthFailures || 0) + 1;
      this.log('warn', `健康检查未通过：${reason}`, {
        failures: this.healthFailures,
        ageMinutes: Math.round(age / 60000),
        clinkCount: clink.count,
      });

      if (this.healthFailures >= 2 || !pageAlive) {
        // 重开放到下一轮，不要在这里同步等待。
        //
        // 重开要取新 URL + 建标签页 + 加载页面，可能要十几秒。
        // 在这个定时器的回调里同步做，会把下一轮检查也堵住。
        // 置一个标志由看门狗处理更稳。
        this.needReopen = true;
      }
    } else {
      this.healthFailures = 0;
      this.needReopen = false;
      this.log('debug', '健康检查通过', {
        clinkOpen: this.clinkOpen,
        clinkCount: clink.count,
      });
    }

    this.#emit();
  }

  #clearHealth() {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
  }

  /**
   * 供测试直接触发一次健康检查。
   *
   * 私有方法 `#healthCheck` 外部调不到，而端到端验证需要在不等待
   * 60 秒定时器的情况下逐步驱动状态机。这个方法不做别的事。
   */
  async _testHealthCheck() {
    await this.#healthCheck();
    return this.snapshot();
  }

  /**
   * 让测试跳过启动宽限期（把 urlAt 往前挪）。
   *
   * 只是在测试里用：宽限期是真实需要的（防止刚启动就自我重开），
   * 但测试不想等 90 秒。
   */
  _testSkipGrace() {
    this.urlAt = Date.now() - GRACE_MS - 1000;
  }

  /**
   * 看门狗每轮调用一次：决定要不要重开页面或重启浏览器。
   *
   * 把「什么时候该动手」集中在这里，而不是散落在健康检查里 ——
   * 健康检查负责观测，这里负责执行。分开之后：
   *   - 健康检查不会因为同步重开而阻塞下一轮
   *   - 重开/重启只有一个入口，不会互相打架
   *
   * @returns {Promise<'none'|'reopen'|'restart'>} 这一轮做了什么
   */
  async tick() {
    if (!this.wantRunning) return 'none';

    // 启动中：别插一脚，等它自己走完。
    if (this.state === DEEP_STARTING) return 'none';

    // 浏览器进程没了（崩溃/被杀）：整个重启。
    if (!this.chrome) {
      this.log('warn', '浏览器已不在，重新启动');
      try {
        await this.start();
        return 'restart';
      } catch (err) {
        // 重启失败不能让 tick 抛出去：它由定时器调用，
        // 抛出去就是未处理的 rejection，会把进程带崩。
        // 状态已由 start() 置成 error，看门狗下一轮会带退避再试。
        this.log('warn', '自动重启浏览器失败，稍后重试', { error: err.message });
        return 'none';
      }
    }

    // 页面需要重开（连接断了 / token 到期 / 页面死了）。
    if (this.needReopen) {
      // 重开有冷却：避免「重开→立刻又判失效→再重开」的高频循环。
      const sinceOpen = Date.now() - this.urlAt;
      if (sinceOpen < REOPEN_COOLDOWN_MS) return 'none';
      this.log('info', '健康检查要求重开页面');
      try {
        await this.#reopen();
        this.needReopen = false;
        this.healthFailures = 0;
        return 'reopen';
      } catch (err) {
        this.log('warn', '重开页面失败，下轮再试', { error: err.message });
        return 'none';
      }
    }

    return 'none';
  }

  /**
   * 停止。
   *
   * @param {object} [options]
   * @param {boolean} [options.keepIntent] 保留「要它跑」的意图（内部重启时用）
   */
  async stop(options = {}) {
    if (!options.keepIntent) {
      // 用户主动停止：看门狗不能再把它拉起来。
      this.wantRunning = false;
    }
    this.#clearHealth();
    await this.#closeTab();
    if (this.chrome) {
      stopChrome(this.chrome, this.chromeProfile);
      this.chrome = null;
      this.chromeProfile = '';
    }
    this.clinkOpen = false;
    this.clinkCount = 0;
    this.healthFailures = 0;
    if (this.state !== DEEP_ERROR) this.state = DEEP_IDLE;
    this.#emit();
    return this.snapshot();
  }

  /** 进程退出时兜底清理。 */
  dispose() {
    // 进程都要退了，不能再让看门狗拉起新浏览器。
    this.wantRunning = false;
    this.#clearHealth();
    this.cdp?.close();
    this.cdp = null;
    this.tabId = '';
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