/**
 * 极简 baseline JPEG 解码器（零依赖）。
 *
 * ## 为什么需要它
 *
 * 189 图形验证码的底图是 JPEG（`data:image/jpg;base64,...`），拼图块是 PNG。
 * 项目坚持零运行时依赖，不引入 sharp / jpeg-js，所以这里自己解。
 *
 * ## 支持范围
 *
 * 只支持 **baseline sequential（SOF0/SOF1）**、8bit、3 或 1 分量、
 * 任意整数采样因子（1x1 / 2x1 / 1x2 / 2x2）、带或不带重启标记。
 * 明确不支持 progressive（SOF2）与算术编码 —— 189 的图是 SOF0，
 * 遇到不支持的类型直接抛错，不静默返回错图。
 *
 * ## 输出
 *
 * 返回 `{ width, height, channels: 3, data: Uint8Array }`，RGB 逐像素排列，
 * 与 `png.js` 的 `pixelAt` 兼容。
 */

/** JPEG 里 zigzag 顺序 → 自然顺序的索引表。 */
const ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

/**
 * 读 JPEG 段。
 *
 * @param {Buffer} buf
 * @returns {{quant: Map<number, Uint16Array>, huffman: Map<string, object>,
 *            frame: object, restartInterval: number, scanStart: number}}
 */
function parseSegments(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error('不是合法的 JPEG 文件');
  }

  const quant = new Map();
  const huffman = new Map();
  let frame = null;
  let restartInterval = 0;
  let scanStart = -1;

  let off = 2;
  while (off < buf.length - 1) {
    if (buf[off] !== 0xff) {
      off += 1;
      continue;
    }
    const marker = buf[off + 1];

    // 无长度字段的标记
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      off += 2;
      continue;
    }
    if (marker === 0xd9) break;
    if (marker === 0xda) {
      scanStart = off;
      break;
    }

    const len = buf.readUInt16BE(off + 2);
    const segStart = off + 4;
    const segEnd = off + 2 + len;

    if (marker === 0xdb) {
      // DQT
      let p = segStart;
      while (p < segEnd) {
        const pq = buf[p] >> 4;
        const tq = buf[p] & 0x0f;
        p += 1;
        const table = new Uint16Array(64);
        for (let i = 0; i < 64; i++) {
          if (pq) {
            table[ZIGZAG[i]] = buf.readUInt16BE(p);
            p += 2;
          } else {
            table[ZIGZAG[i]] = buf[p];
            p += 1;
          }
        }
        quant.set(tq, table);
      }
    } else if (marker === 0xc4) {
      // DHT
      let p = segStart;
      while (p < segEnd) {
        const tc = buf[p] >> 4;
        const th = buf[p] & 0x0f;
        p += 1;
        const counts = new Uint8Array(16);
        let total = 0;
        for (let i = 0; i < 16; i++) {
          counts[i] = buf[p + i];
          total += counts[i];
        }
        p += 16;
        const symbols = new Uint8Array(total);
        for (let i = 0; i < total; i++) symbols[i] = buf[p + i];
        p += total;
        huffman.set(`${tc}:${th}`, buildHuffmanLookup(counts, symbols));
      }
    } else if (marker === 0xc0 || marker === 0xc1) {
      // SOF0 / SOF1：baseline
      const precision = buf[segStart];
      const height = buf.readUInt16BE(segStart + 1);
      const width = buf.readUInt16BE(segStart + 3);
      const count = buf[segStart + 5];
      const components = [];
      for (let i = 0; i < count; i++) {
        const base = segStart + 6 + i * 3;
        components.push({
          id: buf[base],
          h: buf[base + 1] >> 4,
          v: buf[base + 1] & 0x0f,
          tq: buf[base + 2],
        });
      }
      frame = { precision, width, height, components };
    } else if (marker === 0xc2) {
      throw new Error('不支持 progressive JPEG（189 的底图是 baseline）');
    } else if (marker === 0xdd) {
      restartInterval = buf.readUInt16BE(segStart);
    }

    off = segEnd;
  }

  if (!frame) throw new Error('JPEG 缺少 SOF0 帧头');
  if (scanStart < 0) throw new Error('JPEG 缺少 SOS 扫描段');
  if (frame.precision !== 8) throw new Error(`不支持的 JPEG 精度：${frame.precision}`);

  return { quant, huffman, frame, restartInterval, scanStart };
}

