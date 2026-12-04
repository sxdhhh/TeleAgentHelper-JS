/**
 * 纯 Node 实现的解压：zip 与 tar.gz。
 *
 * ## 为什么不用系统工具
 *
 * 这个项目承诺零运行时依赖、解压即用。更新功能如果调用 `unzip` 或
 * `python3`，在干净的 Windows 上会直接失败（前者默认没有，后者没装）。
 * Node 自带 zlib，够用来做这两件事：
 *
 *   - zip  → 读中央目录拿条目表，`inflateRawSync` 解 deflate
 *   - tar.gz → `gunzipSync` 之后按 512 字节块走 tar 头
 *
 * ## 目录穿越防护
 *
 * 压缩包里的文件名是不可信输入。任何 `../`、绝对路径、盘符路径
 * 都必须拒绝 —— 否则一个恶意包能往系统目录里写文件。
 * 见 `safeJoin`。
 */

import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, sep } from 'node:path';
import { inflateRawSync, gunzipSync } from 'node:zlib';

/**
 * 把包内路径解析成目标绝对路径，并确保它没跑出 destRoot。
 *
 * @param {string} destRoot
 * @param {string} name 包内相对路径
 * @returns {string}
 */
export function safeJoin(destRoot, name) {
  // 统一分隔符：包里可能用 /，Windows 上也要能处理。
  const rel = String(name).replace(/\\/g, '/');

  if (!rel || rel === '.' || rel === './') {
    throw new Error('压缩包里有空文件名');
  }
  // NUL 会在某些文件系统 API 处截断，必须显式拒绝。
  if (rel.includes('\0')) {
    throw new Error(`压缩包里有非法文件名（含 NUL）：${JSON.stringify(name)}`);
  }
  // 绝对路径与盘符路径直接拒绝，不做"修正"。
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) {
    throw new Error(`压缩包里有绝对路径，拒绝解压：${name}`);
  }

  const resolved = normalize(join(destRoot, rel));
  const root = normalize(destRoot);
  if (resolved !== root && !resolved.startsWith(root + sep)) {
    throw new Error(`压缩包里有路径穿越，拒绝解压：${name}`);
  }
  return resolved;
}

// ── zip ────────────────────────────────────────────────────────

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

/**
 * 从尾部找 End Of Central Directory。
 *
 * 结构尾部可能有注释（最多 65535 字节），所以从后往前扫。
 */
