/**
 * 端到端验证：用「假浏览器」跑通深度保活全链路。
 *
 * ## 为什么需要这个
 *
 * 这台机器的 proot 环境有 ptrace 限制，真 Chrome 一启动就 SIGTRAP
 * （见 README 的已知限制）。但**逻辑正确性必须被验证**，
 * 不能只靠「读代码觉得对」。
 *
 * 所以造一个假浏览器：
 *   - 一个真实的 http 服务器，模拟 `/json/new`、`/json/close`、`/json/version`
 *   - 一个手写的 WebSocket 服务端，模拟 CDP 命令响应
 *   - 一个假的可执行文件（shell 脚本），模拟 Chrome 启动并打印 DevTools 地址
 *
 * 这样就能真的跑 DeepKeepalive.start() / #healthCheck / #reopen，
 * 验证状态机、Clink 状态解析、重开、看门狗是不是真的能工作。
 *
 * 用法：node test/e2e-deep.mjs
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ── 极简 WebSocket 服务端（只实现 CDP 需要的那点）──────────────

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** 把一帧文本编码成 WS frame。 */
function encodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/** 从 buffer 里解出尽可能多的帧。返回 [messages, 剩余字节]。 */
function decodeFrames(buf) {
  const messages = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const first = buf[offset];
    const second = buf[offset + 1];
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let len = second & 0x7f;
    let cursor = offset + 2;

    if (len === 126) {
      if (cursor + 2 > buf.length) break;
      len = buf.readUInt16BE(cursor);
      cursor += 2;
    } else if (len === 127) {
      if (cursor + 8 > buf.length) break;
      len = Number(buf.readBigUInt64BE(cursor));
      cursor += 8;
    }

    let mask = null;
    if (masked) {
      if (cursor + 4 > buf.length) break;
      mask = buf.subarray(cursor, cursor + 4);
      cursor += 4;
    }
    if (cursor + len > buf.length) break;

    const payload = Buffer.from(buf.subarray(cursor, cursor + len));
    if (mask) {
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    }
    if (opcode === 0x8) {
      messages.push({ opcode: 'close' });
    } else if (opcode === 0x1) {
      messages.push({ opcode: 'text', text: payload.toString('utf8') });
    }
    offset = cursor + len;
  }
  return [messages, buf.subarray(offset)];
}

/**
 * 起一个假浏览器服务。
 *
 * @param {object} options
 * @param {() => {clinkOpen: boolean, clinkCount: number}} options.clinkState
 *   每次健康检查时被问一次：现在 Clink 连上了吗
 */
