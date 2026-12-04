/**
 * cloudflared 二进制的定位与探测。
 *
 * ## 为什么要把 cloudflared 打进发布包
 *
 * 单独装一次 cloudflared 对普通用户是另一道门槛：Windows 要下 exe 再改
 * PATH、macOS 要过 Gatekeeper、Linux 要选对架构。发布包里带一份，
 * 解压即可用，和内置 Node 运行时是同一个思路。
 *
 * ## 为什么要支持回退到系统里的
 *
 * 两个原因：
 *   1. 开发者在本机跑源码时，包里没有 runtime/cloudflared，得能用系统的。
 *   2. 官方 release 没有 Windows ARM64 的 cloudflared（只有 386 / amd64），
 *      这种平台上用户自己装一份更合适。
 *
 * ## 查找顺序
 *
 *   1. `TELEAGENT_CLOUDFLARED` 环境变量（显式指定，优先级最高）
 *   2. 包内 `runtime/cloudflared[.exe]`
 *   3. PATH 里的 `cloudflared`
 *
 * 找不到就返回 null —— 由调用方给用户一句能看懂的说明，而不是抛栈。
 */

import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** 项目根（src/tunnel/ 往上两级）。 */
export const PROJECT_ROOT = join(HERE, '..', '..');

/** 当前平台的 cloudflared 文件名。 */
export const CLOUDFLARED_EXE = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';

/** 发布包里 cloudflared 的存放目录。 */
export function runtimeDir() {
  return join(PROJECT_ROOT, 'runtime');
}

/** 包内二进制的完整路径。 */
export function bundledPath() {
  return join(runtimeDir(), CLOUDFLARED_EXE);
}

/**
 * 探测一个路径是否真的可执行（存在 + 是文件）。
 *
 * 不真的执行它：某些平台上 exec 一个架构不对的二进制会返回 ENOEXEC，
 * 但「能不能执行」这件事只有真跑才知道 —— 那一步留给 probeVersion。
 */
function usable(path) {
  try {
    return Boolean(path) && existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * 找 cloudflared。
 *
 * @returns {{path: string, source: string} | null}
 */
export function locateCloudflared() {
  // 1) 环境变量显式指定
  const fromEnv = String(process.env.TELEAGENT_CLOUDFLARED || '').trim();
  if (fromEnv && usable(fromEnv)) {
    return { path: fromEnv, source: '环境变量 TELEAGENT_CLOUDFLARED' };
  }

  // 2) 发布包里自带的那份
  const bundled = bundledPath();
  if (usable(bundled)) {
    return { path: bundled, source: '内置运行时' };
  }

  // 3) PATH 里的
  // 手写扫描而不是 spawnSync('cloudflared', ['--version'])：后者在没有
  // cloudflared 的机器上会往 stderr 吐一堆 ENOENT，也会拖慢启动。
  const pathEnv = process.env.PATH || process.env.Path || '';
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, CLOUDFLARED_EXE);
    if (usable(candidate)) {
      return { path: candidate, source: '系统 PATH' };
    }
  }

  return null;
}

/**
 * 读 cloudflared 版本号（`cloudflared version 2026.12.0 (...)`）。
 *
 * @param {string} binary
 * @returns {{ok: boolean, version: string, error: string}}
 */
export function probeVersion(binary) {
  if (!usable(binary)) {
    return { ok: false, version: '', error: '文件不存在' };
  }
  let result;
  try {
    result = spawnSync(binary, ['--version'], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    });
  } catch (err) {
    return { ok: false, version: '', error: err.message };
  }

  // 架构不对时会返回非 0（Linux 上是 "Illegal instruction" / ENOEXEC），
  // 这条要如实报出来，否则用户只会看到「启动失败」。
  if (result.error) {
    return { ok: false, version: '', error: result.error.message };
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().slice(0, 200);
    return { ok: false, version: '', error: detail || `退出码 ${result.status}` };
  }

  const text = `${result.stdout || ''}${result.stderr || ''}`.trim();
  const match = text.match(/version\s+(\d{4}\.\d+\.\d+)/i);
  return { ok: true, version: match ? match[1] : text.slice(0, 60), error: '' };
}

/**
 * 组装给用户的「没找到」说明。
 *
 * 分平台给不同说法：Windows 用户看到 `chmod +x` 只会更困惑。
 */
export function missingHint() {
  const target = bundledPath();
  const lines = [
    '没有找到 cloudflared，无法建立隧道。',
    '',
    `内置位置：${target}`,
    '',
    '解决办法（任选其一）：',
  ];
  if (process.platform === 'win32') {
    lines.push(
      '  1. 使用官方发布包 —— 里面已经带了 runtime\\cloudflared.exe',
      '  2. 自己下载 cloudflared-windows-amd64.exe，改名为 cloudflared.exe，',
      '     放到上面的 runtime 目录',
      '  3. 把它放进 PATH',
      '  4. 设置环境变量 TELEAGENT_CLOUDFLARED 指向它',
    );
  } else {
    lines.push(
      '  1. 使用官方发布包 —— 里面已经带了 runtime/cloudflared',
      '  2. 自己下载对应架构的 cloudflared，执行 chmod +x，',
      '     放到上面的 runtime 目录',
      '  3. 用系统包管理器安装（brew install cloudflared / 发行版仓库）',
      '  4. 设置环境变量 TELEAGENT_CLOUDFLARED 指向它',
    );
  }
  lines.push('', '下载地址：https://github.com/cloudflare/cloudflared/releases');
  return lines.join('\n');
}
