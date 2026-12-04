/**
 * 面板前端逻辑。
 *
 * 无框架、无构建步骤：直接跑浏览器的原生 ES 模块。
 * 状态只有一个 `accounts` 数组，渲染是「全量重绘卡片」——
 * 号池规模通常几十个，全量重绘比做 diff 简单且不会有状态残留 bug。
 */

const $ = (sel) => document.querySelector(sel);

import { initExtras } from './extras.js';

/** 运行时状态。 */
const state = {
  token: '',
  accounts: [],
  filter: '',
  events: null,
  /** 是否还在用默认密码（服务端下发，用于提示改密）。 */
  mustChange: false,
  /** 已在处理 401 回登录页，防止多个并发请求重复 reload。 */
  relogging: false,
};

// ── 工具 ──────────────────────────────────────────────────────

/** 带 token 的 API 请求。 */
async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  if (state.token) headers.Authorization = `Bearer ${state.token}`;

  const response = await fetch(path, { ...options, headers });
  const type = response.headers.get('content-type') || '';

  // 401 = 会话失效（服务重启、改过密码、token 过期）。
  // 必须全局踢回登录页：否则用户点了按钮只看到一句 toast，
  // 界面还停留在"已登录"的样子，完全不知道要重新登录。
  if (response.status === 401) {
    state.token = '';
    localStorage.removeItem('teleagent.token');
    if (!state.relogging) {
      state.relogging = true;
      toast('登录已过期，请重新登录', 'err');
      setTimeout(() => location.reload(), 600);
    }
    throw new Error('未登录或登录已过期');
  }

  if (!type.includes('application/json')) {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response;
  }

  const data = await response.json();
  if (!response.ok || data?.ok === false) {
    throw new Error(data?.error || `HTTP ${response.status}`);
  }
  return data;
}

/** 轻提示。 */
let toastTimer = null;
function toast(message, kind = '') {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.className = kind;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}

/** HTML 转义 —— 账号名是用户输入，必须转义后再拼进 innerHTML。 */
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '"';
      default: return '&#39;';
    }
  });
}

/** 相对时间。 */
function ago(iso) {
  if (!iso) return '—';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return '—';
  if (ms < 0) return '刚刚';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  return `${Math.floor(hour / 24)} 天前`;
}

/**
 * 剩余天数的展示文案。
 *
 * 服务端已算好 `daysLeft`（保留 1 位小数），这里只负责加颜色语义：
 *  - 0      → 已过期
 *  - < 2 天 → 告急（正好是自动续期窗口的下沿）
 *  - < 7 天 → 注意
 *  - 其余   → 正常
 */
function daysText(account) {
  const days = Number(account.daysLeft || 0);
  if (days <= 0) return { text: '已过期', level: 'bad' };
  const label = days >= 1 ? `${days} 天` : `${Math.max(1, Math.round(days * 24))} 小时`;
  // 2 天是自动续期窗口的下沿：到这一步还没续上去，就该人工看一眼。
  if (days < 2) return { text: label, level: 'bad' };
  if (days < 7) return { text: label, level: 'warn' };
  return { text: label, level: 'ok' };
}

// ── 渲染 ──────────────────────────────────────────────────────

const STATUS_TEXT = {
  running: '运行中',
  expired: '需登录',
  error: '异常',
  idle: '待启动',
  stopped: '已停止',
};

/** 渲染一张账号卡。 */
function cardHtml(account) {
  const status = account.status || 'idle';
  const label = account.label || account.username;
  const days = daysText(account);

  const meta = [];
  meta.push(['状态', STATUS_TEXT[status] || status, status !== 'running' ? 'bad' : '']);
  meta.push(['云电脑', account.running ? '运行中' : account.instanceId ? '未运行' : '—', '']);
  if (account.points) meta.push(['积分', String(account.points), '']);
  meta.push(['今日签到', account.signedToday ? '已领取' : '未领取', '']);

  // 剩余天数放在显眼位置：这是判断「还能不能用」的第一指标。
  meta.push(['剩余天数', days.text, days.level]);
  meta.push(['到期时间', account.expiresAt ? fmtDate(account.expiresAt) : '未知', '']);
  meta.push(['最后心跳', ago(account.lastHeartbeat), '']);

  // 续期信息只在有数据时显示，避免新账号满屏「未知」。
  if (account.lastRefreshAt || account.refreshCount) {
    meta.push(['上次续期', ago(account.lastRefreshAt), '']);
  }
  if (account.refreshCount) meta.push(['续期次数', String(account.refreshCount), '']);
  if (account.lastRefreshError) {
    meta.push(['续期状态', account.canRefresh === false ? '需重新登录' : '上次失败', 'bad']);
  }

  const metaHtml = meta
    .map(([k, v, level]) => `<dt>${esc(k)}</dt><dd class="${level || ''}">${esc(v)}</dd>`)
    .join('');

  const err = account.lastError
    ? `<div class="sub" style="color:var(--err)">${esc(account.lastError)}</div>`
    : '';
  const refreshErr =
    account.lastRefreshError && account.lastRefreshError !== account.lastError
      ? `<div class="sub" style="color:var(--warn)">续期：${esc(account.lastRefreshError)}</div>`
      : '';

  return `
    <div class="card ${account.enabled === false ? 'off' : ''}" data-id="${esc(account.id)}">
      <div class="top">
        <div class="dot ${esc(status)}"></div>
        <div style="flex:1">
          <div class="name">${esc(label)}</div>
          <div class="sub">${esc(account.username)}</div>
        </div>
      </div>
      <dl class="meta">${metaHtml}</dl>
      ${err}
      ${refreshErr}
      <div class="actions">
        <button data-act="remote" class="primary" title="在浏览器里打开云电脑远控">远控</button>
        <button data-act="start" title="启动云电脑实例">启动</button>
        <button data-act="login">${account.status === 'running' ? '重登' : '登录'}</button>
        <button data-act="detail">详情</button>
        <button data-act="signin">签到</button>
        <button data-act="keepalive">保活</button>
        <button data-act="refresh" title="立即续期登录态（不看剩余天数）">续期</button>
        <button data-act="toggle">${account.enabled === false ? '启用' : '停用'}</button>
        <button data-act="more" title="更多操作">更多</button>
      </div>
    </div>`;
}