/**
 * 把 DHT 的 counts/symbols 展开成按码长查表的结构。
 *
 * 解码时按位累积码值，每读一位就查一次 `maxcode`，命中即取出符号，
 * 比逐位走树快得多，也更好写。
 */
function buildHuffmanLookup(counts, symbols) {
  const maxcode = new Int32Array(18).fill(-1);
  const valptr = new Int32Array(17);
  const mincode = new Int32Array(17);

  let code = 0;
  let k = 0;
  for (let len = 1; len <= 16; len++) {
    valptr[len] = k;
    mincode[len] = code;
    code += counts[len - 1];
    k += counts[len - 1];
    maxcode[len] = counts[len - 1] ? code - 1 : -1;
    code <<= 1;
  }
  return { maxcode, valptr, mincode, symbols };
}

/** 熵编码段读取器：处理 0xFF00 填充与重启标记。 */
class BitReader {
  constructor(buf, start) {
    this.buf = buf;
    this.pos = start;
    this.bitBuf = 0;
    this.bitCount = 0;
    this.markerHit = 0;
  }

  /** 读一位；遇到标记返回 -1。 */
  bit() {
    if (this.bitCount === 0) {
      if (this.pos >= this.buf.length) return -1;
      let byte = this.buf[this.pos];
      if (byte === 0xff) {
        const next = this.buf[this.pos + 1];
        if (next === 0x00) {
          // 填充字节，跳过 FF00
          this.pos += 2;
          this.bitBuf = 0xff;
          this.bitCount = 8;
          this.bitCount -= 1;
          return (this.bitBuf >> this.bitCount) & 1;
        }
        // 真标记（RSTn / EOI / 下一段），停止供给
        this.markerHit = next;
        return -1;
      }
      this.pos += 1;
      this.bitBuf = byte;
      this.bitCount = 8;
    }
    this.bitCount -= 1;
    return (this.bitBuf >> this.bitCount) & 1;
  }

  /** 读 n 位。 */
  bits(n) {
    let value = 0;
    for (let i = 0; i < n; i++) {
      const b = this.bit();
      if (b < 0) return value;
      value = (value << 1) | b;
    }
    return value;
  }

  /** 用哈夫曼表解一个符号。 */
  decode(table) {
    let code = 0;
    for (let len = 1; len <= 16; len++) {
      const b = this.bit();
      if (b < 0) return -1;
      code = (code << 1) | b;
      if (table.maxcode[len] >= 0 && code <= table.maxcode[len]) {
        const index = table.valptr[len] + code - table.mincode[len];
        return table.symbols[index] ?? -1;
      }
    }
    return -1;
  }

  /** 跳过重启标记。 */
  alignToMarker() {
    this.bitCount = 0;
    while (this.pos < this.buf.length - 1) {
      if (this.buf[this.pos] === 0xff && this.buf[this.pos + 1] !== 0x00) {
        return;
      }
      this.pos += 1;
    }
  }
}

/** 扩展符号位：JPEG 的 VLI 编码。 */
function extend(value, bits) {
  if (bits === 0) return 0;
  return value < 1 << (bits - 1) ? value - (1 << bits) + 1 : value;
}

/** AAN IDCT 的蝶形系数。 */
const FIX_0_298 = 0.298631336;
const FIX_0_390 = 0.390180644;
const FIX_0_541 = 0.541196100;
const FIX_0_765 = 0.765366865;
const FIX_0_899 = 0.899976223;
const FIX_1_175 = 1.175875602;
const FIX_1_501 = 1.501321110;
const FIX_1_847 = 1.847759065;
const FIX_1_961 = 1.961570560;
const FIX_2_053 = 2.053119869;
const FIX_2_562 = 2.562915447;
const FIX_3_072 = 3.072711026;

