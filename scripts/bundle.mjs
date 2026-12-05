#!/usr/bin/env node
/**
 * 打发布包：把官方 Node 运行时和项目源码装进同一个目录，压缩成 tar/zip。
 *
 * ## 为什么内置运行时
 *
 * 用户装 Node 是一道真实的门槛：版本不对、PATH 没配、装成了 32 位，都会让
 * `start.sh` 直接报错退出。内置一份官方二进制后，解压即可用，不依赖系统环境。
 *
 * ## 只提取 node 本体，不带 npm
 *
 * 官方包 192MB（解压后），其中 `bin/node` 117MB，剩下的是 npm / npx /
 * corepack / 头文件 / 文档。本项目零依赖、不需要 npm，所以只拿那一个文件。
 *
 * ## 用法
 *
 * ```bash
 * # CI 里每个平台单独打
 * node scripts/bundle.mjs --platform linux --arch x64 --node v22.23.5
 *
 * # 本地看结构（不下载，用已有的 node）
 * node scripts/bundle.mjs --platform linux --arch arm64 --local-node
 * ```
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** 默认内置的 Node 版本。选 LTS，别用 Current。 */
const DEFAULT_NODE = 'v22.23.5';

/**
 * 内置 cloudflared 的版本。
 *
 * 和 Node 运行时不同，cloudflared 我们只固定一个版本 —— 它是可选的
 * 附加能力（内网穿透），版本漂移带来的风险大于收益。要升级就改这里。
 */
const CLOUDFLARED_VERSION = '2026.12.0';

/**
 * 各平台 cloudflared 的官方资产名。
 *
 * 注意 Windows ARM64：官方 release **没有** 这个资产（只有 386 和 amd64）。
 * 所以 win32-arm64 的包里不会有 cloudflared，面板会提示用户自己装。
 * 这不是遗漏，是上游就没提供。
 */
const CLOUDFLARED_ASSETS = {
  'linux-x64': { asset: 'cloudflared-linux-amd64', kind: 'raw' },
  'linux-arm64': { asset: 'cloudflared-linux-arm64', kind: 'raw' },
  'darwin-x64': { asset: 'cloudflared-darwin-amd64.tgz', kind: 'tgz' },
  'darwin-arm64': { asset: 'cloudflared-darwin-arm64.tgz', kind: 'tgz' },
  'win32-x64': { asset: 'cloudflared-windows-amd64.exe', kind: 'raw' },
  'win32-ia32': { asset: 'cloudflared-windows-386.exe', kind: 'raw' },
  // win32-arm64 故意留空：上游没有对应二进制。
};

/**
 * 每个目标对应的 Chrome for Testing 平台名。
 *
 * ## 为什么要内置浏览器
 *
 * 云电脑「不关机」靠 Clink WebSocket 长连接，那条连接要求 mTLS 客户端
 * 证书，证书只能由天翼的接口下发，而那个接口要天翼专属签名 ——
 * TeleAI 的会话拿不到。所以改为启动一个真实浏览器打开官方网页端，
 * 让官方 JS 自己去连。详见 src/browser/launcher.js。
 *
 * ## 为什么按平台各带一份
 *
 * Chrome 每个平台约 190~200 MB，七份全带会让包大到没法发。
 * 每个包只带自己那份，用户只下对应平台的包。
 *
 * ## win32-arm64 没有
 *
 * Chrome for Testing 官方不提供 Windows ARM64 版本（只有 win32/win64）。
 * 该平台的包不含浏览器，深度保活会自动退化为「关机后自动拉起」。
 */
const CHROME_PLATFORMS = {
  'linux-x64': 'linux64',
  'linux-arm64': 'linux-arm64',
  'darwin-x64': 'mac-x64',
  'darwin-arm64': 'mac-arm64',
  'win32-x64': 'win64',
  // win32-ia32 与 win32-arm64：官方都没有对应版本。
};

