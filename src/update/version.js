/**
 * 版本比较与平台标识。
 *
 * 这几件事在「检查更新」「下载对应包」两处都要用，单独放一份，
 * 避免两边各写一套然后慢慢漂移。
 */

/**
 * 把 `1.2.3` / `v1.2.3` 解析成数字数组。
 *
 * 只取数字段：`1.2.3-beta.1` 里的 `beta` 会被丢掉。本项目只用纯
 * `x.y.z` 版本号，够用；真要支持预发布再补。
 *
 * @param {string} value
 * @returns {number[]}
 */
export function parseVersion(value) {
  const text = String(value ?? '').trim().replace(/^v/i, '');
  if (!text) return [];
  const head = text.split(/[-+]/)[0];
  return head
    .split('.')
    .map((part) => Number.parseInt(part, 10))
    .map((n) => (Number.isFinite(n) ? n : 0));
}

/**
 * 比较两个版本。
 *
 * @returns {number} a < b 返回 -1，相等 0，a > b 返回 1
 */
export function compareVersion(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  const len = Math.max(left.length, right.length);
  for (let i = 0; i < len; i++) {
    const x = left[i] ?? 0;
    const y = right[i] ?? 0;
    if (x < y) return -1;
    if (x > y) return 1;
  }
  return 0;
}

/**
 * 当前运行环境对应的发布包标识。
 *
 * 必须与 `scripts/bundle.mjs` 的 TARGETS 表保持一致 —— 那边是打包时
 * 生成的名字，这边是下载时找的名字，对不上就 404。
 *
 * @returns {string | null} 例如 `linux-x64`；不支持的组合返回 null
 */
export function currentTarget() {
  const key = `${process.platform}-${process.arch}`;
  const supported = {
    'linux-x64': 'linux-x64',
    'linux-arm64': 'linux-arm64',
    'darwin-x64': 'darwin-x64',
    'darwin-arm64': 'darwin-arm64',
    'win32-x64': 'win32-x64',
    'win32-arm64': 'win32-arm64',
    'win32-ia32': 'win32-ia32',
  };
  return supported[key] ?? null;
}

/** 当前平台是 Windows 吗（决定用 zip 还是 tar.gz）。 */
export function isWindows() {
  return process.platform === 'win32';
}

/**
 * 发布包的文件名与压缩格式。
 *
 * Windows 出 zip（资源管理器双击就能解），其余出 tar.gz。
 *
 * @param {string} version
 * @param {string} target
 * @returns {{name: string, ext: 'zip'|'tar.gz'}}
 */
export function assetName(version, target) {
  const v = String(version).replace(/^v/i, '');
  const ext = target.startsWith('win32') ? 'zip' : 'tar.gz';
  return { name: `teleagent-helper-${v}-${target}.${ext}`, ext };
}