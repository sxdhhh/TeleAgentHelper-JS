/**
 * 极简 HTTP 服务端：零依赖，只用 node:http。
 *
 * ## 为什么不用 Express
 *
 * 整个项目坚持零运行时依赖（Node 原生 fetch/crypto/zlib 已够）。
 * 这里的路由需求很小：一组 JSON API + 一个 SSE + 静态面板，
 * 手写路由比引入框架更可控，也避免用户 `npm install` 失败。
 *
 * ## 安全模型
 *
 * 服务默认只监听 127.0.0.1。要远程访问必须显式：
 *   - `--host 0.0.0.0`
 *   - 并提供 `--token`（否则拒绝启动）
 *
 * 这是刻意的：这个服务持有账号会话（bearer token），裸暴露到公网
 * 等于把账号送人。要求 token 是最后一道闸。
 */

import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const WEB_ROOT = join(HERE, 'web');

/** MIME 表（只覆盖面板用到的类型）。 */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
};

/**
 * 读 JSON 请求体，带上限。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [limit]
 */
export async function readJsonBody(req, limit = 1 << 20) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) {
      throw Object.assign(new Error('请求体过大'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('请求体不是合法 JSON'), { statusCode: 400 });
  }
}

/** 发送 JSON。 */
export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload ?? null);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/** 发送错误。 */
export function sendError(res, status, message, extra = {}) {
  sendJson(res, status, { ok: false, error: message, ...extra });
}

/** 常量时间比较 token，避免逐字符泄露长度信息。 */
export function tokenEquals(a, b) {
  const bufA = Buffer.from(String(a ?? ''));
  const bufB = Buffer.from(String(b ?? ''));
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * 从请求里取 token：优先 Authorization: Bearer，其次 ?token=。
 *
 * 为什么允许 query 参数：SSE（EventSource）不能自定义请求头，
 * 面板的实时通道只能靠 query 带 token。
 */
export function extractToken(req, url) {
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const fromQuery = url.searchParams.get('token');
  return fromQuery ? fromQuery.trim() : '';
}

/** SSE 连接集合。 */
export class EventHub {
  constructor() {
    /** @type {Set<import('node:http').ServerResponse>} */
    this.clients = new Set();
    this.heartbeat = null;
  }

  /** 接入一个 SSE 客户端。 */
  attach(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // 关掉 nginx 之类的缓冲，否则事件会被攒着不发。
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    this.clients.add(res);

    // 定期发注释行，防止中间设备把空闲连接掐掉。
    if (!this.heartbeat) {
      this.heartbeat = setInterval(() => {
        for (const client of this.clients) {
          try {
            client.write(': ping\n\n');
          } catch {
            this.clients.delete(client);
          }
        }
      }, 25_000);
      // 别让心跳把进程吊住。
      this.heartbeat.unref?.();
    }

    const cleanup = () => {
      this.clients.delete(res);
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
  }

  /** 广播一个事件。 */
  broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.clients) {
      try {
        client.write(payload);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  /** 关闭所有连接。 */
  close() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    for (const client of this.clients) {
      try {
        client.end();
      } catch {
        // 已经断了就算了。
      }
    }
    this.clients.clear();
  }

  get size() {
    return this.clients.size;
  }
}

/**
 * 静态文件服务（面板）。
 *
 * ## 目录穿越防护
 *
 * 注意：`new URL()` 在解析时**已经**把 `..` 规范化掉了（`/../x` 会变成 `/x`），
 * 所以「检查 pathname 里有没有 `..`」这一步实际上永远不会命中 ——
 * 之前那版就是这么写的，等于防护没生效，只是碰巧因为规范化后找不到文件而返回 404。
 *
 * 真正的防护是**路径前缀校验**：把请求路径 join 到 WEB_ROOT 后，
 * 必须仍然以 WEB_ROOT 开头。这一条不依赖 URL 解析行为，是可靠的。
 *
 * 另外显式拒绝 NUL 字节 —— 某些文件系统 API 会在 NUL 处截断，
 * 可能绕过前缀检查。
 */
export function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;

  // NUL 字节：文件系统会在它处截断，必须显式拒绝。
  if (rel.includes('\0')) {
    sendError(res, 400, '非法路径');
    return true;
  }

  const resolved = normalize(join(WEB_ROOT, rel));

  // 核心防护：解析后的绝对路径必须仍在 WEB_ROOT 内。
  // 用 `WEB_ROOT + sep` 而不是 `WEB_ROOT`，避免 `/web-evil` 这种前缀误判。
  if (resolved !== WEB_ROOT && !resolved.startsWith(WEB_ROOT + sep)) {
    sendError(res, 400, '非法路径');
    return true;
  }

  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    return false;
  }

  const type = MIME[extname(resolved).toLowerCase()] || 'application/octet-stream';
  const body = readFileSync(resolved);
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
  return true;
}

/**
 * 创建 HTTP 服务。
 *
 * @param {object} options
 * @param {(req, res, url) => Promise<boolean>} options.handler 业务路由；返回 true 表示已处理
 * @param {string} [options.token] 访问令牌；空表示不校验（仅限本地）
 * @param {(level: string, message: string, extra?: object) => void} [options.log]
 */
export function createHttpServer({ handler, auth = null, token = '', log = () => {} }) {
  const hub = new EventHub();

  /** 判断这次请求是否已通过鉴权。 */
  const authorize = (req, url) => {
    // 显式给了 --token 时，脚本通道继续用 token（自动化要稳定凭据）。
    if (token && tokenEquals(extractToken(req, url), token)) return { ok: true, via: 'token' };
    // 面板通道：会话 token。
    if (auth) {
      const provided = extractToken(req, url);
      if (auth.check(provided)) return { ok: true, via: 'session' };
    }
    // 没配任何鉴权（仅本机模式）。
    if (!token && !auth) return { ok: true, via: 'none' };
    return { ok: false };
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    // 面板与静态资源不需要鉴权（里面没有敏感数据，数据全走 API）。
    // 但 API 与 SSE 必须校验。
    const isApi = url.pathname.startsWith('/api/');
    const isEvents = url.pathname === '/events';
    // 登录接口本身不能要求已登录，否则没法登录。
    const isPublicApi =
      url.pathname === '/api/auth/login' ||
      url.pathname === '/api/auth/status' ||
      url.pathname === '/api/info';

    if ((isApi || isEvents) && !isPublicApi) {
      if (!authorize(req, url).ok) {
        sendError(res, 401, '未登录或登录已过期');
        return;
      }
    }

    if (isEvents) {
      hub.attach(req, res);
      return;
    }

    try {
      const handled = await handler(req, res, url, hub);
      if (handled) return;
    } catch (err) {
      const status = err?.statusCode || 500;
      log('error', '请求处理失败', { path: url.pathname, error: err.message });
      if (!res.headersSent) sendError(res, status, err.message || '服务器内部错误');
      return;
    }

    // 兜底：静态文件
    if (serveStatic(req, res, url.pathname)) return;

    sendError(res, 404, `未找到: ${url.pathname}`);
  });

  // SSE 是长连接，不能让 Node 的默认超时把它切断。
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;

  return { server, hub };
}

export { WEB_ROOT };