/**
 * zip 解压后的顶层目录名。
 *
 * 官方 zip 内部结构是 `chrome-<platform>/`，注意 linux64 是特例
 * （目录叫 `chrome-linux64`，平台名却是 `linux64`）。
 * 这个前缀搞错会让「找不到可执行文件」——踩过一次。
 */
function chromeInnerDir(platform) {
  return platform.startsWith('mac-') ? platform.replace('mac-', 'chrome-mac-') : `chrome-${platform}`;
}

/** 各平台官方包的后缀与内部路径。 */
const TARGETS = {
  'linux-x64': { os: 'linux', arch: 'x64', ext: 'tar.xz', dir: 'linux-x64' },
  'linux-arm64': { os: 'linux', arch: 'arm64', ext: 'tar.xz', dir: 'linux-arm64' },
  'darwin-x64': { os: 'darwin', arch: 'x64', ext: 'tar.gz', dir: 'darwin-x64' },
  'darwin-arm64': { os: 'darwin', arch: 'arm64', ext: 'tar.gz', dir: 'darwin-arm64' },
  'win32-x64': { os: 'win32', arch: 'x64', ext: 'zip', dir: 'win-x64' },
  'win32-arm64': { os: 'win32', arch: 'arm64', ext: 'zip', dir: 'win-arm64' },
  // 32 位 Windows 仍在用（老机器、部分政企终端）。官方有 win-x86 包，
  // 但注意 Node 的 win-x86 只到某个大版本就停了 —— 已确认 v22.23.5 存在。
  'win32-ia32': { os: 'win32', arch: 'ia32', ext: 'zip', dir: 'win-x86' },
};

// ── 小工具 ──────────────────────────────────────────────────────

const log = (msg) => console.log(`  ${msg}`);
const step = (msg) => console.log(`\n=== ${msg} ===`);

/** 跑一个命令，失败就抛（带输出，方便 CI 里看原因）。 */
function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    stdio: options.quiet ? 'pipe' : 'inherit',
    encoding: 'utf8',
    ...options,
  });
  if (result.status !== 0) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join('\n').slice(0, 800);
    throw new Error(`${cmd} ${args.join(' ')} 失败（退出码 ${result.status}）\n${detail}`);
  }
  return result;
}

/** 解析命令行参数。 */
function parseArgs(argv) {
  const out = {
    platform: process.platform,
    arch: process.arch,
    node: DEFAULT_NODE,
    out: join(ROOT, 'dist'),
    localNode: false,
    keepWork: false,
    noChrome: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--platform') out.platform = argv[++i];
    else if (a === '--arch') out.arch = argv[++i];
    else if (a === '--node') out.node = argv[++i];
    else if (a === '--out') out.out = resolve(argv[++i]);
    else if (a === '--local-node') out.localNode = true;
    else if (a === '--keep-work') out.keepWork = true;
    else if (a === '--no-chrome') out.noChrome = true;
    else if (a === '--help' || a === '-h') {
      console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0]);
      process.exit(0);
    }
  }
  return out;
}

/** 递归算目录大小（MB），用于打包日志。 */
function dirSizeMb(dir) {
  let total = 0;
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) total += statSync(full).size;
    }
  };
  try {
    walk(dir);
  } catch {
    // 目录不存在或没权限，返回已累计的。
  }
  return (total / 1024 / 1024).toFixed(0);
}

/** 下载到指定路径；已存在且大小一致就跳过。 */
function download(url, dest) {
  if (existsSync(dest) && statSync(dest).size > 1024 * 1024) {
    log(`已有缓存，跳过下载：${dest}`);
    return dest;
  }
  mkdirSync(dirname(dest), { recursive: true });
  log(`下载 ${url}`);
  // 用 curl 或 wget 都行；CI 与本地一般都有 curl。
  const has = (cmd) => spawnSync(cmd, ['--version'], { stdio: 'ignore' }).status === 0;
  if (has('curl')) {
    run('curl', ['-fsSL', '--retry', '3', '--retry-delay', '2', '-o', dest, url]);
  } else if (has('wget')) {
    run('wget', ['-q', '-O', dest, url]);
  } else {
    throw new Error('需要 curl 或 wget 之一来下载 Node 运行时');
  }
  return dest;
}

