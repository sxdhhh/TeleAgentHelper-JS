/**
 * 内置浏览器的定位与启动。
 *
 * ## 为什么需要浏览器
 *
 * TeleAI 云电脑的「不关机」依赖 Clink WebSocket 长连接：
 *
 *   wss://deskmsgz.ctyun.cn:9011/clinkProxy/<desktopId>
 *
 * 那条连接要求 **mTLS 客户端证书**（实测：TCP 通、TLS 层 ECONNRESET），
 * 而证书只能由 `desk.ctyun.cn:8810/api/desktop/client/connect` 下发，
 * 那个接口又要求天翼专属签名（`secretKey`），TeleAI 的会话拿不到。
 *
 * 所以换个思路：**让官方网页端自己去连**。
 *
 * 我们启动一个无头 Chromium，打开 `connectURL`，官方前端 JS 会自己完成
 * 证书获取与 Clink 长连接维持。云电脑看到「有真实客户端在线」，就不会关机。
 *
 * 这比逆向 mTLS 协议可靠得多 —— 跑的是官方代码本身。
 *
 * ## 为什么内置而不复用系统 Chrome
 *
 * 用户的机器上不一定有 Chrome，有也可能版本太旧或装了各种插件干扰。
 * 内置一份 Chrome for Testing（官方分发、无自动更新、无捆绑）最稳。
 *
 * 打包时按目标平台下载对应版本，见 scripts/bundle.mjs。
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(HERE, '..', '..');

/** 内置浏览器目录（发布包里是 runtime/chrome/）。 */
export function chromeRoot() {
  return join(PROJECT_ROOT, 'runtime', 'chrome');
}

/**
 * 按平台给出可执行文件相对路径。
 *
 * 必须与 scripts/bundle.mjs 里的 chromeInnerDir 保持一致：
 * zip 内层目录是 `chrome-<platform>/`（mac 是 `chrome-mac-*`）。
 * 两边不一致会导致「打包时找得到、运行时找不到」。
 */
function exeRelative() {
  if (process.platform === 'win32') {
    return join('chrome-win64', 'chrome.exe');
  }
  if (process.platform === 'darwin') {
    const dir = process.arch === 'arm64' ? 'chrome-mac-arm64' : 'chrome-mac-x64';
    return join(dir, 'Google Chrome for Testing.app', 'Contents', 'MacOS',
      'Google Chrome for Testing');
  }
  const dir = process.arch === 'arm64' ? 'chrome-linux-arm64' : 'chrome-linux64';
  return join(dir, 'chrome');
}

/** 内置浏览器路径。 */
export function bundledChrome() {
  return join(chromeRoot(), exeRelative());
}

