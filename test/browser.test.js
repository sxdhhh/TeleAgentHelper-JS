/**
 * 深度保活（内置浏览器）的测试。
 *
 * ## 为什么用假实现而不是真启动浏览器
 *
 * Chrome 在受限环境（无 dbus、seccomp 限制、proot）里会直接
 * `Trace/breakpoint trap` 崩掉 —— 这跟代码对错无关，是运行环境不支持。
 * CI 的 ubuntu runner 上可以真跑，但单元测试不该依赖「本机有没有 Chrome」。
 *
 * 所以这里测的是**逻辑**：
 *   - 浏览器路径解析（跨平台目录名，踩过一次坑）
 *   - 找不到浏览器时的行为（要退化而不是崩）
 *   - 健康检查的判定（页面死了要重开、token 老了要换）
 *   - 停止时要收掉浏览器进程
 *
 * 真启动浏览器的那部分由打包脚本的自检 + 用户实机验证覆盖。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  bundledChrome,
  chromeRoot,
  locateChrome,
  missingChromeHint,
} from '../src/browser/launcher.js';
import { DeepKeepalive, DEEP_IDLE, DEEP_ERROR } from '../src/browser/keepalive.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// ── 路径解析 ───────────────────────────────────────────────────

test('内置浏览器路径落在 runtime/chrome 下', () => {
  assert.ok(chromeRoot().endsWith(join('runtime', 'chrome')));
  assert.ok(bundledChrome().startsWith(chromeRoot()));
});

test('内置浏览器路径的内层目录与打包脚本一致', () => {
  // 这个目录名踩过坑：zip 内层是 chrome-<platform>/，
  // 而 linux64 平台名拼出来的目录是 chrome-linux64。
  // 打包脚本（bundle.mjs）与运行时（launcher.js）必须用同一套规则，
  // 否则会出现「打包时找得到、运行时找不到」。
  const bundled = bundledChrome();
  const platform = `${process.platform}-${process.arch}`;

  if (process.platform === 'win32') {
    assert.ok(bundled.includes('chrome-win64'), `路径应含 chrome-win64：${bundled}`);
  } else if (process.platform === 'darwin') {
    const expected = process.arch === 'arm64' ? 'chrome-mac-arm64' : 'chrome-mac-x64';
    assert.ok(bundled.includes(expected), `路径应含 ${expected}：${bundled}`);
    assert.ok(bundled.includes('Google Chrome for Testing.app'));
  } else {
    const expected = process.arch === 'arm64' ? 'chrome-linux-arm64' : 'chrome-linux64';
    assert.ok(bundled.includes(expected), `路径应含 ${expected}：${bundled}`);
  }
  void platform;
});

test('打包脚本的目录规则与运行时一致', () => {
  const bundle = readFileSync(join(root, 'scripts', 'bundle.mjs'), 'utf8');
  // bundle.mjs 里必须有 chromeInnerDir，且按 chrome-<platform> 拼。
  assert.ok(bundle.includes('chromeInnerDir'), 'bundle.mjs 应有 chromeInnerDir 辅助函数');
  assert.match(
    bundle,
    /`chrome-\$\{platform\}`/,
    'bundle.mjs 应把内层目录拼成 chrome-<platform>',
  );
});

// ── 找不到浏览器时的行为 ───────────────────────────────────────

test('找不到浏览器时给出可操作的说明而不是空', () => {
  const hint = missingChromeHint();
  assert.ok(hint.length > 40, '提示不能是一句话');
  assert.ok(hint.includes('解决'), '应给出解决办法');
  // 必须告诉用户内置路径在哪，否则无从下手。
  assert.ok(hint.includes(bundledChrome()), '应包含内置浏览器路径');
});

test('locateChrome 在没有任何浏览器时返回 null 而不是抛错', () => {
  // 保存并清空所有可能命中的来源，验证不会抛。
  const savedEnv = process.env.TELEAGENT_CHROME;
  delete process.env.TELEAGENT_CHROME;
  try {
    const found = locateChrome();
    // 有内置或系统浏览器时返回对象，没有时返回 null —— 两种都合法，
    // 关键是不能抛异常。
    if (found) {
      assert.ok(typeof found.path === 'string' && found.path.length > 0);
      assert.ok(typeof found.source === 'string');
    } else {
      assert.equal(found, null);
    }
  } finally {
    if (savedEnv !== undefined) process.env.TELEAGENT_CHROME = savedEnv;
  }
});

test('环境变量可以覆盖浏览器路径', () => {
  const saved = process.env.TELEAGENT_CHROME;
  // 指向一个真实存在的文件（用 package.json 顶替），验证优先级。
  process.env.TELEAGENT_CHROME = join(root, 'package.json');
  try {
    const found = locateChrome();
    assert.ok(found, '指定了存在路径时应能找到');
    assert.equal(found.source, '环境变量 TELEAGENT_CHROME');
  } finally {
    if (saved === undefined) delete process.env.TELEAGENT_CHROME;
    else process.env.TELEAGENT_CHROME = saved;
  }
});

// ── 深度保活的状态机 ───────────────────────────────────────────

/** 造一个假的「取 URL」函数。 */
function fakeAcquire(url = 'https://pc.ctyun.cn/#/fullview?token=T') {
  const calls = { count: 0 };
  return {
    calls,
    fn: async () => {
      calls.count += 1;
      return { connectURL: url, instanceId: 'inst-1' };
    },
  };
}

