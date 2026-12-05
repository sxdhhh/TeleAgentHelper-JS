/**
 * 面板：内网穿透 + 一键更新。
 *
 * 单独放一个模块而不是继续往 app.js 里塞：app.js 已经 1450 行了，
 * 这两块功能自成体系（自己的状态、自己的轮询），拆开更好读。
 *
 * 通过 `initExtras({ api, toast, esc, openModal, closeModal })` 接入，
 * 由 app.js 注入依赖 —— 这样不复制一份 api 封装，401 处理也只有一处。
 */

let deps = null;

/** 本模块的状态，和 app.js 那个 state 分开。 */
const state = {
  tunnel: null,
  tunnelBusy: false,
  update: null,
  updateBusy: false,
  /** 深度保活：按账号列出的状态。 */
  deep: [],
  /** 页面重连时的计时器（更新期间服务会退出重启）。 */
  reconnectTimer: null,
};

const $ = (sel) => document.querySelector(sel);

/** 字节数转可读。 */
function mb(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 秒数转可读。 */
function dur(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${s % 60} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

/**
 * 复制到剪贴板。
 *
 * 优先用 Clipboard API；它要求安全上下文（https 或 localhost）。
 * 通过局域网 IP 用 http 访问时它不可用，所以必须有降级：
 * 临时 textarea + execCommand('copy')，虽然旧但到处都能用。
 *
 * @returns {Promise<boolean>} 是否复制成功
 */
export async function copyText(text) {
  const value = String(text ?? '');
  if (!value) return false;

  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // 落到下面的降级方案。
  }

  try {
    const area = document.createElement('textarea');
    area.value = value;
    // 放在视口外，避免页面跳动；不能用 display:none，那样无法选中。
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

// ── 隧道 ──────────────────────────────────────────────────────

const TUNNEL_STATE_TEXT = {
  idle: '未启动',
  starting: '启动中…',
  running: '运行中',
  error: '出错',
  disabled: '不可用',
};

/** 渲染隧道卡片。 */
function renderTunnel() {
  const box = $('#tunnelPanel');
  if (!box) return;

  const t = state.tunnel;
  if (!t) {
    box.innerHTML = '<div class="empty-mini">正在读取隧道状态…</div>';
    return;
  }

  if (!t.available) {
    // 不可用时把原因完整显示出来，而不是只给一个禁用的按钮。
    box.innerHTML = `
      <div class="tunnel-warn">
        <strong>无法启动隧道</strong>
        <pre class="hint-pre">${deps.esc(t.hint || '当前环境没有可用的 cloudflared')}</pre>
        <button data-x="refreshTunnel">重新检测</button>
      </div>`;
    return;
  }

  const running = t.state === 'running' && t.url;
  const starting = t.state === 'starting';
  const badgeClass = running ? 'on' : t.state === 'error' ? 'bad' : '';

  box.innerHTML = `
    <div class="tunnel-row">
      <span class="badge ${badgeClass}">${TUNNEL_STATE_TEXT[t.state] || t.state}</span>
      ${running ? `<span class="dim-text">已运行 ${dur(t.uptimeSeconds)}</span>` : ''}
      <span class="spacer"></span>
      <span class="dim-text">cloudflared ${deps.esc(t.version || '')} · ${deps.esc(t.binarySource || '')}</span>
    </div>

    ${
      running
        ? `<div class="url-row">
             <input id="tunnelUrl" readonly value="${deps.esc(t.url)}">
             <button class="primary" data-x="copyTunnel">复制</button>
             <button data-x="openTunnel">打开</button>
           </div>
           <div class="dim-text">把这个地址发给别人，对方就能打开面板（仍需输入面板密码）。</div>`
        : ''
    }

    ${t.error ? `<pre class="hint-pre err-pre">${deps.esc(t.error)}</pre>` : ''}

    <div class="tunnel-row" style="margin-top:12px">
      <button class="primary" data-x="startTunnel" ${starting ? 'disabled' : ''}>
        ${starting ? '启动中…' : running ? '重启隧道' : '一键启动隧道'}
      </button>
      <button data-x="stopTunnel" ${running || starting ? '' : 'disabled'}>停止</button>
      <button data-x="startTokenTunnel">用固定域名（token）</button>
    </div>
${
      t.logs && t.logs.length ? `<details class="tunnel-logs"><summary>隧道日志（${t.logs.length} 行）</summary><pre>${deps.esc(t.logs.slice(-40).join('\n'))}</pre></details>` : ''
    }
  `;
}

// ── 深度保活（让云电脑不关机）──────────────────────────────────

const DEEP_STATE_TEXT = {
  idle: '未启动',
  starting: '启动中…',
  running: '保活中',
  error: '出错',
};

/** 渲染深度保活卡片。 */
function renderDeep() {
  const box = $('#deepPanel');
  if (!box) return;

  const list = state.deep || [];
  if (!list.length) {
    box.innerHTML = '<div class="empty-mini">还没有账号。添加并登录后，这里会显示深度保活状态。</div>';
    return;
  }

  box.innerHTML = list
    .map((item) => {
      const d = item.deep;
      if (!d) {
        return `<div class="deep-row">
          <span class="badge">${deps.esc(item.label)}</span>
          <span class="dim-text">深度保活未初始化</span>
        </div>`;
      }
      const running = d.state === 'running';
      // 「真在保活」= 浏览器活着 **且** Clink 长连接是 OPEN。
      // 只看 state==='running' 会重演「面板正常但云电脑关机」那个事故。
      const reallyWorking = running && d.clinkOpen;
      const badge = reallyWorking ? 'on' : running ? 'warn-badge' : d.state === 'error' ? 'bad' : '';
      const uptime = running ? `已运行 ${dur(d.uptimeSeconds)}` : '';
      const linkText = running
        ? d.clinkOpen
          ? `连接正常${d.clinkCount ? `（${d.clinkCount} 条）` : ''}`
          : '连接已断开，正在重连'
        : '';
      return `<div class="deep-row">
        <span class="badge ${badge}">${DEEP_STATE_TEXT[d.state] || d.state}</span>
        <span class="dim-text">${deps.esc(item.label)}</span>
        <span class="dim-text">${uptime}</span>
        <span class="dim-text">${linkText}</span>
        <span class="spacer"></span>
        <button data-x="deepStart" data-id="${deps.esc(item.id)}">启动</button>
        <button data-x="deepStop" data-id="${deps.esc(item.id)}" ${running ? '' : 'disabled'}>停止</button>
      </div>
      ${
        d.error
          ? `<pre class="hint-pre err-pre">${deps.esc(d.error)}</pre>`
          : ''
      }`;
    })
    .join('');

  // 一行总体说明，避免用户误以为「保活中」等于面板可远程访问。
  //
  // 注意用 innerHTML += 而不是 insertAdjacentHTML：这个函数每 30 秒
  // 被调一次，用 append 会让说明行越积越多。
  box.innerHTML +=
    '<div class="dim-text" style="margin-top:8px">' +
    '深度保活用内置浏览器打开云电脑桌面，让官方客户端自己维持连接。' +
    '这才是「云电脑不关机」的关键 —— 普通心跳只续约会话。</div>';
}

/** 拉深度保活状态。 */
async function refreshDeep({ silent = false } = {}) {
  try {
    const data = await deps.api('/api/deep');
    state.deep = data.accounts || [];
    renderDeep();
  } catch (err) {
    if (!silent) deps.toast(err.message, 'err');
  }
}

/** 启停单个账号的深度保活。 */
async function toggleDeep(id, action) {
  // 写死两个路径而不是 `/api/deep/${action}`：契约测试要能静态扫到
  // 前端确实调用了 /api/deep/start 和 /api/deep/stop。
  const path = action === 'start' ? '/api/deep/start' : '/api/deep/stop';
  try {
    await deps.api(path, {
      method: 'POST',
      body: JSON.stringify({ id }),
    });
    deps.toast(action === 'start' ? '深度保活已启动' : '深度保活已停止', 'ok');
  } catch (err) {
    deps.toast(err.message, 'err');
  }
  await refreshDeep({ silent: true });
}
/** 拉隧道状态。 */
async function refreshTunnel({ silent = false } = {}) {
  try {
    state.tunnel = await deps.api('/api/tunnel');
    renderTunnel();
  } catch (err) {
    if (!silent) deps.toast(err.message, 'err');
  }
}

/** 启动隧道（quick）。 */
async function startTunnel() {
  if (state.tunnelBusy) return;
  state.tunnelBusy = true;
  try {
    deps.toast('正在启动隧道，通常需要 5~15 秒…');
    await deps.api('/api/tunnel/start', { method: 'POST', body: JSON.stringify({ mode: 'quick' }) });
    await refreshTunnel({ silent: true });
  } catch (err) {
    deps.toast(err.message, 'err');
    await refreshTunnel({ silent: true });
  } finally {
    state.tunnelBusy = false;
  }
}

/** 用命名隧道 token 启动。 */
function startTokenTunnel() {
  deps.openModal(`
    <h2>用固定域名启动隧道</h2>
    <p class="hint">在 Cloudflare Zero Trust → Networks → Tunnels 里创建隧道，复制它给出的 token。域名由那边绑定，重启后不变。</p>
    <div class="field">
      <label>隧道 token</label>
      <input id="tnToken" placeholder="eyJhIjoi..." autocomplete="off">
      <div class="help">token 只存在服务端内存里，不落盘、不写日志。</div>
    </div>
    <div class="modal-actions">
      <button data-close>取消</button>
      <button class="primary" id="tnGo">启动</button>
    </div>
  `);

  $('#tnGo').addEventListener('click', async () => {
    const token = $('#tnToken').value.trim();
    if (!token) return deps.toast('请填入 token', 'err');
    const button = $('#tnGo');
    button.disabled = true;
    button.textContent = '启动中…';
    try {
      await deps.api('/api/tunnel/start', {
        method: 'POST',
        body: JSON.stringify({ mode: 'token', token }),
      });
      deps.closeModal();
      deps.toast('隧道已启动', 'ok');
      await refreshTunnel({ silent: true });
    } catch (err) {
      deps.toast(err.message, 'err');
      button.disabled = false;
      button.textContent = '启动';
    }
  });
}

/** 停止隧道。 */
async function stopTunnel() {
  try {
    await deps.api('/api/tunnel/stop', { method: 'POST' });
    deps.toast('隧道已停止', 'ok');
    await refreshTunnel({ silent: true });
  } catch (err) {
    deps.toast(err.message, 'err');
  }
}

/** 复制隧道地址。 */
async function copyTunnel() {
  const url = state.tunnel?.url || '';
  if (!url) return;
  const ok = await copyText(url);
  if (ok) {
    deps.toast(`已复制：${url}`, 'ok');
  } else {
    // 复制失败时把地址选中，让用户自己按 Ctrl+C，而不是干瞪眼。
    const input = $('#tunnelUrl');
    if (input) {
      input.focus();
      input.select();
    }
    deps.toast('自动复制被浏览器拦了，地址已选中，请按 Ctrl+C', 'err');
  }
}

// ── 更新 ──────────────────────────────────────────────────────

/** 渲染更新卡片。 */
function renderUpdate() {
  const box = $('#updatePanel');
  if (!box) return;

  const u = state.update;
  if (!u) {
    box.innerHTML = '<div class="empty-mini">点击「检查更新」获取最新版本。</div>';
    return;
  }

  if (u.error) {
    box.innerHTML = `
      <div class="tunnel-warn">
        <strong>检查更新失败</strong>
        <pre class="hint-pre err-pre">${deps.esc(u.error)}</pre>
        <button data-x="checkUpdate">重试</button>
      </div>`;
    return;
  }

  const latest = u.hasUpdate
    ? `<span class="badge warn-badge">可更新到 ${deps.esc(u.latestVersion)}</span>`
    : u.ahead
      ? `<span class="badge">本地 ${deps.esc(u.currentVersion)} 比线上新</span>`
      : `<span class="badge on">已是最新 ${deps.esc(u.currentVersion)}</span>`;

  box.innerHTML = `
    <div class="tunnel-row">
      ${latest}
      <span class="spacer"></span>
      <span class="dim-text">当前 ${deps.esc(u.currentVersion)} · 最新 ${deps.esc(u.latestVersion)}</span>
    </div>

    ${u.asset ? `<div class="dim-text">包：${deps.esc(u.asset.name)}（${mb(u.asset.size)}）· 平台 ${deps.esc(u.target)}</div>` : ''}
    ${u.reason ? `<pre class="hint-pre err-pre">${deps.esc(u.reason)}</pre>` : ''}

    ${
      u.hasUpdate && u.downloadable
        ? `<div class="tunnel-row" style="margin-top:12px">
             <button class="primary" data-x="applyUpdate">一键更新到 ${deps.esc(u.latestVersion)}</button>
             <span class="dim-text">下载并重启，数据目录不受影响</span>
           </div>`
        : ''
    }

    ${u.notes ? `<details class="tunnel-logs"><summary>更新说明</summary><pre>${deps.esc(u.notes)}</pre></details>` : ''}
  `;
}

/** 检查更新。 */
async function checkUpdate({ silent = false } = {}) {
  if (state.updateBusy) return;
  state.updateBusy = true;
  if (!silent) renderUpdateBusy('检查中…');
  try {
    state.update = await deps.api('/api/update/check');
  } catch (err) {
    state.update = { error: err.message };
    if (!silent) deps.toast(err.message, 'err');
  } finally {
    state.updateBusy = false;
    renderUpdate();
  }
}

function renderUpdateBusy(text) {
  const box = $('#updatePanel');
  if (box) box.innerHTML = `<div class="empty-mini">${deps.esc(text)}</div>`;
}

/** 一键更新。 */
async function applyUpdate() {
  const u = state.update;
  if (!u?.hasUpdate) return;

  // 更新会重启服务：明确告诉用户会发生什么，别让页面突然断开吓到人。
  deps.openModal(`
    <h2>更新到 ${deps.esc(u.latestVersion)}</h2>
    <p class="hint">
      会下载 ${deps.esc(u.asset?.name || '发布包')}（${mb(u.asset?.size)}），校验后替换程序文件，
      然后自动重启服务。<br><br>
      数据目录（账号、凭据、设置）不在安装目录里，<b>不会被改动</b>。
      重启大概需要几秒，页面会自动重连。
    </p>
    <div class="modal-actions">
      <button data-close>取消</button>
      <button class="primary" id="upGo">开始更新</button>
    </div>
  `);

  $('#upGo').addEventListener('click', async () => {
    const button = $('#upGo');
    button.disabled = true;
    button.textContent = '下载中…';
    try {
      const result = await deps.api('/api/update/apply', { method: 'POST' });
      deps.closeModal();
      renderUpdateProgress(result);
      waitForRestart();
    } catch (err) {
      deps.toast(err.message, 'err');
      button.disabled = false;
      button.textContent = '开始更新';
    }
  });
}

/** 更新已开始：显示进度并等待服务重启。 */
function renderUpdateProgress(result) {
  const box = $('#updatePanel');
  if (!box) return;
  box.innerHTML = `
    <div class="tunnel-row">
      <span class="badge warn-badge">正在更新 ${deps.esc(result.from)} → ${deps.esc(result.to)}</span>
      <span class="spacer"></span>
      <span class="dim-text">${result.files || 0} 个文件${result.verified ? ' · 校验通过' : ''}</span>
    </div>
    <div class="dim-text">${deps.esc(result.message || '服务即将重启，正在等待它回来…')}</div>
    <div class="dim-text" id="updateWait">等待服务重启…</div>
  `;
}

/**
 * 轮询等服务回来。
 *
 * 服务重启期间所有请求都会失败，不能靠 api()（它会在 401 时踢回登录页，
 * 而这里的失败是连接被拒，不是登录问题）。所以直接用 fetch 探活。
 */
function waitForRestart() {
  if (state.reconnectTimer) clearInterval(state.reconnectTimer);
  let tries = 0;
  state.reconnectTimer = setInterval(async () => {
    tries += 1;
    try {
      const response = await fetch('/api/info', { cache: 'no-store' });
      if (response.ok) {
        clearInterval(state.reconnectTimer);
        state.reconnectTimer = null;
        const info = await response.json();
        deps.toast(`已更新到 ${info.version}，正在刷新…`, 'ok');
        setTimeout(() => location.reload(), 800);
        return;
      }
    } catch {
      // 还没起来，继续等。
    }
    const wait = $('#updateWait');
    if (wait) {
      wait.textContent = `等待服务重启…（第 ${tries} 次探测，通常 3~10 秒）`;
    }
    // 2 分钟还没回来就停手，避免无限轮询。
    if (tries > 60) {
      clearInterval(state.reconnectTimer);
      state.reconnectTimer = null;
      if (wait) {
        wait.textContent = '服务没有在 2 分钟内恢复。请查看安装目录下的 teleagent-update.log。';
      }
    }
  }, 2000);
}

// ── 事件绑定 ──────────────────────────────────────────────────

function bind() {
  // 两张卡片都用事件委托：内容会被整体重绘，逐个绑定会失效。
  document.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-x]');
    if (!button) return;
    const action = button.dataset.x;
    switch (action) {
      case 'startTunnel': startTunnel(); break;
      case 'stopTunnel': stopTunnel(); break;
      case 'startTokenTunnel': startTokenTunnel(); break;
      case 'copyTunnel': copyTunnel(); break;
      case 'openTunnel': {
        const url = state.tunnel?.url;
        if (url) window.open(url, '_blank', 'noopener');
        break;
      }
      case 'refreshTunnel': refreshTunnel(); break;
      case 'checkUpdate': checkUpdate(); break;
      case 'applyUpdate': applyUpdate(); break;
      case 'deepStart': toggleDeep(button.dataset.id, 'start'); break;
      case 'deepStop': toggleDeep(button.dataset.id, 'stop'); break;
      default: break;
    }
  });
}

/**
 * 初始化。
 *
 * @param {object} injected app.js 注入的依赖
 */
export function initExtras(injected) {
  deps = injected;
  bind();
  // 首屏就拉一次：隧道状态决定按钮能不能点，更新状态是用户最想看的。
  refreshTunnel({ silent: true });
  checkUpdate({ silent: true });
  refreshDeep({ silent: true });
  // 深度保活状态会随浏览器起停变化，定期刷一下。
  setInterval(() => refreshDeep({ silent: true }), 30_000);
}