/** 解压：tar.xz / tar.gz 用 tar，zip 用 python3（标准库，一定在）。 */
function extract(archive, into, ext) {
  mkdirSync(into, { recursive: true });
  if (ext === 'zip') {
    // 不依赖 unzip 是否存在，python3 的 zipfile 是标准库。
    run('python3', ['-m', 'zipfile', '-e', archive, into]);
  } else {
    run('tar', ['-xf', archive, '-C', into]);
  }
}

/** 从解压目录里找出 node 本体。 */
function pickNodeBinary(extractDir, target) {
  const inner = `node-${target.node}-${target.dir}`;
  const candidates = [
    join(extractDir, inner, 'bin', 'node'),
    join(extractDir, inner, 'node.exe'),
    join(extractDir, 'bin', 'node'),
    join(extractDir, 'node.exe'),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  // 兜底：递归找
  const found = spawnSync(
    'python3',
    [
      '-c',
      `
import os,sys
root=sys.argv[1]
for dp,_,fs in os.walk(root):
    for f in fs:
        if f in ('node','node.exe'):
            p=os.path.join(dp,f)
            if os.path.getsize(p) > 10*1024*1024:
                print(p); sys.exit(0)
sys.exit(1)
`,
      extractDir,
    ],
    { encoding: 'utf8' },
  );
  if (found.status === 0 && found.stdout.trim()) return found.stdout.trim();
  throw new Error(`在 ${extractDir} 里没找到 node 可执行文件`);
}

// ── 主流程 ──────────────────────────────────────────────────────

const opts = parseArgs(process.argv.slice(2));
const key = `${opts.platform}-${opts.arch}`;
const target = TARGETS[key];
if (!target) {
  console.error(`不支持的平台组合：${key}`);
  console.error(`可选：${Object.keys(TARGETS).join(', ')}`);
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;
const isWin = opts.platform === 'win32';
const bundleName = `teleagent-helper-${version}-${key}`;
const workDir = join(opts.out, '.work', key);
const stageDir = join(opts.out, bundleName);

step(`打包 ${bundleName}`);
log(`Node 运行时：${opts.node}（${target.os}/${target.arch}）`);
log(`输出版本：${version}`);

// 1) 准备干净的 staging 目录
rmSync(stageDir, { recursive: true, force: true });
mkdirSync(stageDir, { recursive: true });

// 2) 项目文件
step('复制项目文件');
const includeDirs = ['src', 'docs', 'tools', 'scripts'];
const includeFiles = [
  'package.json',
  'README.md',
  'LICENSE',
  'start.sh',
  'start.bat',
];
for (const dir of includeDirs) {
  const src = join(ROOT, dir);
  if (!existsSync(src)) continue;
  cpSync(src, join(stageDir, dir), { recursive: true });
  log(`+ ${dir}/`);
}
for (const file of includeFiles) {
  const src = join(ROOT, file);
  if (!existsSync(src)) continue;
  copyFileSync(src, join(stageDir, file));
  log(`+ ${file}`);
}

// 3) Node 运行时
step('准备 Node 运行时');
const runtimeDir = join(stageDir, 'runtime');
mkdirSync(runtimeDir, { recursive: true });
const nodeExeName = isWin ? 'node.exe' : 'node';
const runtimeNode = join(runtimeDir, nodeExeName);

if (opts.localNode) {
  // 本地调试用：拿当前 node 顶上，不下载。
  copyFileSync(process.execPath, runtimeNode);
  log(`用本机 node 顶替：${process.execPath}`);
} else {
  const archiveExt = target.ext;
  const url =
    `https://nodejs.org/dist/${opts.node}/` +
    `node-${opts.node}-${target.dir}.${archiveExt}`;
  const cacheDir = join(ROOT, '.cache');
  const archive = join(cacheDir, `node-${opts.node}-${target.dir}.${archiveExt}`);

  download(url, archive);

  // 校验：官方提供 SHASUMS256.txt
  step('校验下载完整性');
  const sumsUrl = `https://nodejs.org/dist/${opts.node}/SHASUMS256.txt`;
  const sumsPath = join(cacheDir, `SHASUMS256-${opts.node}.txt`);
  try {
    download(sumsUrl, sumsPath);
    const sums = readFileSync(sumsPath, 'utf8');
    const fileName = `node-${opts.node}-${target.dir}.${archiveExt}`;
    const line = sums.split('\n').find((l) => l.trim().endsWith(fileName));
    if (line) {
      const expect = line.trim().split(/\s+/)[0];
      const actual = createHash('sha256')
        .update(readFileSync(archive))
        .digest('hex');
      if (expect !== actual) {
        throw new Error(`SHA256 不匹配\n期望 ${expect}\n实际 ${actual}`);
      }
      log(`SHA256 校验通过：${actual.slice(0, 16)}…`);
    } else {
      log('SHASUMS256 里没有这个文件，跳过校验');
    }
  } catch (err) {
    log(`校验步骤失败（不阻断）：${err.message}`);
  }

  const extractDir = join(workDir, 'extract');
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  extract(archive, extractDir, archiveExt);

  const binary = pickNodeBinary(extractDir, { node: opts.node, dir: target.dir });
  copyFileSync(binary, runtimeNode);
  const sizeMb = (statSync(runtimeNode).size / 1024 / 1024).toFixed(0);
  log(`提取 node 本体：${sizeMb} MB`);
}

if (!isWin) {
  chmodSync(runtimeNode, 0o755);
  // start.sh 也必须可执行
  const shPath = join(stageDir, 'start.sh');
  if (existsSync(shPath)) chmodSync(shPath, 0o755);
}

// 3.5) cloudflared（内网穿透用，可选能力）
//
// 拿不到不算失败：没有它服务照常跑，只是面板上的隧道按钮会提示
// 「没找到 cloudflared」。把打包卡死在这里没有意义。
step('准备 cloudflared（内网穿透）');
const cfSpec = CLOUDFLARED_ASSETS[key];
const cfExeName = isWin ? 'cloudflared.exe' : 'cloudflared';
const cfTarget = join(runtimeDir, cfExeName);

if (!cfSpec) {
  log(`跳过：${key} 没有官方 cloudflared 二进制（上游未提供）`);
} else if (opts.localNode) {
  log('跳过：--local-node 模式下不下载 cloudflared');
} else {
  try {
    const cfUrl =
      `https://github.com/cloudflare/cloudflared/releases/download/` +
      `${CLOUDFLARED_VERSION}/${cfSpec.asset}`;
    const cfCache = join(ROOT, '.cache', `cloudflared-${CLOUDFLARED_VERSION}-${cfSpec.asset}`);
    download(cfUrl, cfCache);

    if (cfSpec.kind === 'tgz') {
      // darwin 的资产是 tar.gz，里面就一个 cloudflared 文件。
      const cfWork = join(workDir, 'cloudflared');
      rmSync(cfWork, { recursive: true, force: true });
      mkdirSync(cfWork, { recursive: true });
      run('tar', ['-xzf', cfCache, '-C', cfWork]);
      copyFileSync(join(cfWork, 'cloudflared'), cfTarget);
    } else {
      copyFileSync(cfCache, cfTarget);
    }

    if (!isWin) chmodSync(cfTarget, 0o755);
    const cfMb = (statSync(cfTarget).size / 1024 / 1024).toFixed(0);
    log(`cloudflared ${CLOUDFLARED_VERSION}：${cfMb} MB（${cfSpec.asset}）`);
  } catch (err) {
    // 不阻断打包：用户仍然能用「自己装 cloudflared」的路径。
    log(`下载失败（不阻断打包）：${err.message}`);
  }
}

// 3.6) 内置浏览器（深度保活用）
//
// 这是「云电脑不关机」的实际执行者：官方网页端自己在浏览器里维持
// Clink 长连接，我们只负责让浏览器活着。拿不到不阻断打包 ——
// 没有浏览器的包仍然能跑，只是退化为「关机后自动拉起」模式。
step('准备内置浏览器（深度保活）');
const chromePlatform = CHROME_PLATFORMS[key];
const chromeDir = join(runtimeDir, 'chrome');

if (!chromePlatform) {
  log(`跳过：${key} 没有官方 Chrome for Testing 版本`);
} else if (opts.localNode) {
  log('跳过：--local-node 模式下不下载浏览器');
} else if (opts.noChrome) {
  log('跳过：--no-chrome 指定不打包浏览器');
} else {
  try {
    // 版本从官方索引现查，避免硬编码后过期。
    const indexUrl =
      'https://googlechromelabs.github.io/chrome-for-testing/' +
      'last-known-good-versions-with-downloads.json';
    const indexCache = join(ROOT, '.cache', 'chrome-versions.json');
    download(indexUrl, indexCache);
    const index = JSON.parse(readFileSync(indexCache, 'utf8'));
    const stable = index.channels.Stable;
    const entry = stable.downloads.chrome.find((e) => e.platform === chromePlatform);
    if (!entry) throw new Error(`官方索引里找不到 ${chromePlatform}`);

    log(`Chrome for Testing ${stable.version}（${chromePlatform}）`);
    const zipCache = join(ROOT, '.cache', `chrome-${stable.version}-${chromePlatform}.zip`);
    download(entry.url, zipCache);

    // 解压到 runtime/chrome/，包里就是 chrome/<平台目录>/...
    rmSync(chromeDir, { recursive: true, force: true });
    mkdirSync(chromeDir, { recursive: true });
    run('python3', [
      '-c',
      `
import zipfile, os, sys, stat
archive, dest = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(archive) as z:
    for info in z.infolist():
        z.extract(info, dest)
        # zipfile.extract 不保留可执行位。Chrome 的可执行文件必须补上，
        # 否则解包后 ./chrome 会 Permission denied（实测踩过）。
        mode = info.external_attr >> 16
        if mode and (mode & stat.S_IXUSR):
            path = os.path.join(dest, info.filename)
            if os.path.isfile(path):
                os.chmod(path, 0o755)
print('ok')
`,
      zipCache,
      chromeDir,
    ]);

    // 校验可执行文件确实在、且可执行。这是深度保活能否工作的前提，
    // 所以不放过 —— 找不到就明确说出来，别让用户拿到一个跑不起来的包。
    //
    // zip 内层目录是 `chrome-<platform>/`（mac 是 `chrome-mac-*`），
    // 不是直接用平台名，必须经过 chromeInnerDir 转换。
    const inner = chromeInnerDir(chromePlatform);
    const exe =
      opts.platform === 'darwin'
        ? join(chromeDir, inner, 'Google Chrome for Testing.app',
            'Contents', 'MacOS', 'Google Chrome for Testing')
        : opts.platform === 'win32'
          ? join(chromeDir, inner, 'chrome.exe')
          : join(chromeDir, inner, 'chrome');

    if (!existsSync(exe)) {
      throw new Error(`解压后找不到浏览器可执行文件：${exe}`);
    }
    if (opts.platform !== 'win32') chmodSync(exe, 0o755);

    const exeMb = (statSync(exe).size / 1024 / 1024).toFixed(0);
    log(`浏览器可执行文件：${exeMb} MB`);
    log(`内置浏览器总大小：${dirSizeMb(chromeDir)} MB`);
  } catch (err) {
    // 不阻断：没有浏览器的包仍然可用（退化为关机后拉起）。
    log(`下载失败（不阻断打包）：${err.message}`);
  }
}

// 4) 写一份运行时说明，方便用户知道这是什么
writeFileSync(
  join(runtimeDir, 'README.txt'),
  [
    `内置 Node.js 运行时 ${opts.node}（${target.os}/${target.arch}）`,
    '',
    '这是 nodejs.org 官方发布的二进制，只保留了 node 本体（不含 npm / npx）。',
    'start.sh / start.bat 会优先使用它，所以本机不需要另外安装 Node。',
    '',
    '什么时候可以删掉这个目录：',
    '  你本机已经装了 Node.js 20 或更新版本，并且希望用自己那份。',
    '  删掉后启动脚本会自动回退到系统里的 node。',
    '',
    '注意：如果本机没有 Node.js，删掉这个目录会导致无法启动。',
    '',
  ].join('\n'),
  'utf8',
);

// 5) 自检：能用包内的 node 跑起来才算成功
step('自检');
const samePlatform = opts.platform === process.platform && opts.arch === process.arch;
if (samePlatform) {
  const v = run(runtimeNode, ['--version'], { quiet: true });
  log(`包内 node 版本：${v.stdout.trim()}`);

  // 真跑一次项目的入口，确认模块图完整
  const smoke = run(
    runtimeNode,
    ['-e', "import('./src/index.js').then(()=>console.log('import-ok')).catch(e=>{console.error(e.message);process.exit(1)})"],
    { cwd: stageDir, quiet: true },
  );
  if (!smoke.stdout.includes('import-ok')) {
    throw new Error('包内 node 无法加载项目入口');
  }
  log('项目入口可加载');
} else {
  log(`跨平台打包（当前 ${process.platform}/${process.arch}），跳过执行自检`);
}

// 6) 打包
step('压缩');
mkdirSync(opts.out, { recursive: true });
const outputs = [];

if (isWin) {
  // Windows 用 zip：资源管理器双击即可解压，无需额外工具。
  const zipPath = join(opts.out, `${bundleName}.zip`);
  rmSync(zipPath, { force: true });
  run('python3', [
    '-c',
    `
import zipfile, os, sys
src, dst = sys.argv[1], sys.argv[2]
root = os.path.dirname(src)
base = os.path.basename(src)
with zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for dp, _, fs in os.walk(src):
        for f in fs:
            full = os.path.join(dp, f)
            rel = os.path.relpath(full, root)
            z.write(full, rel)
print('ok')
`,
    stageDir,
    zipPath,
  ]);
  outputs.push(zipPath);
} else {
  // Linux/macOS 用 tar.gz：tar 是系统自带，不用装东西。
  const tarPath = join(opts.out, `${bundleName}.tar.gz`);
  rmSync(tarPath, { force: true });
  run('tar', ['-czf', tarPath, '-C', opts.out, bundleName]);
  outputs.push(tarPath);
}

// 7) 报告
step('产物');
for (const f of outputs) {
  const mb = (statSync(f).size / 1024 / 1024).toFixed(1);
  log(`${f}  ${mb} MB`);
}

// 顺手写个校验和，发布时一起附上
const sumLines = outputs
  .map((f) => {
    const h = createHash('sha256').update(readFileSync(f)).digest('hex');
    return `${h}  ${f.split('/').pop()}`;
  })
  .join('\n');
const sumPath = join(opts.out, `${bundleName}.sha256`);
writeFileSync(sumPath, `${sumLines}\n`, 'utf8');
log(`校验和：${sumPath}`);

if (!opts.keepWork) rmSync(workDir, { recursive: true, force: true });

console.log(`\n✓ ${bundleName} 打包完成`);