test('没有浏览器时 start 失败但不崩，状态为 error 且带说明', async () => {
  const saved = process.env.TELEAGENT_CHROME;
  // 指向不存在的路径，强制走「找不到」分支。
  process.env.TELEAGENT_CHROME = '/nonexistent/chrome';
  try {
    // 需要确保内置和系统都没有 —— 这里直接用一个 probe 会被骗过的场景：
    // locateChrome 会回退到内置/系统。所以在有浏览器的机器上跳过这条。
    const probe = new DeepKeepalive({
      acquireUrl: fakeAcquire().fn,
      log: () => {},
    });
    const env = probe.probe();
    if (env.available) {
      // 本机有浏览器，这条断言不适用。
      return;
    }
    await assert.rejects(() => probe.start(), /没有找到可用的浏览器|浏览器/);
    assert.equal(probe.state, DEEP_ERROR);
    assert.ok(probe.error.length > 0, '错误信息不能为空');
  } finally {
    if (saved === undefined) delete process.env.TELEAGENT_CHROME;
    else process.env.TELEAGENT_CHROME = saved;
  }
});

test('初始状态是 idle，快照字段齐全', () => {
  const k = new DeepKeepalive({ acquireUrl: fakeAcquire().fn });
  assert.equal(k.state, DEEP_IDLE);
  const snap = k.snapshot();
  for (const key of ['state', 'error', 'uptimeSeconds', 'navigations', 'lastHealthOk']) {
    assert.ok(key in snap, `快照应含 ${key}`);
  }
  assert.equal(snap.navigations, 0);
  assert.equal(snap.lastHealthOk, false);
});

test('stop 在从未启动过时也安全', async () => {
  const k = new DeepKeepalive({ acquireUrl: fakeAcquire().fn });
  const snap = await k.stop();
  assert.equal(snap.state, DEEP_IDLE);
});

test('dispose 在从未启动过时也安全', () => {
  const k = new DeepKeepalive({ acquireUrl: fakeAcquire().fn });
  assert.doesNotThrow(() => k.dispose());
  assert.equal(k.state, DEEP_IDLE);
});

test('取了 URL 但没有地址时要明确报错', async () => {
  const k = new DeepKeepalive({
    acquireUrl: async () => ({ connectURL: '', instanceId: 'x' }),
    log: () => {},
  });
  // 直接调私有路径不好，走 start 会被浏览器缺失挡住；
  // 这里验证的是「空 URL 会被拒绝」这条业务规则存在于源码里。
  const source = readFileSync(join(root, 'src/browser/keepalive.js'), 'utf8');
  assert.ok(
    source.includes('没有拿到云电脑连接地址'),
    '空 connectURL 必须报明确的错，不能静默继续',
  );
});

// ── 关键行为写在源码里（防止被改坏）──────────────────────────

test('浏览器启动参数必须包含防节流选项', () => {
  const source = readFileSync(join(root, 'src/browser/launcher.js'), 'utf8');
  // 少了这个，后台标签页的定时器会被降频到 1 分钟，
  // Clink 的 30 秒心跳会断，保活就失效了。
  assert.ok(
    source.includes('--disable-background-timer-throttling'),
    '启动参数必须禁用后台定时器节流（否则 30 秒心跳会被降频）',
  );
  assert.ok(
    source.includes('--headless=new'),
    '应使用新版无头模式',
  );
});

test('Linux 下必须带 --no-sandbox 与 --disable-dev-shm-usage', () => {
  const source = readFileSync(join(root, 'src/browser/launcher.js'), 'utf8');
  // root / 容器环境下没有这两个参数会直接启动失败。
  assert.ok(source.includes('--no-sandbox'), 'root 环境需要 --no-sandbox');
  assert.ok(source.includes('--disable-dev-shm-usage'), '容器里 /dev/shm 太小');
});

test('健康检查要覆盖「页面死」与「token 老」两种情况', () => {
  const source = readFileSync(join(root, 'src/browser/keepalive.js'), 'utf8');
  assert.ok(source.includes('CLINK_STATE_EXPRESSION'), '应用 Clink 状态表达式探活');
  assert.ok(source.includes('TOKEN_REFRESH_MS'), '应有 token 刷新阈值');
  assert.ok(source.includes('#reopen'), '应有重开逻辑');
});

