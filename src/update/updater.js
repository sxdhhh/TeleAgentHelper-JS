/**
 * 一键更新：查最新 tag → 下载对应平台的包 → 校验 → 解压 → 替换。
 *
 * ## 为什么替换要交给一个独立的 helper 进程
 *
 * 正在跑的进程无法替换自己的代码：Windows 上文件被占用会直接 EBUSY，
 * Linux 上虽然能覆盖，但进程内存里跑的还是旧代码，行为难以预料。
 *
 * 所以流程是：
 *
 *   1. 本进程下载、校验、解压到临时目录（这些都不碰安装目录）
 *   2. 写一个 helper 脚本到临时目录，detached 启动
 *   3. 本进程退出
 *   4. helper 等父进程真正退出 → 覆盖文件 → 按原参数重启
 *
 * helper 放在临时目录而不是安装目录，因为安装目录马上要被覆盖，
 * 跑在里面的脚本自己会被换掉。
 *
 * ## 用户数据不会被碰
 *
 * 数据目录（`~/.local/share/CtyunHelper` 等）在安装目录之外，
 * 更新只覆盖程序文件。这一点很重要：号池和凭据都在数据目录里。
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { extractArchive } from './archive.js';
import { assetName, compareVersion, currentTarget, isWindows } from './version.js';

/** 仓库坐标。 */
const OWNER = 'sxdhhh';
const REPO = 'TeleAgentHelper-JS';

/** 下载体积上限，防止拿到一个坏响应把磁盘写满。 */
const MAX_DOWNLOAD_BYTES = 300 * 1024 * 1024;

/**
 * 查 GitHub 上最新的 release。
 *
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<{tag: string, version: string, notes: string, publishedAt: string, assets: Array<{name: string, url: string, size: number}>}>}
 */
export async function fetchLatestRelease({ timeoutMs = 20_000 } = {}) {
  const url = `https://api.github.com/repos/${OWNER}/${REPO}/releases/latest`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetch(url, {
      headers: {
        // GitHub 要求带 UA，否则 403。
        'User-Agent': 'TeleAgentHelper-Updater',
        Accept: 'application/vnd.github+json',
      },
      signal: controller.signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') {
      throw new Error(`检查更新超时（${Math.round(timeoutMs / 1000)} 秒）：网络不可达或被墙`);
    }
    throw new Error(`检查更新失败：${err.message}`);
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new Error(`检查更新失败：GitHub 返回 HTTP ${response.status}`);
  }

  const data = await response.json();
  const tag = String(data.tag_name || '').trim();
  if (!tag) throw new Error('检查更新失败：release 里没有 tag 名');

  return {
    tag,
    version: tag.replace(/^v/i, ''),
    notes: String(data.body || '').slice(0, 4000),
    publishedAt: data.published_at || '',
    htmlUrl: data.html_url || `https://github.com/${OWNER}/${REPO}/releases/tag/${tag}`,
    assets: (data.assets || []).map((a) => ({
      name: a.name,
      url: a.browser_download_url,
      size: a.size,
    })),
  };
}

/**
 * 检查是否有新版本。
 *
 * @param {string} currentVersion
 * @returns {Promise<object>}
 */
export async function checkUpdate(currentVersion) {
  const target = currentTarget();
  const latest = await fetchLatestRelease();
  const cmp = compareVersion(latest.version, currentVersion);

  const result = {
    currentVersion,
    latestVersion: latest.version,
    tag: latest.tag,
    hasUpdate: cmp > 0,
    /** 当前版本比线上还新（本地开发时常有）。 */
    ahead: cmp < 0,
    notes: latest.notes,
    publishedAt: latest.publishedAt,
    htmlUrl: latest.htmlUrl,
    target: target || '',
    asset: null,
    downloadable: false,
    reason: '',
  };

  if (!target) {
    result.reason = `当前平台 ${process.platform}/${process.arch} 没有对应的发布包`;
    return result;
  }

  const { name } = assetName(latest.version, target);
  const asset = latest.assets.find((a) => a.name === name);
  if (!asset) {
    result.reason = `release 里找不到 ${name}`;
    return result;
  }

  result.asset = { name: asset.name, size: asset.size, url: asset.url };
  result.downloadable = true;
  return result;
}