/**
 * 8x8 反离散余弦变换（jpeg-js 等实现使用的提升式整数 IDCT 等价形式）。
 *
 * ## 为什么不用先前的 AAN 蝶形
 *
 * 之前那版抄了简化蝶形，但漏了 AAN 的输出缩放因子，解出来的图色偏严重
 * （实测与 PIL 逐字节平均差 56）。这里改用「两趟 1D IDCT + 显式归一化」的
 * 直白形式：先对每行做一维变换，再对每列做，系数用标准余弦基，
 * 结果乘 1/8 归一化。虽然比快速算法慢，但一眼可验证，且对这个尺寸
 * （310x155）完全够快。
 *
 * @param {Float32Array} block 64 个反量化后的系数（自然顺序）
 * @param {Float32Array} out 64 个输出样本
 */
function idct8x8(block, out) {
  const tmp = IDCT_TMP;
  const basis = IDCT_BASIS;

  // 第一趟：行（x 方向）
  for (let y = 0; y < 8; y++) {
    const base = y * 8;
    for (let x = 0; x < 8; x++) {
      let sum = 0;
      for (let u = 0; u < 8; u++) {
        const coef = block[base + u];
        if (coef !== 0) sum += coef * basis[u * 8 + x];
      }
      tmp[base + x] = sum;
    }
  }

  // 第二趟：列（y 方向）
  //
  // 归一化就藏在这两趟里：标准二维 IDCT 的系数是
  //   (1/4) Σu Σv C(u)C(v) F(u,v) cos_u(x) cos_v(y)
  // 而 basis 里每项已带 (C/2)，两趟相乘正好凑出 C(u)C(v)/4，
  // 所以这里**不需要**再额外除任何常数。
  for (let x = 0; x < 8; x++) {
    for (let y = 0; y < 8; y++) {
      let sum = 0;
      for (let v = 0; v < 8; v++) {
        const coef = tmp[v * 8 + x];
        if (coef !== 0) sum += coef * basis[v * 8 + y];
      }
      out[y * 8 + x] = sum;
    }
  }
}

/**
 * 预计算一维 IDCT 的基函数矩阵（8x8）。
 *
 * basis[v*8 + x] = C(v)/2 * cos((2x+1)vπ/16)，其中 C(0)=1/√2，其余为 1。
 * 两趟各乘一次，乘起来就是标准二维 IDCT 的 C(u)C(v)/4 归一化。
 */
const IDCT_BASIS = (() => {
  const m = new Float64Array(64);
  for (let v = 0; v < 8; v++) {
    const c = v === 0 ? Math.SQRT1_2 : 1;
    for (let x = 0; x < 8; x++) {
      m[v * 8 + x] = (c / 2) * Math.cos(((2 * x + 1) * v * Math.PI) / 16);
    }
  }
  return m;
})();

const IDCT_TMP = new Float32Array(64);

/**
 * 解码 baseline JPEG 为 RGB。
 *
 * @param {Buffer} buf
 * @returns {{width: number, height: number, channels: 3, data: Uint8Array}}
 */