function findEocd(buf) {
  const minPos = Math.max(0, buf.length - 0xffff - 22);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

/**
 * 解 zip。
 *
 * @param {Buffer} buf
 * @param {string} destRoot
 * @returns {{files: number, bytes: number}}
 */
export function extractZip(buf, destRoot) {
  const eocd = findEocd(buf);
  if (eocd < 0) throw new Error('不是有效的 zip（找不到中央目录）');

  const count = buf.readUInt16LE(eocd + 10);
  const cenOffset = buf.readUInt32LE(eocd + 16);
  if (cenOffset >= buf.length) throw new Error('zip 中央目录偏移越界');

  let files = 0;
  let bytes = 0;
  let pos = cenOffset;

  for (let i = 0; i < count; i++) {
    if (pos + 46 > buf.length) throw new Error('zip 中央目录被截断');
    if (buf.readUInt32LE(pos) !== CEN_SIG) throw new Error('zip 中央目录条目签名不对');

    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const name = buf.toString('utf8', pos + 46, pos + 46 + nameLen);

    pos += 46 + nameLen + extraLen + commentLen;

    // 目录条目：以 / 结尾，创建即可。
    if (name.endsWith('/')) {
      mkdirSync(safeJoin(destRoot, name), { recursive: true });
      continue;
    }

    if (localOffset + 30 > buf.length) throw new Error(`zip 条目越界：${name}`);
    if (buf.readUInt32LE(localOffset) !== LOC_SIG) throw new Error(`zip 局部头签名不对：${name}`);

    const locNameLen = buf.readUInt16LE(localOffset + 26);
    const locExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + locNameLen + locExtraLen;
    if (dataStart + compSize > buf.length) throw new Error(`zip 数据越界：${name}`);

    const raw = buf.subarray(dataStart, dataStart + compSize);
    let content;
    if (method === 0) {
      content = Buffer.from(raw);
    } else if (method === 8) {
      content = inflateRawSync(raw);
    } else {
      throw new Error(`zip 用了不支持的压缩方式 ${method}：${name}`);
    }

    const target = safeJoin(destRoot, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    files += 1;
    bytes += content.length;

    // 记录一下，方便校验解压结果是否和包里声明的一致。
    if (uncompSize && content.length !== uncompSize) {
      throw new Error(`zip 条目大小不符：${name}（期望 ${uncompSize}，实际 ${content.length}）`);
    }
  }

  return { files, bytes };
}

// ── tar / tar.gz ───────────────────────────────────────────────

/** 读 tar 的八进制数字字段（可能有前导空格 / 尾部 NUL）。 */
function readOctal(buf, offset, length) {
  const slice = buf.subarray(offset, offset + length);
  const text = slice.toString('ascii').replace(/\0.*$/, '').trim();
  if (!text) return 0;
  const value = Number.parseInt(text, 8);
  return Number.isFinite(value) ? value : 0;
}

/** 解析 pax 扩展头（`<len> <key>=<value>\n` 重复）。 */
function parsePax(buf) {
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    const space = buf.indexOf(0x20, pos);
    if (space < 0) break;
    const len = Number.parseInt(buf.toString('ascii', pos, space), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = buf.toString('utf8', space + 1, pos + len - 1);
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    pos += len;
  }
  return out;
}

/**
 * 解 tar 或 tar.gz。
 *
 * 支持：
 *   - 普通文件、目录
 *   - GNU 长文件名（typeflag `L`）
 *   - pax 扩展头（typeflag `x`，含 `path=`）
 *
 * @param {Buffer} buf
 * @param {string} destRoot
 * @param {boolean} [gzipped]
 * @returns {{files: number, bytes: number}}
 */
export function extractTar(buf, destRoot, gzipped = false) {
  const data = gzipped ? gunzipSync(buf) : buf;

  let files = 0;
  let bytes = 0;
  let pos = 0;
  /** 待应用的长文件名 / pax 覆盖。 */
  let pendingName = '';
  let pendingPax = null;

  while (pos + 512 <= data.length) {
    const header = data.subarray(pos, pos + 512);

    // 全零块 = 结束标记。
    if (header.every((b) => b === 0)) break;

    const rawName = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
    const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/, '');
    const typeflag = String.fromCharCode(header[156] || 0x30);
    const size = readOctal(header, 124, 12);

    const bodyStart = pos + 512;
    const bodyEnd = bodyStart + size;
    if (bodyEnd > data.length) throw new Error('tar 内容被截断');

    // 元数据块：本身不含实际文件。
    if (typeflag === 'L') {
      pendingName = data.toString('utf8', bodyStart, bodyEnd).replace(/\0.*$/, '');
      pos = bodyStart + Math.ceil(size / 512) * 512;
      continue;
    }
    if (typeflag === 'x' || typeflag === 'g') {
      if (typeflag === 'x') pendingPax = parsePax(data.subarray(bodyStart, bodyEnd));
      pos = bodyStart + Math.ceil(size / 512) * 512;
      continue;
    }

    let name = pendingName || (prefix ? `${prefix}/${rawName}` : rawName);
    if (pendingPax?.path) name = pendingPax.path;
    pendingName = '';
    pendingPax = null;

    pos = bodyStart + Math.ceil(size / 512) * 512;

    if (!name) continue;

    if (typeflag === '5') {
      mkdirSync(safeJoin(destRoot, name.replace(/\/?$/, '/')), { recursive: true });
      continue;
    }
    // 只解普通文件与硬链接之外的常规内容；符号链接跳过（可能指向外部）。
    if (typeflag !== '0' && typeflag !== '\0' && typeflag !== '7') {
      continue;
    }

    const target = safeJoin(destRoot, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data.subarray(bodyStart, bodyEnd));
    files += 1;
    bytes += size;
  }

  return { files, bytes };
}

/**
 * 按扩展名自动选择解压方式。
 *
 * @param {Buffer} buf
 * @param {string} destRoot
 * @param {'zip'|'tar.gz'} ext
 */
export function extractArchive(buf, destRoot, ext) {
  rmSync(destRoot, { recursive: true, force: true });
  mkdirSync(destRoot, { recursive: true });
  if (ext === 'zip') return extractZip(buf, destRoot);
  if (ext === 'tar.gz') return extractTar(buf, destRoot, true);
  throw new Error(`不支持的压缩格式：${ext}`);
}

/** 判断一个路径是否是绝对路径（导出给测试用）。 */
export function isAbsolutePath(value) {
  return isAbsolute(value);
}