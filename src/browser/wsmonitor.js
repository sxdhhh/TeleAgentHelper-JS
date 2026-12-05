/**
 * 注入到页面里的 WebSocket 监控脚本。
 *
 * ## 为什么需要它
 *
 * 只检查「页面还活着」（`Runtime.evaluate('1+1')`）是不够的：
 * token 过期后官方前端会静默断开 Clink 连接，页面却照常显示，
 * 于是保活已经失效但检测不出来 —— 这正是「面板显示正常、云电脑却关机」
 * 那一类事故的翻版。
 *
 * 所以要在页面加载**之前**注入这段脚本，劫持 `WebSocket` 构造器，
 * 把每条连接的地址与 readyState 记录到 `window.__teleagentWs`。
 * 健康检查读这份记录，就能知道「Clink 到底连没连上」。
 *
 * ## 为什么用 addScriptToEvaluateOnNewDocument
 *
 * 页面可能在导航后立即建连，如果等页面加载完再注入就漏了。
 * CDP 的这个命令保证脚本在该页面任何 JS 之前执行。
 */

/**
 * 返回一段可直接执行的 JS 源码字符串。
 *
 * 注意：这段代码运行在**页面**上下文，不是 Node，所以只能用浏览器 API。
 */
export function wsMonitorSource() {
  return `
(function () {
  if (window.__teleagentWs) return;      // 已注入，避免重复劫持

  var OPEN = 1;
  var records = [];
  var origWS = window.WebSocket;

  function isClink(url) {
    // 只关心 Clink 那条长连接，其它（埋点、心跳包）不记。
    return typeof url === 'string' && url.indexOf('clinkProxy') !== -1;
  }

  function snapshot() {
    var out = [];
    for (var i = 0; i < records.length; i++) {
      var r = records[i];
      out.push({
        url: r.url,
        // readyState 实时读：连接对象的属性会变。
        state: r.ws ? r.ws.readyState : r.state,
        opened: r.opened,
        closed: r.closed,
        error: r.error,
        // 最近一次收发时间，用来判断「连着但已经僵死」。
        lastAt: r.lastAt
      });
    }
    return out;
  }

  window.__teleagentWs = {
    snapshot: snapshot,
    // 供健康检查做判断：有至少一条处于 OPEN 的 Clink 连接。
    clinkOpen: function () {
      var s = snapshot();
      for (var i = 0; i < s.length; i++) {
        if (s[i].state === OPEN) return true;
      }
      return false;
    },
    reset: function () { records.length = 0; }
  };

  function Patched(url, protocols) {
    var ws = arguments.length > 1
      ? new origWS(url, protocols)
      : new origWS(url);

    if (isClink(String(url))) {
      var rec = {
        url: String(url),
        ws: ws,
        state: ws.readyState,
        opened: false,
        closed: false,
        error: '',
        lastAt: Date.now()
      };
      records.push(rec);

      // 记录事件，便于诊断「为什么断了」。
      try {
        ws.addEventListener('open', function () {
          rec.opened = true;
          rec.lastAt = Date.now();
        });
        ws.addEventListener('close', function (ev) {
          rec.closed = true;
          rec.lastAt = Date.now();
          rec.error = 'closed code=' + (ev && ev.code);
        });
        ws.addEventListener('error', function () {
          rec.error = 'error';
          rec.lastAt = Date.now();
        });
        ws.addEventListener('message', function () {
          // 心跳有来有往，收到消息说明连接是活的。
          rec.lastAt = Date.now();
        });
      } catch (e) {
        // 老浏览器可能不支持 addEventListener on ws，忽略。
      }
    }
    return ws;
  }

  // 继承原型，避免破坏 instanceof 与常量。
  Patched.prototype = origWS.prototype;
  Patched.CONNECTING = origWS.CONNECTING;
  Patched.OPEN = origWS.OPEN;
  Patched.CLOSING = origWS.CLOSING;
  Patched.CLOSED = origWS.CLOSED;

  try {
    window.WebSocket = Patched;
  } catch (e) {
    // 某些环境 WebSocket 不可写，退化成只靠页面存活判断。
  }
})();
`;
}

/**
 * 在页面里求值时用的表达式：读取 Clink 连接是否 OPEN。
 *
 * 用 IIFE + try 包住，页面异常时返回 false 而不是抛。
 */
export const CLINK_STATE_EXPRESSION = `
(function () {
  try {
    if (!window.__teleagentWs) return JSON.stringify({ injected: false, open: false, count: 0 });
    var s = window.__teleagentWs.snapshot();
    var open = false;
    for (var i = 0; i < s.length; i++) if (s[i].state === 1) open = true;
    return JSON.stringify({ injected: true, open: open, count: s.length, list: s });
  } catch (e) {
    return JSON.stringify({ injected: false, open: false, count: 0, error: String(e) });
  }
})()
`;