/** 绝对时间（本地时区，到分钟），用于「到期时间」。 */
function fmtDate(iso) {
  if (!iso) return '未知';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '未知';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 全量重绘列表。 */
function render() {
  const grid = $('#grid');
  const empty = $('#empty');

  const keyword = state.filter.trim().toLowerCase();
  const list = keyword
    ? state.accounts.filter(
        (a) =>
          String(a.username).toLowerCase().includes(keyword) ||
          String(a.label || '').toLowerCase().includes(keyword),
      )
    : state.accounts;

  $('#badgeCount').textContent = `${state.accounts.length} 个账号`;

  if (state.accounts.length === 0) {
    grid.innerHTML = '';
    empty.classList.remove('hidden');
    return;
  }
  empty.classList.add('hidden');

  grid.innerHTML = list.map(cardHtml).join('');
}

/**
 * 日志视图：丝滑滚动。
 *
 * 行为对齐 pk-node 的 LogsScreen：
 *  1. 贴底时自动跟随
 *  2. 用户上滑 → 立刻脱离跟随（不抢滚动条）
 *  3. 用户滑回底部 → 自动重新介入
 *  4. 滚动有平滑动画；但**距离超过阈值时直接跳**，避免长距离动画拖沓
 *
 * 阈值取 500，与 pk-node 的 `LOG_SCROLL_ANIMATION_THRESHOLD = 500` 一致。
 *
 * ## 为什么要自己管滚动
 *
 * 原来的实现每 5 秒 `innerHTML = ''` 重建全部行，这有三个副作用：
 *  - 滚动位置被重置到顶部（用户正在翻历史时被弹回去）
 *  - 平滑动画必然被打断（元素都被替换了）
 *  - 无法区分「程序滚动」和「用户滚动」，判断贴底会误判
 *
 * 所以这里改成**增量追加**：只 append 新行，旧行原样保留，
 * 这样滚动位置与动画都能维持。
 */

/** 距离超过这个值就不做动画、直接跳（对齐 pk-node）。 */
const LOG_SCROLL_ANIMATION_THRESHOLD = 500;
/** 离底部多近算「贴底」。留一点余量，避免子像素误差导致永远判不贴底。 */
const LOG_PIN_TOLERANCE = 24;
/** 最多保留多少行，超出从头部裁掉（防止长时间运行把内存吃满）。 */
const LOG_MAX_LINES = 800;

class LogView {
  constructor(box) {
    this.box = box;
    /** 是否跟随底部。 */
    this.pinned = true;
    /** 程序自身滚动进行中，此时的 scroll 事件不算用户操作。 */
    this.autoScrolling = false;
    this.autoTimer = null;
    /** 上次渲染的行，用于增量 diff。 */
    this.lastLines = [];

    // 用户上滑时**立刻**解锁，不等动画结束 —— 手感上更跟手。
    box.addEventListener(
      'wheel',
      (event) => {
        if (event.deltaY < 0) {
          this.pinned = false;
        }
      },
      { passive: true },
    );

    // 触摸设备：向上拖（手指往下移）表示要往上翻。
    let lastTouchY = null;
    box.addEventListener(
      'touchstart',
      (event) => {
        lastTouchY = event.touches[0]?.clientY ?? null;
      },
      { passive: true },
    );
    box.addEventListener(
      'touchmove',
      (event) => {
        const y = event.touches[0]?.clientY;
        if (lastTouchY !== null && y !== undefined && y > lastTouchY + 2) {
          this.pinned = false;
        }
        lastTouchY = y ?? null;
      },
      { passive: true },
    );

    box.addEventListener('scroll', () => this.#onScroll(), { passive: true });
  }

  /** 滚动事件：判断是否回到底部并重新跟随。 */
  #onScroll() {
    // 自己滚的那一下不算用户操作，否则平滑动画期间会被误判成「用户上滑」。
    if (this.autoScrolling) return;

    const distance = this.box.scrollHeight - this.box.scrollTop - this.box.clientHeight;
    if (distance <= LOG_PIN_TOLERANCE) {
      this.pinned = true;
    } else {
      this.pinned = false;
    }
  }

  /** 滚到底部。远距离直接跳，近距离平滑滚。 */
  #scrollToBottom() {
    const box = this.box;
    const distance = box.scrollHeight - box.clientHeight - box.scrollTop;
    if (distance <= 0) return;

    this.autoScrolling = true;
    clearTimeout(this.autoTimer);
    // scrollend 支持度还不够，用定时器兜底解除保护。
    this.autoTimer = setTimeout(() => {
      this.autoScrolling = false;
    }, 700);

    if (distance > LOG_SCROLL_ANIMATION_THRESHOLD) {
      // 距离太远：平滑滚动会很拖，直接跳。
      box.scrollTop = box.scrollHeight;
    } else if (typeof box.scrollTo === 'function') {
      box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
    } else {
      box.scrollTop = box.scrollHeight;
    }
  }

  /** 新建一行。 */
  #makeLine(text) {
    const div = document.createElement('div');
    const lower = text.toLowerCase();
    if (lower.includes(' error ')) div.className = 'e';
    else if (lower.includes(' warn ')) div.className = 'w';
    div.textContent = text;
    return div;
  }

  /**
   * 用服务端返回的完整日志尾部刷新视图。
   *
   * @param {string[]} lines 服务端日志尾部（按时间顺序）
   */
  update(lines) {
    const next = Array.isArray(lines) ? lines : [];

    // 找出新增部分：把上次的最后一行在新区间里定位，之后的就是新的。
    let start = 0;
    const lastRendered = this.lastLines[this.lastLines.length - 1];
    if (this.lastLines.length > 0 && lastRendered !== undefined) {
      // 从后往前找更稳（重复行较多时取最近的一次匹配）。
      for (let i = next.length - 1; i >= 0; i -= 1) {
        if (next[i] === lastRendered) {
          start = i + 1;
          break;
        }
      }
      // 找不到说明服务端日志被截断/轮转了，只能整体重来。
      if (!next.includes(lastRendered)) start = 0;
    }

    if (start === 0) {
      // 全量重建（首帧，或日志被轮转）。
      this.box.textContent = '';
      for (const line of next) this.box.appendChild(this.#makeLine(line));
    } else {
      for (let i = start; i < next.length; i += 1) {
        this.box.appendChild(this.#makeLine(next[i]));
      }
    }

    // 超长裁剪。
    while (this.box.childElementCount > LOG_MAX_LINES) {
      this.box.removeChild(this.box.firstChild);
    }

    this.lastLines = next.slice();

    // 只有「之前就在跟随」才自动滚 —— 用户翻了历史就别抢。
    if (this.pinned) this.#scrollToBottom();
  }

  /** 追加一行本地消息（非服务端来源，比如导入错误）。 */
  append(text) {
    this.box.appendChild(this.#makeLine(text));
    this.lastLines.push(text);
    while (this.box.childElementCount > LOG_MAX_LINES) {
      this.box.removeChild(this.box.firstChild);
    }
    if (this.pinned) this.#scrollToBottom();
  }
}

/** 日志视图实例（#logs 在页面加载时就存在）。 */
const logView = new LogView($('#logs'));

// ── 模态 ──────────────────────────────────────────────────────

function openModal(html) {
  $('#modalBox').innerHTML = html;
  $('#modal').classList.remove('hidden');
}

function closeModal() {
  $('#modal').classList.add('hidden');
  $('#modalBox').innerHTML = '';
}

/**
 * 登录表单的 HTML。
 *
 * 「添加账号」和「登录」共用同一份表单 —— 添加时也要能直接登录，
 * 否则用户加完账号看到「需登录」还要再点一次按钮，等于白加。
 *
 * 用 data-role 而不是 id：同一个页面可能同时存在多份表单，id 会撞。
 *
 * @param {object} [options]
 * @param {string} [options.phone] 短信面板的默认手机号
 */
function loginFormHtml({ phone = '' } = {}) {
  return `
    <div class="tabs" data-role="tabs">
      <button class="tab active" data-tab="password">账号密码</button>
      <button class="tab" data-tab="sms">短信验证码</button>
    </div>

    <div data-pane="password">
      <div class="field">
        <label>密码</label>
        <input data-role="pass" type="password" autocomplete="current-password">
      </div>
      <div class="field">
        <label class="check">
          <input type="checkbox" data-role="save" checked> 保存密码以便自动重登
        </label>
        <div class="help">
          勾选后密码会加密存到本机数据目录，登录态失效时自动重登。
          不需要额外填口令 —— 服务端已自动托管。
        </div>
      </div>
    </div>

    <div data-pane="sms" class="hidden">
      <div class="field">
        <label>手机号</label>
        <input data-role="phone" value="${esc(phone)}" autocomplete="tel">
        <div class="help">默认用账号名。若账号名不是手机号，这里改一下。</div>
      </div>
      <div class="field">
        <button data-role="sendSms">获取验证码</button>
        <span data-role="smsStatus" class="help" style="margin-left:8px"></span>
      </div>
      <div class="field">
        <label>验证码</label>
        <input data-role="code" inputmode="numeric" maxlength="8"
               autocomplete="one-time-code" placeholder="收到后填这里">
      </div>
      <div class="help" style="color:var(--warn)">
        短信登录由服务端完成换票。若返回「需要浏览器」，请改用账号密码登录。
      </div>
    </div>`;
}

/**
 * 绑定登录表单的交互。
 *
 * @param {HTMLElement} root 表单所在容器
 * @param {object} options
 * @param {() => Promise<string>} options.ensureAccount
 *   返回账号 id。添加流程里这里会先建账号再返回；
 *   登录流程里直接返回已有 id。发码和提交都要用它。
 * @returns {{ submit: () => Promise<void> }}
 */
function bindLoginForm(root, { ensureAccount }) {
  const role = (name) => root.querySelector(`[data-role="${name}"]`);
  const pane = (name) => root.querySelector(`[data-pane="${name}"]`);
  let mode = 'password';

  for (const tab of root.querySelectorAll('[data-role="tabs"] .tab')) {
    tab.addEventListener('click', () => {
      mode = tab.dataset.tab;
      for (const other of root.querySelectorAll('[data-role="tabs"] .tab')) {
        other.classList.toggle('active', other === tab);
      }
      pane('password').classList.toggle('hidden', mode !== 'password');
      pane('sms').classList.toggle('hidden', mode !== 'sms');
    });
  }

  // ── 发验证码 ──
  //
  // 发码必须带账号 id（服务端按 id 存 pending 会话），
  // 所以添加流程里点这一下会先把账号建出来 —— 建账号是幂等的，重复点不会重复建。
  let cooldownTimer = null;
  role('sendSms').addEventListener('click', async () => {
    const button = role('sendSms');
    if (button.disabled) return;

    const phone = role('phone').value.trim();
    if (!phone) {
      toast('手机号不能为空', 'err');
      return;
    }

    button.disabled = true;
    button.textContent = '发送中…';
    role('smsStatus').textContent = '';

    try {
      const id = await ensureAccount();
      const result = await api(`/api/accounts/${encodeURIComponent(id)}/sms/send`, {
        method: 'POST',
        body: JSON.stringify({ phone }),
      });
      role('smsStatus').textContent = `已发送到 ${result.phone}，${result.hint}`;
      toast('验证码已发送', 'ok');

      // 60 秒冷却，避免用户狂点把号码打到风控。
      let left = 60;
      clearInterval(cooldownTimer);
      cooldownTimer = setInterval(() => {
        left -= 1;
        if (left <= 0) {
          clearInterval(cooldownTimer);
          button.disabled = false;
          button.textContent = '重新获取';
        } else {
          button.textContent = `${left}s 后可重发`;
        }
      }, 1000);
    } catch (err) {
      toast(err.message, 'err');
      role('smsStatus').textContent = err.message;
      button.disabled = false;
      button.textContent = '获取验证码';
    }
  });

  /** 提交登录。抛错交给调用方决定怎么显示。 */
  async function submit() {
    const id = await ensureAccount();

    if (mode === 'password') {
      const password = role('pass').value;
      if (!password) throw new Error('密码不能为空');

      // 不再要用户填口令：服务端已自动托管（见 storage/passphrase.js）。
      await api(`/api/accounts/${encodeURIComponent(id)}/login`, {
        method: 'POST',
        body: JSON.stringify({ password, savePassword: role('save').checked }),
      });
      return;
    }

    const code = role('code').value.trim();
    if (!code) throw new Error('验证码不能为空');
    await api(`/api/accounts/${encodeURIComponent(id)}/sms/verify`, {
      method: 'POST',
      body: JSON.stringify({ code }),
    });
  }

  return { submit };
}

/** 添加账号：建号 + 直接登录，一步到位。 */
async function modalAdd() {
  openModal(`
    <h2>添加账号</h2>
    <p class="hint">
      填 TeleAgent 登录账号（www.teleai.com.cn 的账号），选一种登录方式直接登录。
      账号密码会自动过滑块，短信需要你收一下验证码。
    </p>
    <div class="field">
      <label>账号</label>
      <input data-role="user" placeholder="手机号 / 账号" autocomplete="username">
    </div>
    <div class="field">
      <label>显示名（可选）</label>
      <input data-role="label" placeholder="留空则用账号" autocomplete="off">
    </div>
    ${loginFormHtml()}
    <div class="modal-actions">
      <button data-close>取消</button>
      <button class="primary" data-role="ok">添加并登录</button>
    </div>
  `);

  const box = $('#modalBox');
  const user = box.querySelector('[data-role="user"]');
  const ok = box.querySelector('[data-role="ok"]');

  /** 建账号（幂等）并返回 id。 */
  const ensureAccount = async () => {
    const username = user.value.trim();
    if (!username) throw new Error('账号不能为空');
    const result = await api('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({
        username,
        label: box.querySelector('[data-role="label"]').value.trim(),
      }),
    });
    // 立刻把卡片画出来，用户能看见自己加的号在列表里。
    await refresh();
    return result.account.id;
  };

  const form = bindLoginForm(box, { ensureAccount });

  user.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') ok.click();
  });
  user.focus();

  ok.addEventListener('click', async () => {
    const original = ok.textContent;
    ok.disabled = true;
    ok.textContent = '登录中…';
    try {
      await form.submit();
      closeModal();
      toast('添加并登录成功', 'ok');
      await refresh();
    } catch (err) {
      toast(err.message, 'err');
      // 账号可能已经建好了 —— 刷新一次让用户能看到卡片并重试登录。
      await refresh().catch(() => {});
      ok.disabled = false;
      ok.textContent = original;
    }
  });
}

