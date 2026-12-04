/**
 * 判断当前模块是否被「直接执行」（而不是被 import）。
 *
 * ## 为什么需要这个
 *
 * 常见写法 `import.meta.url === \`file://${process.argv[1]}\`` 在
 * Linux/macOS 上碰巧成立，在 **Windows 上恒为假**：
 *
 *   process.argv[1]  →  C:\Users\me\app\src\server\main.js
 *                       （反斜杠，且不以 / 开头）
 *   import.meta.url  →  file:///C:/Users/me/app/src/server/main.js
 *                       （正斜杠，file:// 后有三个斜杠）
 *
 * 拼出来是 `file://C:\Users\...`，永远不等于后者。
 * 后果是主函数从不被调用，Node 正常退出（exit code 0）——
 * 用户看到的是「双击脚本，窗口一闪就没了，还没任何报错」。
 * 这个 bug 在 Linux 上完全测不出来，因为两种写法结果恰好一致。
 *
 * ## 正确做法
 *
 * 把两边都还原成**文件系统路径**再比较。这样不依赖 URL 的写法差异，
 * 并且能正确处理相对路径与符号链接。
 */

import { fileURLToPath, pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';

/**
 * @param {string} moduleUrl 模块的 `import.meta.url`
 * @param {string} [entry] 入口路径，默认 `process.argv[1]`
 * @returns {boolean} 是否被直接执行
 */
export function isDirectRun(moduleUrl, entry = process.argv[1]) {
  // 空/非字符串入口一律视为「不是直接执行」。
  //
  // 不能只判断 falsy 就完事：`''` 是 falsy 但会漏下去，而
  // `pathToFileURL('')` 会把空串解析成**当前工作目录**，导致 fallback 分支
  // 误判为 true。测试里正是这么抓到的。
  if (typeof entry !== 'string' || entry.length === 0) return false;

  try {
    // 都解析成真实路径（跟随符号链接），避免软链接场景误判。
    return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    // 路径拿不到（被打包器改写、文件已删等）时，退化为 URL 比较。
    // 注意这里必须用 pathToFileURL 而不是字符串拼接 —— 后者正是上面那个坑。
    try {
      return moduleUrl === pathToFileURL(entry).href;
    } catch {
      return false;
    }
  }
}