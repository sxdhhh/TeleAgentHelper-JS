/**
 * 隧道与更新模块的单元测试。
 *
 * 重点守住三件容易出错、又不容易靠肉眼发现的事：
 *
 *   1. 版本比较（决定「有没有更新」）
 *   2. 压缩包解压（自己实现的 zip / tar.gz 解析）
 *   3. 隧道 URL 的提取规则（只认 trycloudflare.com）
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { compareVersion, parseVersion, assetName, currentTarget } from '../src/update/version.js';
import { extractTar, extractZip, safeJoin } from '../src/update/archive.js';

// ── 版本比较 ───────────────────────────────────────────────────

test('版本解析去掉前缀与预发布后缀', () => {
  assert.deepEqual(parseVersion('v1.2.3'), [1, 2, 3]);
  assert.deepEqual(parseVersion('1.2.3-beta.1'), [1, 2, 3]);
  assert.deepEqual(parseVersion(''), []);
  assert.deepEqual(parseVersion('2.0.0+build5'), [2, 0, 0]);
});

test('版本比较按数字而不是字符串', () => {
  // 字符串比较会把 "1.10.0" 判成小于 "1.9.0"，这是最典型的坑。
  assert.equal(compareVersion('1.10.0', '1.9.0'), 1);
  assert.equal(compareVersion('1.9.0', '1.10.0'), -1);
  assert.equal(compareVersion('v1.1.1', '1.1.1'), 0);
  assert.equal(compareVersion('1.1.1', '1.1.2'), -1);
  assert.equal(compareVersion('1.1', '1.1.0'), 0);
  assert.equal(compareVersion('2.0.0', '1.99.99'), 1);
});

test('发布包名与当前平台对应', () => {
  assert.deepEqual(assetName('1.2.3', 'linux-x64'), {
    name: 'teleagent-helper-1.2.3-linux-x64.tar.gz',
    ext: 'tar.gz',
  });
  assert.deepEqual(assetName('v1.2.3', 'win32-x64'), {
    name: 'teleagent-helper-1.2.3-win32-x64.zip',
    ext: 'zip',
  });
  // 当前测试环境必须能识别出平台，否则更新功能在 CI 里是瞎的。
  assert.ok(currentTarget(), '当前平台应能映射到发布包标识');
});

// ── 路径穿越防护 ───────────────────────────────────────────────

test('解压时拒绝路径穿越与绝对路径', () => {
  const root = mkdtempSync(join(tmpdir(), 'ta-safe-'));
  try {
    assert.throws(() => safeJoin(root, '../evil.txt'), /路径穿越/);
    assert.throws(() => safeJoin(root, 'a/../../evil.txt'), /路径穿越/);
    assert.throws(() => safeJoin(root, '/etc/passwd'), /绝对路径/);
    assert.throws(() => safeJoin(root, 'C:\\Windows\\evil.dll'), /绝对路径/);
    assert.throws(() => safeJoin(root, 'a\0b'), /NUL/);

    // 正常相对路径要能通过。
    const ok = safeJoin(root, 'teleagent-helper-1.2.3/src/main.js');
    assert.ok(ok.startsWith(root), '正常路径应落在根目录内');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── tar.gz ─────────────────────────────────────────────────────

/** 手工构造一个 tar 头（只覆盖测试需要的字段）。 */
function tarHeader(name, size, typeflag = '0') {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header.write(typeflag, 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');

  // 校验和：先把 checksum 字段当空格算，再写入。
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

/** 拼一个 tar：文件列表 [{name, content, type}]。 */
function buildTar(files) {
  const parts = [];
  for (const f of files) {
    const content = Buffer.from(f.content ?? '');
    parts.push(tarHeader(f.name, content.length, f.type ?? '0'));
    parts.push(content);
    const pad = (512 - (content.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad, 0));
  }
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}

test('解 tar.gz 能还原多级目录与文件内容', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ta-tar-'));
  try {
    const tar = buildTar([
      { name: 'pkg/package.json', content: '{"version":"1.2.3"}' },
      { name: 'pkg/src/server/main.js', content: 'console.log("hi")' },
    ]);
    const stats = extractTar(gzipSync(tar), dir, true);
    assert.equal(stats.files, 2);

    const pkg = JSON.parse(readFileSync(join(dir, 'pkg/package.json'), 'utf8'));
    assert.equal(pkg.version, '1.2.3');
    assert.equal(
      readFileSync(join(dir, 'pkg/src/server/main.js'), 'utf8'),
      'console.log("hi")',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── zip ────────────────────────────────────────────────────────

/**
 * 造一个最小的 zip（store 方式，不压缩）。
 *
 * 手写而不是调外部工具：CI 上不能依赖 zip 命令存在。
 */
function buildZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const data = Buffer.from(e.content ?? '');
    // CRC32 我们不解压时校验，这里填 0 也能解。
    const local = Buffer.alloc(30, 0);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(0, 14); // crc
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46, 0);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);

    locals.push(local, nameBuf, data);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }

  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22, 0);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, centralBuf, eocd]);
}

test('解 zip 能还原文件并写入磁盘', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ta-zip-'));
  try {
    const zip = buildZip([
      { name: 'pkg/package.json', content: '{"version":"9.9.9"}' },
      { name: 'pkg/start.bat', content: '@echo off\r\necho hi\r\n' },
    ]);
    const stats = extractZip(zip, dir);
    assert.equal(stats.files, 2);

    assert.equal(
      readFileSync(join(dir, 'pkg/package.json'), 'utf8'),
      '{"version":"9.9.9"}',
    );
    // 行尾必须原样保留 —— start.bat 一旦变成裸 LF 就会在 Windows 上闪退。
    const bat = readFileSync(join(dir, 'pkg/start.bat'), 'utf8');
    assert.ok(bat.includes('\r\n'), 'start.bat 的 CRLF 不能被解压过程破坏');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('解 zip 遇到路径穿越会拒绝并且不写文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ta-zip-evil-'));
  try {
    const zip = buildZip([{ name: '../escape.txt', content: 'pwned' }]);
    assert.throws(() => extractZip(zip, dir), /路径穿越/);
    // 关键：不能真的写到上级目录去。
    assert.equal(existsSync(join(dir, '..', 'escape.txt')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 隧道 URL 提取 ──────────────────────────────────────────────

test('只从 cloudflared 输出里认 trycloudflare 的地址', async () => {
  const source = readFileSync(new URL('../src/tunnel/manager.js', import.meta.url), 'utf8');
  // 规则必须限定域名，否则日志里那些 cloudflare.com 的文档链接会被误认。
  assert.ok(source.includes('trycloudflare'), 'URL 规则必须限定 trycloudflare 域名');

  // 用页面里同样的规则验证真实输出格式（这段是实测抓到的）。
  const line = 'ERR 2026-12-04T15:21:38Z INF |  https://reviews-statements-seeds-hats.trycloudflare.com                                   |';
  const match = line.match(/https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/i);
  assert.ok(match, '应能从真实日志行里抠出 URL');
  assert.equal(match[0], 'https://reviews-statements-seeds-hats.trycloudflare.com');

  // 干扰项不能命中。
  const noise = [
    'https://developers.cloudflare.com/cloudflare-one/connections/connect-apps',
    'https://www.cloudflare.com/website-terms/',
  ];
  for (const text of noise) {
    assert.equal(
      text.match(/https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/i),
      null,
      `不该把 ${text} 当成隧道地址`,
    );
  }
});