/** 登录已有账号。 */
async function modalLogin(id) {
  const account = state.accounts.find((a) => a.id === id);
  if (!account) return;

  // 之前发过码还没提交？提示一下，避免用户重复发把额度打光。
  let pending = false;
  try {
    const result = await api(`/api/accounts/${encodeURIComponent(id)}/sms/pending`);
    pending = Boolean(result.pending);
  } catch {
    // 查不到就不提示，不影响登录。
  }

  openModal(`
    <h2>登录 ${esc(account.label || account.username)}</h2>
    <p class="hint">
      选择登录方式。账号密码会自动过滑块；短信验证码需要你收一下短信。
      ${pending ? '<br><b style="color:var(--warn)">还有一条待用的短信会话，直接填验证码即可。</b>' : ''}
    </p>
    ${loginFormHtml({ phone: account.username })}
    <div class="modal-actions">
      <button data-close>取消</button>
      <button class="primary" data-role="ok">登录</button>
    </div>
  `);

  const box = $('#modalBox');
  const ok = box.querySelector('[data-role="ok"]');
  const form = bindLoginForm(box, { ensureAccount: async () => id });

  ok.addEventListener('click', async () => {
    const original = ok.textContent;
    ok.disabled = true;
    ok.textContent = '登录中…';
    try {
      await form.submit();
      closeModal();
      toast('登录成功', 'ok');
      await refresh();
    } catch (err) {
      toast(err.message, 'err');
      await refresh().catch(() => {});
      ok.disabled = false;
      ok.textContent = original;
    }
  });

  box.querySelector('[data-role="pass"]')?.focus();
}