/** 系统里可能的 Chrome 路径（内置缺失时的兜底）。 */
function systemCandidates() {
  if (process.platform === 'win32') {
    const bases = [
      process.env.PROGRAMFILES,
      process.env['PROGRAMFILES(X86)'],
      process.env.LOCALAPPDATA,
    ].filter(Boolean);
    return bases.flatMap((b) => [
      join(b, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(b, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ]);
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ];
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ];
}

/**
 * 找可用的浏览器。
 *
 * @returns {{path: string, source: string} | null}
 */
export function locateChrome() {
  const fromEnv = String(process.env.TELEAGENT_CHROME || '').trim();
  if (fromEnv && existsSync(fromEnv)) {
    return { path: fromEnv, source: '环境变量 TELEAGENT_CHROME' };
  }

  const bundled = bundledChrome();
  if (existsSync(bundled)) {
    return { path: bundled, source: '内置浏览器' };
  }

  for (const candidate of systemCandidates()) {
    if (candidate && existsSync(candidate)) {
      return { path: candidate, source: '系统已安装' };
    }
  }
  return null;
}

/** 没找到浏览器时给用户的说明。 */
export function missingChromeHint() {
  const target = bundledChrome();
  const lines = [
    '没有找到可用的浏览器，无法启用「深度保活」（让云电脑不关机）。',
    '',
    `内置位置：${target}`,
    '',
    '解决办法（任选其一）：',
    '  1. 使用官方发布包 —— 里面已经带了内置浏览器',
  ];
  if (process.platform === 'win32') {
    lines.push(
      '  2. 安装 Google Chrome 或 Microsoft Edge',
      '  3. 设置环境变量 TELEAGENT_CHROME 指向 chrome.exe',
    );
  } else {
    lines.push(
      '  2. 用系统包管理器安装 Chrome / Chromium',
      '  3. 设置环境变量 TELEAGENT_CHROME 指向可执行文件',
    );
  }
  return lines.join('\n');
}

/** 挑一个空闲端口给调试接口用（避免多实例打架）。 */
function freePortSeed() {
  // 不真的去探测端口：Chrome 自己会用 --remote-debugging-port=0 分配，
  // 然后从 stderr 里读出来。这里只用于日志标识。
  return process.pid % 1000;
}

/**
 * 启动无头浏览器，返回 CDP 地址。
 *
 * ## 关键参数
 *
 * - `--headless=new`：新版无头模式，兼容性好于旧的 `--headless`
 * - `--remote-debugging-port=0`：让系统分配端口，从 stderr 读实际值，
 *   避免固定端口被占用
 * - `--no-sandbox`：容器/root 环境必需，否则 Chrome 直接拒绝启动
 * - `--disable-dev-shm-usage`：容器里 /dev/shm 太小，不加会崩
 * - `--mute-audio`：保活不需要声音，省资源
 * - `--disable-background-timer-throttling`：**关键**，否则后台标签页的
 *   定时器会被 Chrome 降频到 1 分钟一次，Clink 心跳（30 秒）会断
 *
 * @param {object} options
 * @param {string} options.executable
 * @param {string} [options.userDataDir]
 * @param {(line: string) => void} [options.onLog]
 * @returns {Promise<{process: import('node:child_process').ChildProcess, wsEndpoint: string, port: number, userDataDir: string}>}
 */
export function launchChrome({ executable, userDataDir, onLog = () => {} }) {
  const profileDir = userDataDir || join(tmpdir(), `teleagent-chrome-${freePortSeed()}-${Date.now()}`);
  mkdirSync(profileDir, { recursive: true });

  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion',
    '--mute-audio',
    '--disable-extensions',
    '--disable-plugins',
    '--disable-sync',
    '--disable-translate',
    '--metrics-recording-only',
    '--no-pings',
    // Chrome 会校验 DevTools 请求的 Host/Origin，不放开的话用 IP 访问
    // /json/* 会直接 ECONNRESET（实测踩过）。这里只放开本地回环。
    '--remote-allow-origins=*',
    `--remote-debugging-address=127.0.0.1`,
    'about:blank',
  ];
  // root 环境（容器、部分 Linux 服务器）不加 --no-sandbox 会直接退出。
  if (process.platform === 'linux') {
    args.unshift('--no-sandbox', '--disable-dev-shm-usage');
  }

  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let settled = false;
    let stderrBuf = '';
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* 已经没了 */ }
      reject(new Error(
        `浏览器启动超时（15 秒）。最后输出：\n${stderrBuf.slice(-600)}`,
      ));
    }, 15_000);

    const scan = (chunk) => {
      const text = String(chunk);
      stderrBuf += text;
      // Chrome 把调试地址打在 stderr 上：DevTools listening on ws://...
      const match = text.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        const wsEndpoint = match[1];
        const port = Number(new URL(wsEndpoint).port || 0);
        onLog(`浏览器调试地址 ${wsEndpoint}`);
        resolve({ process: child, wsEndpoint, port, userDataDir: profileDir });
      }
    };

    child.stderr.on('data', scan);
    child.stdout.on('data', scan);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`无法启动浏览器：${err.message}`));
    });

    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(
        `浏览器启动即退出（${signal || `code ${code}`}）。输出：\n${stderrBuf.slice(-600)}`,
      ));
    });
  });
}

/**
 * 关掉浏览器并清理 profile 目录。
 *
 * ## 为什么不能只发 SIGTERM
 *
 * Chrome 正常情况下收 SIGTERM 会退，但卡在 GPU 进程、崩溃恢复、
 * 或者被某个页面脚本拖住时可能完全不响应。只发一次信号的话：
 *
 *   - 进程变成孤儿一直占着 200~400 MB 内存
 *   - profile 目录删不掉（文件被占用）
 *   - 下次启动新的浏览器，内存翻倍
 *
 * 所以这里发 SIGTERM 后等一会儿，还活着就 SIGKILL。
 * 端到端测试里就因为假浏览器不响应 SIGTERM 把测试卡死了 —— 真实环境
 * 同样会发生。
 */
export function stopChrome(proc, userDataDir) {
  if (!proc) {
    if (userDataDir) cleanupSoon(userDataDir);
    return;
  }

  const alive = () => {
    try {
      // kill(0) 只检测存活，不发信号。
      process.kill(proc.pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  try {
    proc.kill('SIGTERM');
  } catch {
    // 已经退了。
  }

  // 3 秒还不走就强杀。不无限等 —— 停下流程不能卡住。
  const timer = setTimeout(() => {
    if (!alive()) return;
    try {
      proc.kill('SIGKILL');
    } catch {
      // 已经退了。
    }
  }, 3000);
  timer.unref?.();

  proc.once('exit', () => {
    clearTimeout(timer);
    if (userDataDir) cleanupSoon(userDataDir);
  });
}

/** 稍后清 profile 目录（给 Chrome 一点时间落盘）。 */
function cleanupSoon(dir) {
  setTimeout(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows 上文件可能还被占用，留给系统清理。
    }
  }, 1500).unref?.();
}

/** 判断一个路径看起来像不像浏览器可执行文件（用于诊断）。 */
export function looksLikeChrome(path) {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}