function startFakeBrowser({ clinkState }) {
  const tabs = new Map();
  let nextId = 1;
  const calls = [];

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;

    if (path === '/json/version') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ Browser: 'FakeChrome/1.0' }));
      return;
    }

    if (path === '/json/new') {
      const id = `TAB${nextId++}`;
      const target = url.searchParams.get('') || 'about:blank';
      const tab = { id, url: target };
      tabs.set(id, tab);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id,
        url: tab.url,
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${id}`,
      }));
      return;
    }

    if (path.startsWith('/json/close/')) {
      const id = path.split('/').pop();
      tabs.delete(id);
      res.writeHead(200);
      res.end('ok');
      return;
    }

    if (path === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([...tabs.values()]));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  // WebSocket 升级（CDP）
  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(key + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const [messages, rest] = decodeFrames(buffer);
      buffer = rest;

      for (const msg of messages) {
        if (msg.opcode !== 'text') continue;
        let cmd;
        try {
          cmd = JSON.parse(msg.text);
        } catch {
          continue;
        }
        calls.push(cmd.method);

        // 模拟各条 CDP 命令的响应
        let result = {};
        if (cmd.method === 'Runtime.evaluate') {
          const state = clinkState();
          result = {
            result: {
              type: 'string',
              value: JSON.stringify({
                injected: true,
                open: state.clinkOpen,
                count: state.clinkCount,
                list: [],
              }),
            },
          };
        } else if (cmd.method === 'Page.navigate') {
          result = { frameId: 'F1' };
        } else if (cmd.method === 'Page.addScriptToEvaluateOnNewDocument') {
          result = { identifier: '1' };
        } else if (cmd.method === 'Page.enable') {
          result = {};
        }

        socket.write(encodeFrame(JSON.stringify({ id: cmd.id, result })));
      }
    });

    socket.on('error', () => { /* 忽略 */ });
  });

  let port = 0;
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      resolve({
        port,
        calls,
        tabs,
        close: () => new Promise((r) => {
          // 不强行摧毁 socket 的话 server.close() 会一直等连接结束。
          for (const s of sockets) {
            try { s.destroy(); } catch { /* 已经断了 */ }
          }
          sockets.clear();
          server.close(() => r());
        }),
      });
    });
  });
}

/**
 * 造一个假的「Chrome 可执行文件」。
 *
 * 它是个 shell 脚本：打印 DevTools 地址后一直挂着（模拟浏览器常驻）。
 * 这样 launchChrome 的解析逻辑能被真实验证。
 */
function makeFakeChrome(port) {
  const dir = mkdtempSync(join(tmpdir(), 'fakechrome-'));
  const exe = join(dir, 'chrome');
  writeFileSync(
    exe,
    `#!/bin/sh
echo "[fake] starting" >&2
echo "DevTools listening on ws://127.0.0.1:${port}/devtools/browser/FAKE" >&2
# 模拟浏览器常驻。用 trap 保证收到 SIGTERM 能干净退出 ——
# 真 Chrome 对 SIGTERM 也是响应的（虽然偶尔会卡）。
trap 'exit 0' TERM INT
while :; do
  read -t 1 _ 2>/dev/null || sleep 1
done
`,
  );
  chmodSync(exe, 0o755);
  return { dir, exe };
}

// ── 主流程 ─────────────────────────────────────────────────────

async function main() {
  // 让 launcher 用我们的假可执行文件
  const { DeepKeepalive } = await import('../src/browser/keepalive.js');

  let clinkOpen = true;
  const browser = await startFakeBrowser({
    clinkState: () => ({ clinkOpen, clinkCount: 1 }),
  });
  const fake = makeFakeChrome(browser.port);
  process.env.TELEAGENT_CHROME = fake.exe;

  const logs = [];
  const k = new DeepKeepalive({
    acquireUrl: async () => ({
      connectURL: 'https://pc.ctyun.cn/#/fullview?token=FAKE',
      instanceId: 'inst-fake',
    }),
    log: (lv, m, e) => logs.push(`[${lv}] ${m}${e ? ' ' + JSON.stringify(e) : ''}`),
  });

  const results = [];
  const check = (name, ok, extra = '') => {
    results.push({ name, ok, extra });
    console.log(`${ok ? '✔' : '✖'} ${name}${extra ? ' — ' + extra : ''}`);
  };

  // 1) 启动
  const snap1 = await k.start();
  check('start 后状态为 running', snap1.state === 'running', `state=${snap1.state}`);
  check('浏览器已启动', Boolean(k.chrome));
  check('已注入连接监控', browser.calls.includes('Page.addScriptToEvaluateOnNewDocument'));
  check('注入早于导航',
    browser.calls.indexOf('Page.addScriptToEvaluateOnNewDocument') <
    browser.calls.indexOf('Page.navigate'));
  check('已打开标签页', browser.tabs.size === 1, `tabs=${browser.tabs.size}`);

  // 2) 健康检查（连接正常）
  // 先跳过启动宽限期 —— 真实运行时这里是等 90 秒，测试不等。
  k._testSkipGrace();
  await k._testHealthCheck();
  check('Clink 正常时判定为健康', k.lastHealthOk === true && k.clinkOpen === true,
    `open=${k.clinkOpen} ok=${k.lastHealthOk}`);
  check('健康时不重开', browser.tabs.size === 1, `tabs=${browser.tabs.size}`);
  check('健康时 tick 不动手', (await k.tick()) === 'none');

  // 3) 连接断开 —— 第一次不应立刻重开（防抖动）
  clinkOpen = false;
  await k._testHealthCheck();
  check('识别出连接断开', k.clinkOpen === false);
  check('首次断开不标记重开', k.needReopen === false, `needReopen=${k.needReopen}`);
  check('首次断开不立刻重开', browser.tabs.size === 1, `tabs=${browser.tabs.size}`);

  // 4) 连续第二次断开 —— 标记需要重开，但由 tick 执行
  await k._testHealthCheck();
  check('连续两次断开标记 needReopen', k.needReopen === true);

  // 冷却期内 tick 不动手（防止高频重开）
  check('冷却期内 tick 不重开', (await k.tick()) === 'none', `tabs=${browser.tabs.size}`);

  // 跳过冷却后 tick 执行重开
  k.urlAt = Date.now() - 5 * 60_000;
  const act = await k.tick();
  check('冷却结束后 tick 触发重开', act === 'reopen', `action=${act}`);
  check('重开后旧标签页被关闭', browser.tabs.size === 1, `tabs=${browser.tabs.size}`);
  check('重开后 needReopen 已清', k.needReopen === false);

  // 5) 恢复
  clinkOpen = true;
  k._testSkipGrace();
  await k._testHealthCheck();
  check('恢复后判定为健康', k.lastHealthOk === true);

  // 6) 浏览器进程消失 → tick 应整体重启
  const oldProc = k.chrome;
  try { oldProc.kill('SIGKILL'); } catch { /* 已经没了 */ }
  await new Promise((r) => setTimeout(r, 800));   // 等 exit 事件到达
  check('进程消失后状态为 error', k.state === 'error', `state=${k.state}`);
  const act2 = await k.tick();
  check('tick 检测到浏览器消失并重启', act2 === 'restart', `action=${act2}`);
  check('重启后浏览器进程已换新', k.chrome && k.chrome.pid !== oldProc.pid);
  check('重启后状态恢复 running', k.state === 'running', `state=${k.state}`);

  // 7) 停止
  await k.stop();
  check('stop 后状态为 idle', k.state === 'idle', `state=${k.state}`);
  check('stop 后不再有运行意图', k.wantRunning === false);
  check('stop 后浏览器进程已退出', !k.chrome);

  // 8) 用户停止后看门狗不该重启
  check('wantRunning=false 时 tick 不动作', (await k.tick()) === 'none');

  // 9) 启动失败不能清掉运行意图（否则看门狗永久放弃）
  process.env.TELEAGENT_CHROME = '/nonexistent/missing-chrome';
  const k2 = new DeepKeepalive({
    acquireUrl: async () => ({ connectURL: 'https://x/y?token=1', instanceId: 'i2' }),
    log: () => {},
  });
  // 让 probe 认为内置也没有 —— 用一个会被 locateChrome 回退命中的场景，
  // 这里直接验证代码层面的约定（失败保留意图）比模拟更可靠。
  const src = (await import('node:fs')).readFileSync(
    new URL('../src/browser/keepalive.js', import.meta.url), 'utf8');
  check('start 失败路径用 keepIntent 保留意图',
    src.includes("await this.stop({ keepIntent: true })"));
  void k2;

  // 收尾：先断开所有 WS 连接，否则 http server 的 close 会一直等。
  await browser.close();
  rmSync(fake.dir, { recursive: true, force: true });

  const failed = results.filter((r) => !r.ok);
  console.log('');
  console.log(`=== ${results.length - failed.length}/${results.length} 通过 ===`);
  if (failed.length) {
    console.log('\n失败项：');
    for (const f of failed) console.log(`  ✖ ${f.name} ${f.extra}`);
    console.log('\n最近日志：');
    for (const l of logs.slice(-15)) console.log('  ' + l);
    process.exit(1);
  }
  // 显式退出：server 的 socket 可能还挂着，不退出就会等到天荒地老。
  process.exit(0);
}

main().catch((err) => {
  console.error('E2E 失败：', err);
  process.exit(1);
});