/** 实时详情：积分 / 实例 / 签到。对应 GET /api/accounts/:id/status */
async function modalDetail(id) {
  const account = state.accounts.find((a) => a.id === id);
  openModal(`
    <h2>详情 ${esc(account?.label || account?.username || '')}</h2>
    <p class="hint">正在向服务端拉取实时状态…</p>
  `);
  const box = $('#modalBox');

  try {
    const data = await api(`/api/accounts/${encodeURIComponent(id)}/status`);

    const rows = [
      ['积分', data.points === null ? '取不到' : String(data.points)],
      ['今日签到', data.signedToday === null ? '未知' : data.signedToday ? '已领取' : '未领取'],
      ['实例数', String((data.instances || []).length)],
    ];
    const rowsHtml = rows
      .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
      .join('');

    const instances = (data.instances || []).length
      ? (data.instances || [])
          .map((inst, index) => {
            const name = inst.name || inst.instanceId || inst.id || `实例 ${index + 1}`;
            const status = inst.status === undefined ? '?' : String(inst.status);
            return `<div class="sub">${esc(name)} · status=${esc(status)}</div>`;
          })
          .join('')
      : '<div class="sub">没有实例</div>';

    const errors = (data.errors || []).length
      ? `<div class="sub" style="color:var(--err)">${esc(data.errors.join('；'))}</div>`
      : '';

    box.innerHTML = `
      <h2>详情 ${esc(account?.label || account?.username || '')}</h2>
      <p class="hint">直接向平台查询的实时状态。</p>
      <dl class="meta">${rowsHtml}</dl>
      <div class="field" style="margin-top:14px">
        <label>云电脑实例</label>
        ${instances}
      </div>
      ${errors}
      <div class="modal-actions"><button data-close>关闭</button></div>
    `;
  } catch (err) {
    box.innerHTML = `
      <h2>详情</h2>
      <p class="hint" style="color:var(--err)">${esc(err.message)}</p>
      <div class="modal-actions"><button data-close>关闭</button></div>
    `;
  }
}