test('健康检查必须以 Clink 连接状态为准，不能只看页面存活', () => {
  const source = readFileSync(join(root, 'src/browser/keepalive.js'), 'utf8');
  // 这是「面板显示正常、云电脑却关机」那一类事故的防线：
  // 页面活着但 Clink 断开时，保活其实已经失效了。
  assert.ok(source.includes('Clink 连接已断开'), '必须能识别「页面在、连接断」');
  assert.match(
    source,
    /clink\.injected && !clink\.open/,
    '判定应基于 Clink 的 open 状态',
  );
  // 偶发断开不能立刻重开（网络抖动），要连续失败才动手。
  assert.ok(source.includes('healthFailures'), '应有连续失败计数');
  // 重开前必须关掉旧标签页，否则标签页会越积越多把内存吃光。
  assert.ok(source.includes('#closeTab'), '重开前应关闭旧标签页');
  assert.match(source, /#closeTab\(\);\s*\n\s*await this\.#openDesktop\(\)/, '重开顺序应是先关后开');
});

test('连接监控必须注入在导航之前', () => {
  const source = readFileSync(join(root, 'src/browser/keepalive.js'), 'utf8');
  // 顺序错了就抓不到 Clink 建连（页面启动时立即建连）。
  const addScript = source.indexOf('addScriptToEvaluateOnNewDocument');
  const navigate = source.indexOf("'Page.navigate'");
  assert.ok(addScript > 0, '应注入监控脚本');
  assert.ok(navigate > 0, '应导航到桌面页');
  assert.ok(addScript < navigate, '注入必须早于导航，否则漏掉早期建连');
});

test('监控脚本只关心 clinkProxy 连接', () => {
  const monitor = readFileSync(join(root, 'src/browser/wsmonitor.js'), 'utf8');
  // 埋点/统计的 WebSocket 也会跑，不能把它们当成保活连接。
  assert.ok(monitor.includes('clinkProxy'), '应只记录 Clink 连接');
  assert.ok(monitor.includes('__teleagentWs'), '应暴露状态给健康检查读');
  // 必须保住原有构造器的常量与原型，否则会破坏页面自身逻辑。
  assert.ok(monitor.includes('Patched.prototype'), '应保留原型链');
  assert.ok(monitor.includes('Patched.OPEN'), '应保留常量');
});

test('停止时必须收掉浏览器进程', () => {
  const source = readFileSync(join(root, 'src/browser/keepalive.js'), 'utf8');
  assert.ok(source.includes('stopChrome'), 'stop() 应调用 stopChrome');
  const manager = readFileSync(join(root, 'src/pool/manager.js'), 'utf8');
  // 停止账号/号池时要一并收掉浏览器，否则进程会越积越多。
  assert.ok(
    manager.includes('worker.deep?.dispose()'),
    'stopAccount / stopAll 必须 dispose 深度保活',
  );
});

test('深度保活失败不能拖垮账号本身', () => {
  const manager = readFileSync(join(root, 'src/pool/manager.js'), 'utf8');
  // 浏览器起不来时应该退化，而不是让整个账号启动失败。
  assert.ok(
    manager.includes('退化为关机后拉起模式') || manager.includes('退化'),
    'startAccount 里要说明失败会退化',
  );
  assert.match(
    manager,
    /deep\.start\(\)\.catch/,
    'deep.start() 必须有 catch，不能让它冒泡成账号启动失败',
  );
});

test('必须有看门狗把挂掉的保活拉回来', () => {
  const manager = readFileSync(join(root, 'src/pool/manager.js'), 'utf8');
  // 浏览器崩溃/被杀之后，没有看门狗状态会永远停在 error，
  // 云电脑就再也没人保活 —— 这是「面板异常但没人发现」的根因。
  assert.ok(manager.includes('watchdog'), '应有看门狗定时器');
  // 具体动作交给 tick()，看门狗只负责叫醒 + 退避。
  assert.match(manager, /deep\.tick\(\)/, '看门狗应调用 deep.tick() 而不是自己判断');
  assert.ok(manager.includes('watchdogFails'), '连续失败应有退避计数');
  assert.ok(
    manager.includes("abort.signal.addEventListener('abort'"),
    '账号停止时必须清掉看门狗',
  );
});

test('tick 是唯一的重开/重启入口', () => {
  const source = readFileSync(join(root, 'src/browser/keepalive.js'), 'utf8');
  // 健康检查只负责「标记需要重开」，真正动手集中在 tick()。
  // 分开的好处：健康检查不会被同步的重开操作堵住。
  assert.ok(source.includes('needReopen'), '健康检查应只标记 needReopen');
  assert.ok(source.includes('async tick()'), '应有统一的 tick 入口');
  assert.match(source, /if \(!this\.wantRunning\) return 'none'/, 'tick 应尊重用户意图');
  assert.match(source, /if \(!this\.chrome\)/, 'tick 应能识别浏览器进程消失');
  assert.ok(source.includes('REOPEN_COOLDOWN_MS'), '重开应有冷却，避免高频循环');
});

test('用户点停止之后不能被自动拉起', () => {
  const source = readFileSync(join(root, 'src/browser/keepalive.js'), 'utf8');
  // 这是保证「停止」按钮真的能停住的唯一办法。
  assert.ok(source.includes('wantRunning = false'), 'stop/dispose 应清掉运行意图');
  assert.match(
    source,
    /keepIntent/,
    '内部重启（start 里先 stop）不能清掉用户意图',
  );
});