/**
 * 极简 PNG 解码器（只用 zlib + 手动滤波）。
 *
 * 为什么自己写而不是引 pngjs：项目坚持零依赖，而验证码背景图是标准 8bit
 * RGB/RGBA 非隔行 PNG，解码路径很短。真要遇到 16bit 或隔行图会显式报错，
 * 而不是悄悄给出错误像素。
 */

import { inflateSync } from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * @typedef {object} DecodedImage
 * @property {number} width
 * @property {number} height
 * @property {number} channels 3=RGB, 4=RGBA
 * @property {Buffer} data 逐像素排列
 */

/** 把 PNG 的 8bit 数据按 filter 类型还原。 */
function unfilter(raw, width, height, channels) {
  const stride = width * channels;
  const out = Buffer.alloc(stride * height);
  let pos = 0;
  let prev = Buffer.alloc(stride);

  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos];
    pos += 1;
    const line = raw.subarray(pos, pos + stride);
    pos += stride;
    const cur = Buffer.alloc(stride);

    for (let x = 0; x < stride; x += 1) {
      const rawByte = line[x];
      const left = x >= channels ? cur[x - channels] : 0;
      const up = prev[x];
      const upLeft = x >= channels ? prev[x - channels] : 0;
      let value;
      switch (filter) {
        case 0:
          value = rawByte;
          break;
        case 1:
          value = rawByte + left;
          break;
        case 2:
          value = rawByte + up;
          break;
        case 3:
          value = rawByte + ((left + up) >> 1);
          break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
          value = rawByte + predictor;
          break;
        }
        default:
          throw new Error(`不支持的 PNG filter 类型：${filter}`);
      }
      cur[x] = value & 0xff;
    }
    cur.copy(out, y * stride);
    prev = cur;
  }
  return out;
}

/**
 * 解码 PNG。
 *
 * @param {Buffer} buffer
 * @returns {DecodedImage}
 */
export function decodePng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 8) {
    throw new Error('PNG 数据为空');
  }
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('不是合法的 PNG 文件');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];

  while (offset + 8 <= buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > buffer.length) throw new Error('PNG 数据块越界');
    const data = buffer.subarray(dataStart, dataEnd);

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4; // 跳过 CRC
  }

  if (!width || !height) throw new Error('PNG 缺少 IHDR');
  if (bitDepth !== 8) throw new Error(`不支持的位深：${bitDepth}（只支持 8bit）`);
  if (interlace !== 0) throw new Error('不支持隔行扫描 PNG');

  let channels;
  switch (colorType) {
    case 2:
      channels = 3;
      break;
    case 6:
      channels = 4;
      break;
    case 0:
      channels = 1;
      break;
    case 4:
      channels = 2;
      break;
    default:
      throw new Error(`不支持的颜色类型：${colorType}`);
  }

  const inflated = inflateSync(Buffer.concat(idat));
  const pixels = unfilter(inflated, width, height, channels);
  return { width, height, channels, data: pixels };
}

/** 从解码后的图像取像素；越界返回全透明。 */
export function pixelAt(image, x, y) {
  if (x < 0 || y < 0 || x >= image.width || y >= image.height) {
    return { r: 0, g: 0, b: 0, a: 0 };
  }
  const index = (y * image.width + x) * image.channels;
  const data = image.data;
  switch (image.channels) {
    case 4:
      return { r: data[index], g: data[index + 1], b: data[index + 2], a: data[index + 3] };
    case 3:
      return { r: data[index], g: data[index + 1], b: data[index + 2], a: 255 };
    case 1:
      return { r: data[index], g: data[index], b: data[index], a: 255 };
    case 2:
      return { r: data[index], g: data[index], b: data[index], a: data[index + 1] };
    default:
      return { r: 0, g: 0, b: 0, a: 0 };
  }
}

export { PNG_SIGNATURE };