/** 改名。对应 PATCH /api/accounts/:id */
function modalRename(id) {
  const account = state.accounts.find((a) => a.id === id);
  if (!account) return;

  openModal(`
    <h2>改名</h2>
    <p class="hint">只改面板显示名，不影响登录用的账号。</p>
    <div class="field">
      <label>显示名</label>
      <input data-role="label" value="${esc(account.label || account.username)}">
    </div>
    <div class="modal-actions">
      <button data-close>取消</button>
      <button class="primary" data-role="ok">保存</button>
    </div>
  `);

  const box = $('#modalBox');
  const input = box.querySelector('[data-role="label"]');
  input.focus();
  input.select();

  box.querySelector('[data-role="ok"]').addEventListener('click', async () => {
    try {
      await api(`/api/accounts/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ label: input.value.trim() }),
      });
      closeModal();
      toast('已改名', 'ok');
      await refresh();
    } catch (err) {
      toast(err.message, 'err');
    }
  });
}

/** 保存密码。对应 POST /api/accounts/:id/credential */
function modalCredential(id) {
  const account = state.accounts.find((a) => a.id === id);
  if (!account) return;

  openModal(`
    <h2>保存密码</h2>
    <p class="hint">
      密码会加密存到本机数据目录，登录态失效时自动重登。
      不需要填口令 —— 服务端已自动托管。
    </p>
    <div class="field">
      <label>密码</label>
      <input data-role="pass" type="password" autocomplete="off">
    </div>
    <div class="modal-actions">
      <button data-close>取消</button>
      <button class="primary" data-role="ok">保存</button>
    </div>
  `);

  const box = $('#modalBox');
  box.querySelector('[data-role="pass"]').focus();

  box.querySelector('[data-role="ok"]').addEventListener('click', async () => {
    try {
      await api(`/api/accounts/${encodeURIComponent(id)}/credential`, {
        method: 'POST',
        body: JSON.stringify({
          password: box.querySelector('[data-role="pass"]').value,
        }),
      });
      closeModal();
      toast('密码已加密保存', 'ok');
      await refresh();
    } catch (err) {
      toast(err.message, 'err');
    }
  });
}

/** 「更多操作」：把低频动作收进来，卡片上只留常用的。 */
function modalMore(id) {
  const account = state.accounts.find((a) => a.id === id);
  if (!account) return;

  openModal(`
    <h2>${esc(account.label || account.username)}</h2>
    <p class="hint">更多操作</p>
    <div class="actions" style="gap:9px">
      <button data-more="detail">查看详情</button>
      <button data-more="rename">改名</button>
      <button data-more="credential">保存密码</button>
      <button data-more="forget" class="danger">删除已存密码</button>
      <button data-more="logout" class="danger">清空登录态</button>
      <button data-more="export">导出配置</button>
      <button data-more="delete" class="danger">删除账号</button>
    </div>
    <div class="modal-actions"><button data-close>关闭</button></div>
  `);

  const box = $('#modalBox');

  box.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-more]');
    if (!button) return;
    const action = button.dataset.more;

    if (action === 'detail') return modalDetail(id);
    if (action === 'rename') return modalRename(id);
    if (action === 'credential') return modalCredential(id);

    if (action === 'export') {
      const url = `/api/accounts/${encodeURIComponent(id)}/export?full=0&token=${encodeURIComponent(state.token)}`;
      const a = document.createElement('a');
      a.href = url;
      a.download = '';
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }

    if (action === 'forget') {
      if (!confirm('删除已保存的密码？之后无法自动重登。')) return;
      try {
        await api(`/api/accounts/${encodeURIComponent(id)}/credential`, { method: 'DELETE' });
        closeModal();
        toast('已删除保存的密码', 'ok');
        await refresh();
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }

    if (action === 'logout') {
      if (!confirm('清空登录态？之后需要重新登录。')) return;
      try {
        await api(`/api/accounts/${encodeURIComponent(id)}/session`, { method: 'DELETE' });
        closeModal();
        toast('已清空登录态', 'ok');
        await refresh();
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }

    if (action === 'delete') {
      if (!confirm(`确定删除账号 ${account.username}？本地会话与凭据都会删掉。`)) return;
      try {
        await api(`/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' });
        closeModal();
        toast('已删除', 'ok');
        await refresh();
      } catch (err) {
        toast(err.message, 'err');
      }
    }
  });
}