/** 下载到内存（发布包 30~40MB，直读没问题，也省得处理临时文件半截）。 */
async function downloadToBuffer(url, onProgress, timeoutMs = 300_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetch(url, {
      headers: { 'User-Agent': 'TeleAgentHelper-Updater', Accept: '*/*' },
      signal: controller.signal,
      redirect: 'follow',
    });
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') throw new Error('下载超时');
    throw new Error(`下载失败：${err.message}`);
  }

  if (!response.ok) {
    clearTimeout(timer);
    throw new Error(`下载失败：HTTP ${response.status}`);
  }

  const total = Number(response.headers.get('content-length') || 0);
  if (total > MAX_DOWNLOAD_BYTES) {
    clearTimeout(timer);
    throw new Error(`下载体积异常（${Math.round(total / 1048576)} MB），已中止`);
  }

  const chunks = [];
  let received = 0;
  try {
    for await (const chunk of response.body) {
      received += chunk.length;
      if (received > MAX_DOWNLOAD_BYTES) {
        throw new Error('下载超过体积上限，已中止');
      }
      chunks.push(Buffer.from(chunk));
      if (onProgress) onProgress(received, total);
    }
  } finally {
    clearTimeout(timer);
  }

  return Buffer.concat(chunks, received);
}

/**
 * 从 release 的 SHA256SUMS.txt 里取指定文件的期望值。
 *
 * @param {Array<{name: string, url: string}>} assets
 * @param {string} fileName
 * @returns {Promise<string>} 期望的 sha256（小写）；取不到返回空串
 */
async function expectedSha(assets, fileName) {
  const sums = assets.find((a) => a.name === 'SHA256SUMS.txt');
  if (!sums) return '';
  try {
    const buf = await downloadToBuffer(sums.url, null, 30_000);
    for (const line of buf.toString('utf8').split('\n')) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 2 && parts[1].replace(/^\*/, '') === fileName) {
        return parts[0].toLowerCase();
      }
    }
  } catch {
    // 拿不到校验和不算致命：下面会退化成「只校验结构」。
  }
  return '';
}

/**
 * 找到解压出来的顶层目录（发布包内层是 `teleagent-helper-x.y.z/`）。
 */
function findExtractedRoot(dir) {
  const entries = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  // 正常只有一个；有多个时优先挑带 package.json 的。
  for (const entry of entries) {
    const candidate = join(dir, entry.name);
    if (existsSync(join(candidate, 'package.json'))) return candidate;
  }
  if (entries.length === 1) return join(dir, entries[0].name);
  throw new Error('下载包解压后结构不对（找不到项目目录）');
}

/**
 * 执行一次完整更新：下载 + 校验 + 解压到临时目录。
 *
 * 只准备，不替换 —— 替换在下一步由 helper 完成。
 *
 * @param {object} options
 * @param {object} options.info checkUpdate 返回的对象
 * @param {(stage: string, detail?: object) => void} [options.onProgress]
 * @returns {Promise<{stagingRoot: string, workDir: string, version: string}>}
 */
export async function stageUpdate({ info, onProgress = () => {} }) {
  if (!info.downloadable || !info.asset) {
    throw new Error(info.reason || '当前无法更新');
  }

  const target = currentTarget();
  const { name, ext } = assetName(info.latestVersion, target);

  onProgress('download', { name, size: info.asset.size });
  const buf = await downloadToBuffer(info.asset.url, (received, total) => {
    onProgress('download-progress', { received, total });
  });

  // 校验：优先用 release 里的 SHA256SUMS.txt。
  onProgress('verify');
  const expect = await expectedSha(
    // info.asset 只留了自己，重新构造成 asset 数组形状
    [{ name: 'SHA256SUMS.txt', url: info.asset.url.replace(/\/[^/]+$/, '/SHA256SUMS.txt') }],
    name,
  );
  const actual = createHash('sha256').update(buf).digest('hex');
  if (expect && expect !== actual) {
    throw new Error(`校验失败：SHA256 不匹配\n期望 ${expect}\n实际 ${actual}`);
  }

  // 解压到临时目录
  onProgress('extract');
  const workDir = join(tmpdir(), `teleagent-update-${Date.now()}`);
  const rawDir = join(workDir, 'raw');
  mkdirSync(rawDir, { recursive: true });

  const stats = extractArchive(buf, rawDir, ext);
  if (!stats.files) throw new Error('下载包里没有任何文件');

  const stagingRoot = findExtractedRoot(rawDir);
  if (!existsSync(join(stagingRoot, 'src', 'server', 'main.js'))) {
    throw new Error('下载包里缺少 src/server/main.js，不是有效的更新包');
  }

  // 校验通过后给非 Windows 的启动脚本补执行位（压缩包里可能没保留）。
  if (!isWindows()) {
    for (const f of ['start.sh']) {
      const p = join(stagingRoot, f);
      if (existsSync(p)) {
        try {
          chmodSync(p, 0o755);
        } catch {
          // 某些文件系统不支持，忽略。
        }
      }
    }
  }

  return {
    stagingRoot,
    workDir,
    version: info.latestVersion,
    sha256: actual,
    verified: Boolean(expect),
    fileCount: stats.files,
    bytes: stats.bytes,
  };
}

/**
 * helper 脚本内容。
 *
 * 它做的事：等父进程退出 → 覆盖安装目录 → 重启。
 * 写成字符串是因为它必须落在临时目录里执行（安装目录马上要变）。
 */