export function decodeJpeg(buf) {
  const { quant, huffman, frame, restartInterval, scanStart } = parseSegments(buf);
  const { width, height, components } = frame;

  // 每个分量的采样因子决定 MCU 尺寸。
  let hMax = 1;
  let vMax = 1;
  for (const c of components) {
    hMax = Math.max(hMax, c.h);
    vMax = Math.max(vMax, c.v);
  }
  const mcuWidth = hMax * 8;
  const mcuHeight = vMax * 8;
  const mcuCols = Math.ceil(width / mcuWidth);
  const mcuRows = Math.ceil(height / mcuHeight);

  // 每个分量一块完整平面的尺寸（按采样分辨率）
  const planes = components.map((c) => {
    const w = mcuCols * c.h * 8;
    const h = mcuRows * c.v * 8;
    return { width: w, height: h, data: new Uint8Array(w * h) };
  });

  // 解析 SOS
  let off = scanStart;
  const sosLen = buf.readUInt16BE(off + 2);
  const sosStart = off + 4;
  const scanCount = buf[sosStart];
  const scanComponents = [];
  for (let i = 0; i < scanCount; i++) {
    const id = buf[sosStart + 1 + i * 2];
    const tables = buf[sosStart + 2 + i * 2];
    const index = components.findIndex((c) => c.id === id);
    if (index < 0) throw new Error(`JPEG 扫描段引用了不存在的分量 ${id}`);
    scanComponents.push({ index, dc: tables >> 4, ac: tables & 0x0f });
  }

  const reader = new BitReader(buf, off + 2 + sosLen);

  const preds = new Int32Array(components.length);
  const block = new Float32Array(64);
  const spatial = new Float32Array(64);

  let mcuSinceRestart = 0;

  for (let mcuY = 0; mcuY < mcuRows; mcuY++) {
    for (let mcuX = 0; mcuX < mcuCols; mcuX++) {
      if (restartInterval > 0 && mcuSinceRestart === restartInterval) {
        reader.alignToMarker();
        // 跳过 RSTn 标记
        if (reader.pos < buf.length - 1 && buf[reader.pos] === 0xff) {
          reader.pos += 2;
        }
        reader.bitCount = 0;
        preds.fill(0);
        mcuSinceRestart = 0;
      }
      mcuSinceRestart += 1;

      for (const sc of scanComponents) {
        const comp = components[sc.index];
        const plane = planes[sc.index];
        const dcTable = huffman.get(`0:${sc.dc}`);
        const acTable = huffman.get(`1:${sc.ac}`);
        if (!dcTable || !acTable) throw new Error('JPEG 缺少哈夫曼表');

        const qTable = quant.get(comp.tq);
        if (!qTable) throw new Error('JPEG 缺少量化表');

        for (let by = 0; by < comp.v; by++) {
          for (let bx = 0; bx < comp.h; bx++) {
            block.fill(0);

            // DC
            const dcLen = reader.decode(dcTable);
            if (dcLen < 0) throw new Error('JPEG 熵数据提前结束（DC）');
            const dcDiff = dcLen === 0 ? 0 : extend(reader.bits(dcLen), dcLen);
            preds[sc.index] += dcDiff;
            block[0] = preds[sc.index] * qTable[0];

            // AC
            let k = 1;
            while (k < 64) {
              const rs = reader.decode(acTable);
              if (rs < 0) throw new Error('JPEG 熵数据提前结束（AC）');
              if (rs === 0) break; // EOB
              const run = rs >> 4;
              const size = rs & 0x0f;
              if (size === 0) {
                if (run === 15) {
                  k += 16;
                  continue;
                }
                break;
              }
              k += run;
              if (k > 63) break;
              const value = extend(reader.bits(size), size);
              block[ZIGZAG[k]] = value * qTable[ZIGZAG[k]];
              k += 1;
            }

            // IDCT
            idct8x8(block, spatial);

            // 写回平面
            const px = (mcuX * comp.h + bx) * 8;
            const py = (mcuY * comp.v + by) * 8;
            for (let y = 0; y < 8; y++) {
              const rowBase = (py + y) * plane.width + px;
              const sBase = y * 8;
              for (let x = 0; x < 8; x++) {
                let v = Math.round(spatial[sBase + x] + 128);
                if (v < 0) v = 0;
                else if (v > 255) v = 255;
                plane.data[rowBase + x] = v;
              }
            }
          }
        }
      }
    }
  }

  // 上采样 + 色彩转换
  const out = new Uint8Array(width * height * 3);
  const isColor = components.length >= 3;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;

      if (!isColor) {
        const p = planes[0];
        const v = p.data[(y * p.width) + x] ?? 0;
        out[o] = v;
        out[o + 1] = v;
        out[o + 2] = v;
        continue;
      }

      const values = [0, 0, 0];
      for (let ci = 0; ci < 3; ci++) {
        const comp = components[ci];
        const p = planes[ci];
        // 最近邻上采样：按采样比缩放坐标
        const sx = Math.floor((x * comp.h) / hMax);
        const sy = Math.floor((y * comp.v) / vMax);
        const px = Math.min(sx, p.width - 1);
        const py = Math.min(sy, p.height - 1);
        values[ci] = p.data[py * p.width + px] ?? 0;
      }

      const [yy, cb, cr] = values;
      const r = yy + 1.402 * (cr - 128);
      const g = yy - 0.344136 * (cb - 128) - 0.714136 * (cr - 128);
      const b = yy + 1.772 * (cb - 128);

      out[o] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
      out[o + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
      out[o + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
    }
  }

  return { width, height, channels: 3, data: out };
}

/** 判断一段字节是不是 JPEG。 */
export function isJpeg(buf) {
  return Buffer.isBuffer(buf) && buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8;
}

/** 判断一段字节是不是 PNG。 */
export function isPng(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length > 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  );
}