/** 导入。 */
function modalImport() {
  openModal(`
    <h2>导入号池</h2>
    <p class="hint">
      选择之前导出的 JSON 文件。导入按账号名合并：已有的更新，没有的新建。
    </p>
    <div class="field">
      <label>号池文件</label>
      <input id="mFile" type="file" accept=".json,application/json">
    </div>
    <div class="field">
      <label class="check">
        <input type="checkbox" id="mReplace"> 清空现有号池后再导入（不可撤销）
      </label>
    </div>
    <div class="field">
      <label class="check">
        <input type="checkbox" id="mSessions" checked> 同时导入文件中的登录态
      </label>
      <div class="help">
        若文件是「含会话」导出的，导入后无需重新登录。
      </div>
    </div>
    <div class="modal-actions">
      <button data-close>取消</button>
      <button class="primary" id="mOk">导入</button>
    </div>
  `);

  $('#mOk').addEventListener('click', async () => {
    const file = $('#mFile').files?.[0];
    if (!file) {
      toast('请选择文件', 'err');
      return;
    }

    let payload;
    try {
      payload = JSON.parse(await file.text());
    } catch {
      toast('文件不是合法 JSON', 'err');
      return;
    }

    const btn = $('#mOk');
    btn.disabled = true;
    btn.textContent = '导入中…';

    try {
      const result = await api('/api/accounts/import', {
        method: 'POST',
        body: JSON.stringify({
          payload,
          mode: $('#mReplace').checked ? 'replace' : 'merge',
          importSessions: $('#mSessions').checked,
        }),
      });
      closeModal();
      toast(
        `导入完成：新增 ${result.added}，更新 ${result.updated}，会话 ${result.sessionsApplied}`,
        'ok',
      );
      if (result.errors?.length) {
        logView.append(`IMPORT 有 ${result.errors.length} 条问题：${result.errors.join('; ')}`);
      }
      await refresh();
    } catch (err) {
      toast(err.message, 'err');
      btn.disabled = false;
      btn.textContent = '导入';
    }
  });
}

/** 导出选项。 */
function modalExport() {
  openModal(`
    <h2>导出号池</h2>
    <p class="hint">
      「仅配置」只导账号名与启用状态，可安全分享。
      「含登录态」会把会话一并导出 —— <b>拿到该文件即等于拿到账号</b>，请妥善保管。
    </p>
    <div class="field">
      <label class="check">
        <input type="checkbox" id="mFull"> 包含登录态（敏感）
      </label>
    </div>
    <div class="modal-actions">
      <button data-close>取消</button>
      <button class="primary" id="mOk">下载</button>
    </div>
  `);

  $('#mOk').addEventListener('click', () => {
    const full = $('#mFull').checked ? '1' : '0';
    // 用 a[download] 触发浏览器下载，token 走 query（下载请求无法带自定义头）。
    const url = `/api/accounts/export?full=${full}&token=${encodeURIComponent(state.token)}`;
    const a = document.createElement('a');
    a.href = url;
    a.download = '';
    document.body.appendChild(a);
    a.click();
    a.remove();
    closeModal();
    toast('已开始下载', 'ok');
  });
}

// ── 行为 ──────────────────────────────────────────────────────

/** 重拉账号列表。 */
async function refresh() {
  const data = await api('/api/accounts');
  state.accounts = data.accounts || [];
  render();
}