function helperSource() {
  return `#!/usr/bin/env node
// 自动生成的更新助手，运行一次即可删除。
import { spawn } from 'node:child_process';
import { cpSync, existsSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [, , parentPidArg, stagingRoot, installRoot, logPath, relaunchArg] = process.argv;
const parentPid = Number(parentPidArg);

const write = (msg) => {
  try {
    writeFileSync(logPath, msg + '\\n', { flag: 'a' });
  } catch {}
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 父进程还在吗。 */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function main() {
  write('helper started, waiting for parent ' + parentPid);

  // 最多等 60 秒，避免父进程卡死时 helper 也跟着挂着。
  for (let i = 0; i < 600; i++) {
    if (!alive(parentPid)) break;
    await sleep(100);
  }
  if (alive(parentPid)) {
    write('parent still alive after 60s, aborting');
    process.exit(1);
  }
  write('parent exited, applying update');

  // 覆盖式拷贝：不删用户额外添加的文件，只更新程序文件。
  let count = 0;
  const copyTree = (from, to) => {
    for (const entry of readdirSync(from, { withFileTypes: true })) {
      const src = join(from, entry.name);
      const dst = join(to, entry.name);
      if (entry.isDirectory()) {
        copyTree(src, dst);
      } else {
        cpSync(src, dst, { force: true });
        count++;
      }
    }
  };
  copyTree(stagingRoot, installRoot);
  write('copied ' + count + ' files');

  rmSync(stagingRoot, { recursive: true, force: true });

  if (relaunchArg) {
    write('relaunching: ' + relaunchArg);
    const parts = JSON.parse(relaunchArg);
    const child = spawn(parts.cmd, parts.args, {
      cwd: installRoot,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
  }
  write('done');
}

main().catch((err) => {
  write('FAILED: ' + (err && err.stack ? err.stack : String(err)));
  process.exit(1);
});
`;
}

/**
 * 应用更新：写 helper、detached 启动、返回给调用方（调用方随后应退出）。
 *
 * @param {object} options
 * @param {string} options.stagingRoot
 * @param {string} options.installRoot
 * @param {string} options.version
 * @param {string[]} [options.argv] 重启时传入的参数（默认沿用当前进程参数）
 * @returns {{helperPath: string, logPath: string, pid: number}}
 */
export function applyUpdate({ stagingRoot, installRoot, version, argv = null }) {
  const helperDir = join(tmpdir(), `teleagent-update-helper-${Date.now()}`);
  mkdirSync(helperDir, { recursive: true });

  const helperPath = join(helperDir, 'apply.mjs');
  writeFileSync(helperPath, helperSource(), 'utf8');

  const logPath = join(installRoot, 'teleagent-update.log');
  try {
    writeFileSync(logPath, `=== 更新到 ${version}，${new Date().toISOString()} ===\n`, 'utf8');
  } catch {
    // 安装目录不可写的话，后面拷贝也会失败，日志写不了就先算了。
  }

  // 重启命令：用当前这个 node 可执行文件跑同一个入口，参数照搬。
  const args = argv || process.argv.slice(2);
  const entry = join(installRoot, 'src', 'server', 'main.js');
  const relaunch = JSON.stringify({ cmd: process.execPath, args: [entry, ...args] });

  const child = spawn(
    process.execPath,
    [helperPath, String(process.pid), stagingRoot, installRoot, logPath, relaunch],
    {
      cwd: installRoot,
      detached: true,
      stdio: 'ignore',
      // Windows 上 detached + windowsHide 组合才能保证父进程退出后它继续跑。
      windowsHide: true,
    },
  );
  child.unref();

  return { helperPath, logPath, pid: child.pid };
}

/** 读更新日志（面板上展示「上次更新发生了什么」）。 */
export function readUpdateLog(installRoot, maxLines = 60) {
  const logPath = join(installRoot, 'teleagent-update.log');
  try {
    if (!existsSync(logPath)) return { exists: false, lines: [] };
    const text = readFileSync(logPath, 'utf8');
    return { exists: true, lines: text.trim().split('\n').slice(-maxLines) };
  } catch {
    return { exists: false, lines: [] };
  }
}

/** 判断当前目录是不是 git 工作区（开发态更新会弄乱工作区）。 */
export function isGitCheckout(installRoot) {
  try {
    return existsSync(join(installRoot, '.git'));
  } catch {
    return false;
  }
}

/**
 * 安装根目录（也就是被更新覆盖的那个目录）。
 *
 * 本文件在 `<root>/src/update/updater.js`，往上两级就是 root。
 *
 * 注意：不能用 `process.cwd()` —— 用户可能从任何目录启动服务，
 * cwd 未必是安装目录，覆盖错地方是灾难性的。
 */
export function installRoot() {
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..');
}