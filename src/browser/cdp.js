/**
 * 极简 CDP 客户端（Chrome DevTools Protocol）。
 *
 * 只需要三件事：
 *   1. 列出现有页面（`/json/list`）
 *   2. 在某个页面里导航到指定 URL（`Page.navigate`）
 *   3. 保持连接、接收事件（用来判断页面是否还活着）
 *
 * 不引第三方库：Node 24 自带全局 WebSocket，够用了。
 *
 * ## 为什么不用 Puppeteer
 *
 * 整个项目坚持零运行时依赖。Puppeteer 会带进来几十个包，还要下载它自己
 * 那份 Chromium。这里的需求就是用 HTTP 问一下页面列表 + 发几条 CDP 命令，
 * 手写比引库更可控，也更符合这个项目的风格。
 */

/** 列出现有页面。 */
export async function listTargets(port, timeoutMs = 10_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const list = await response.json();
    return Array.isArray(list) ? list : [];
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('读取浏览器页面列表超时');
    throw new Error(`读取浏览器页面列表失败：${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 打开一个新页面并导航到 url。
 *
 * 用 `/json/new?<url>` 直接建标签页，比先建空白页再 Page.navigate 少一次往返。
 * 新版 Chrome 要求这个接口用 PUT。
 */
export async function newTab(port, url, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const target = `http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`;
    let response = await fetch(target, { method: 'PUT', signal: controller.signal });
    // 老版本 Chrome 只认 GET。PUT 405 时回退。
    if (response.status === 405) {
      response = await fetch(target, { method: 'GET', signal: controller.signal });
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('打开新标签页超时');
    throw new Error(`打开新标签页失败：${err.message}`);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 一条 CDP 连接，带命令调用与事件订阅。
 */
export class CdpConnection {
  /**
   * @param {string} wsUrl 形如 ws://127.0.0.1:xxxx/devtools/page/ABC
   */
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
  }

  /** 建立连接。 */
  connect(timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* 已经关了 */ }
        reject(new Error('连接浏览器调试端点超时'));
      }, timeoutMs);

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };

      ws.onmessage = (event) => {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        // 有 id = 命令响应；无 id = 事件。
        if (message.id !== undefined) {
          const entry = this.pending.get(message.id);
          if (!entry) return;
          this.pending.delete(message.id);
          if (message.error) entry.reject(new Error(message.error.message || 'CDP 命令失败'));
          else entry.resolve(message.result ?? {});
          return;
        }
        const list = this.handlers.get(message.method);
        if (list) {
          for (const handler of list) {
            try {
              handler(message.params ?? {});
            } catch {
              // 回调里的异常不能影响读循环。
            }
          }
        }
      };

      ws.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error('连接浏览器调试端点失败'));
      };

      ws.onclose = () => {
        this.closed = true;
        for (const [, entry] of this.pending) {
          entry.reject(new Error('连接已关闭'));
        }
        this.pending.clear();
      };
    });
  }

  /** 发一条命令。 */
  call(method, params = {}, timeoutMs = 20_000) {
    if (this.closed || !this.ws) {
      return Promise.reject(new Error('CDP 连接不可用'));
    }
    this.nextId += 1;
    const id = this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 命令 ${method} 超时`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`发送 CDP 命令失败：${err.message}`));
      }
    });
  }

  /** 订阅事件。返回取消订阅函数。 */
  on(method, handler) {
    if (!this.handlers.has(method)) this.handlers.set(method, new Set());
    this.handlers.get(method).add(handler);
    return () => {
      this.handlers.get(method)?.delete(handler);
    };
  }

  /** 关闭。 */
  close() {
    this.closed = true;
    try {
      this.ws?.close();
    } catch {
      // 已经关了。
    }
    this.ws = null;
  }
}