/** 卡片上的按钮。 */
async function onCardAction(id, act, button) {
  const account = state.accounts.find((a) => a.id === id);
  if (!account) return;

  try {
    switch (act) {
      case 'login':
        modalLogin(id);
        return;

      // 一键远控：直接在新标签打开云电脑网页端。
      case 'remote':
        await openRemote(id, button);
        return;

      case 'start': {
        button.disabled = true;
        const original = button.textContent;
        button.textContent = '启动中…';
        try {
          const result = await api(`/api/accounts/${encodeURIComponent(id)}/start`, {
            method: 'POST',
            body: JSON.stringify({}),
          });
          toast(result.already ? '云电脑已经在运行' : '已发起启动，约 1 分钟后可远控', 'ok');
        } finally {
          button.disabled = false;
          button.textContent = original;
        }
        await refresh();
        return;
      }

      case 'detail':
        modalDetail(id);
        return;

      case 'more':
        modalMore(id);
        return;

      case 'signin': {
        button.disabled = true;
        button.textContent = '签到中…';
        const result = await api(`/api/accounts/${encodeURIComponent(id)}/signin`, {
          method: 'POST',
        });
        toast(
          result.claimed
            ? `签到成功：${result.pointsBefore} → ${result.pointsAfter}`
            : result.already
              ? '今日已签到'
              : '签到完成',
          'ok',
        );
        break;
      }

      case 'keepalive': {
        button.disabled = true;
        button.textContent = '保活中…';
        const result = await api(`/api/accounts/${encodeURIComponent(id)}/keepalive`, {
          method: 'POST',
        });
        toast(result.running ? '心跳成功，云电脑运行中' : '心跳成功', 'ok');
        break;
      }

      // 立即续期：主动把登录态的有效期往后推。
      // 与后台的自动续期是同一套逻辑，只是不看「剩余 48 小时」窗口。
      case 'refresh': {
        button.disabled = true;
        button.textContent = '续期中…';
        try {
          const result = await api(`/api/accounts/${encodeURIComponent(id)}/refresh`, {
            method: 'POST',
          });
          toast(`续期成功，剩余 ${result.daysLeft} 天`, 'ok');
        } finally {
          button.disabled = false;
          button.textContent = '续期';
        }
        break;
      }

      case 'toggle': {
        const enabled = account.enabled === false;
        await api(`/api/accounts/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ enabled }),
        });
        toast(enabled ? '已启用' : '已停用', 'ok');
        break;
      }

      default:
        return;
    }
    await refresh();
  } catch (err) {
    toast(err.message, 'err');
    await refresh().catch(() => {});
  }
}

/** 建立 SSE。 */
function connectEvents() {
  if (state.events) state.events.close();

  const url = `/events?token=${encodeURIComponent(state.token)}`;
  const es = new EventSource(url);
  state.events = es;

  es.addEventListener('accounts', (event) => {
    try {
      state.accounts = JSON.parse(event.data) || [];
      render();
    } catch {
      // 坏一帧就跳过，下一帧会修正。
    }
  });

  es.addEventListener('open', () => {
    $('#badgeSvc').textContent = '实时连接';
    $('#badgeSvc').classList.add('on');
  });

  es.addEventListener('error', () => {
    $('#badgeSvc').textContent = '重连中…';
    $('#badgeSvc').classList.remove('on');
  });
}

/** 轮询日志。 */
async function pollLogs() {
  try {
    const data = await api('/api/logs?lines=200');
    // 交给 LogView 做增量 diff + 丝滑滚动，不再整块重建。
    logView.update(data.lines || []);
  } catch {
    // 日志拉不到不影响主功能。
  }
}

/** 进入面板（token 已是服务端会话凭证）。 */
async function enter(token) {
  state.token = token;

  // 先验证凭证是否有效。
  //
  // 必须打「需要登录」的接口。原来这里打的是 /api/info —— 那是公开接口，
  // 服务端不做鉴权，于是任何假 token 都能拿到 200，等于压根没校验：
  // 页面会以为登录成功，等真正发业务请求时才 401。
  try {
    await api('/api/accounts');
  } catch (err) {
    state.token = '';
    localStorage.removeItem('teleagent.token');
    const expired = err.message.includes('401') || err.message.includes('未登录');
    $('#gateErr').textContent = expired ? '登录已过期，请重新登录' : err.message;
    return false;
  }

  localStorage.setItem('teleagent.token', token);

  $('#gate').classList.add('hidden');
  $('#bar').classList.remove('hidden');
  $('#main').classList.remove('hidden');

  await refresh();
  connectEvents();
  pollLogs();
  setInterval(pollLogs, 5000);

  // 运维区（隧道 + 更新）。放在 enter() 里而不是 boot()：
  // 这两个面板要打需要登录的接口，未登录时初始化会一路 401。
  initExtras({
    api,
    toast,
    esc,
    openModal,
    closeModal,
    state,
  });

  // 还在默认密码就提醒改。
  if (state.mustChange) {
    toast('当前是默认密码 admin，建议右上角「改密码」', 'err');
  }
  return true;
}

/** 用密码登录。 */
async function loginWithPassword(password) {
  const response = await fetch('/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const data = await response.json();
  if (!response.ok || data?.ok === false) {
    throw new Error(data?.error || `HTTP ${response.status}`);
  }
  state.mustChange = Boolean(data.mustChange);
  return data.token;
}

/** 改密码。成功后所有会话失效，回到登录页。 */
function modalChangePassword() {
  openModal(`
    <h2>修改面板密码</h2>
    <p class="hint">改完所有已登录的会话都会失效，需要用新密码重新登录。</p>
    <div class="field">
      <label>当前密码</label>
      <input data-role="old" type="password" autocomplete="current-password">
    </div>
    <div class="field">
      <label>新密码</label>
      <input data-role="new" type="password" autocomplete="new-password">
      <div class="help">至少 4 位。建议别用 admin。</div>
    </div>
    <div class="field">
      <label>再输一次</label>
      <input data-role="again" type="password" autocomplete="new-password">
    </div>
    <div class="modal-actions">
      <button data-close>取消</button>
      <button class="primary" data-role="ok">修改</button>
    </div>
  `);

  const box = $('#modalBox');
  box.querySelector('[data-role="old"]').focus();

  box.querySelector('[data-role="ok"]').addEventListener('click', async () => {
    const oldPassword = box.querySelector('[data-role="old"]').value;
    const newPassword = box.querySelector('[data-role="new"]').value;
    const again = box.querySelector('[data-role="again"]').value;

    if (newPassword !== again) {
      toast('两次输入的新密码不一致', 'err');
      return;
    }

    try {
      await api('/api/auth/password', {
        method: 'POST',
        body: JSON.stringify({ oldPassword, newPassword }),
      });
      closeModal();
      toast('密码已修改，请用新密码登录', 'ok');
      // 会话已全部失效，主动回到登录页。
      state.token = '';
      state.mustChange = false;
      localStorage.removeItem('teleagent.token');
      location.reload();
    } catch (err) {
      toast(err.message, 'err');
    }
  });
}

/** 一键远控：申请一次性连接地址并新开标签页。 */
async function openRemote(id, button) {
  const account = state.accounts.find((a) => a.id === id);
  const original = button.textContent;
  button.disabled = true;
  button.textContent = '连接中…';

  try {
    const result = await api(`/api/accounts/${encodeURIComponent(id)}/connect`, {
      method: 'POST',
      body: JSON.stringify({}),
    });

    if (!result.ok) {
      // 实例没在运行：给出明确出路，而不是只报错。
      if (result.needsStart) {
        const yes = confirm(`${result.error}\n\n现在帮你启动云电脑吗？（开机约需 1 分钟）`);
        if (yes) {
          await api(`/api/accounts/${encodeURIComponent(id)}/start`, {
            method: 'POST',
            body: JSON.stringify({}),
          });
          toast('已发起启动，等 1 分钟左右再点「远控」', 'ok');
          await refresh();
        }
      } else {
        toast(result.error || '取不到连接地址', 'err');
      }
      return;
    }

    // 一次性地址，必须马上开；刷新页面就得重新申请。
    window.open(result.url, '_blank', 'noopener');
    toast(`${account?.label || account?.username || ''} 已打开远控`, 'ok');
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    button.disabled = false;
    button.textContent = original;
  }
}

// ── 事件绑定 ──────────────────────────────────────────────────

function bind() {
  // 登录门：密码登录
  $('#gateGo').addEventListener('click', async () => {
    const password = $('#gateToken').value;
    if (!password) {
      $('#gateErr').textContent = '请输入密码';
      return;
    }
    const button = $('#gateGo');
    button.disabled = true;
    button.textContent = '登录中…';
    try {
      const token = await loginWithPassword(password);
      $('#gateErr').textContent = '';
      $('#gateToken').value = '';
      await enter(token);
    } catch (err) {
      $('#gateErr').textContent = err.message;
    } finally {
      button.disabled = false;
      button.textContent = '进入';
    }
  });
  $('#gateToken').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') $('#gateGo').click();
  });

  // 顶栏
  $('#btnAdd').addEventListener('click', modalAdd);
  $('#btnImport').addEventListener('click', modalImport);
  $('#btnExport').addEventListener('click', modalExport);
  $('#btnPassword').addEventListener('click', modalChangePassword);
  $('#btnLogout').addEventListener('click', async () => {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch {
      // 退出失败也照样清本地凭证。
    }
    localStorage.removeItem('teleagent.token');
    location.reload();
  });

  $('#btnStartAll').addEventListener('click', async () => {
    try {
      await api('/api/pool/start', { method: 'POST' });
      toast('已启动全部账号', 'ok');
      await refresh();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  $('#btnStopAll').addEventListener('click', async () => {
    try {
      await api('/api/pool/stop', { method: 'POST' });
      toast('已停止全部账号', 'ok');
      await refresh();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // 筛选
  $('#filter').addEventListener('input', (e) => {
    state.filter = e.target.value;
    render();
  });

  // 卡片按钮（事件委托，避免每次重绘重新绑定）
  $('#grid').addEventListener('click', (e) => {
    const button = e.target.closest('button[data-act]');
    if (!button) return;
    const card = button.closest('[data-id]');
    if (!card) return;
    onCardAction(card.dataset.id, button.dataset.act, button);
  });

  // 模态
  $('#modal').addEventListener('click', (e) => {
    if (e.target.id === 'modal') closeModal();
    if (e.target.closest('[data-close]')) closeModal();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModal();
  });
}

/** 启动。 */
async function boot() {
  bind();

  // 先问服务端：鉴权怎么配的、是不是还在默认密码。
  let authStatus = { authRequired: true, mustChange: false };
  try {
    const response = await fetch('/api/auth/status');
    authStatus = await response.json();
  } catch {
    // 取不到就按需要登录处理。
  }

  // 已经登录过（本地存了会话凭证）就直接进。
  const saved = localStorage.getItem('teleagent.token');
  if (saved) {
    const ok = await enter(saved);
    if (ok) return;
    localStorage.removeItem('teleagent.token');
  }

  // 没启用鉴权（仅本机 + 无密码）——直接进。
  if (authStatus.authRequired === false) {
    const ok = await enter('');
    if (ok) return;
  }

  // 首次使用提示默认密码。
  if (authStatus.mustChange) {
    $('#gateHint').textContent = '首次使用，默认密码是 admin，登录后请立即修改。';
  }

  $('#gateToken').focus();
}

boot();