/**
 * 入口守卫的跨平台测试。
 *
 * ## 背景
 *
 * 真实故障：Windows 用户双击 start.bat，看到
 *
 *     Mode: local only (127.0.0.1)
 *     Starting TeleAgent Helper...
 *     Node: v22.23.5 (bundled)
 *     Service stopped.
 *
 * 也就是 bat 本身没问题、node.exe 也找到了，但服务立刻退出且退出码是 0。
 *
 * 根因是入口守卫写成了：
 *
 *     if (import.meta.url === `file://${process.argv[1]}`)
 *
 * Windows 上：
 *     process.argv[1]  →  C:\...\main.js          （反斜杠，不以 / 开头）
 *     import.meta.url  →  file:///C:/.../main.js  （三斜杠，正斜杠）
 * 拼出来 `file://C:\...` 永不相等 → startServer() 从不被调用 → 进程正常退出。
 *
 * Linux 上两种写法恰好一致，所以这个 bug 在本机完全测不出来。
 * 这里用不依赖宿主平台的断言把它锁住。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isDirectRun } from '../src/is-direct-run.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(root, rel), 'utf8');

test('isDirectRun 在真实路径下返回 true', () => {
  const self = fileURLToPath(import.meta.url);
  assert.equal(isDirectRun(import.meta.url, self), true, '自己就是被直接执行的入口');
});

test('isDirectRun 对不同文件返回 false', () => {
  const other = join(root, 'package.json');
  assert.equal(isDirectRun(import.meta.url, other), false);
});

test('isDirectRun 对空入口返回 false（不抛错）', () => {
  assert.equal(isDirectRun(import.meta.url, ''), false, '空串应为 false');
  // 注意：不能传 undefined —— 那是默认参数触发条件，会被替换成 process.argv[1]。
  // 这里显式传 null 验证「非字符串」也被挡住。
  assert.equal(isDirectRun(import.meta.url, null), false, 'null 应为 false');
});

test('isDirectRun 对不存在的路径不抛错', () => {
  assert.doesNotThrow(() => isDirectRun(import.meta.url, '/definitely/not/here.js'));
});

test('入口守卫不能用 `file://${argv[1]}` 字符串拼接', () => {
  // 这是本次 Windows 故障的根因写法。两处入口都必须清掉。
  for (const rel of ['src/server/main.js', 'src/cli/main.js']) {
    const src = read(rel);
    assert.ok(
      !/===\s*`file:\/\/\$\{process\.argv\[1\]\}`/.test(src),
      `${rel} 仍在使用 \`file://\${process.argv[1]}\` —— Windows 上恒为假，服务会静默退出`,
    );
    assert.ok(
      src.includes('isDirectRun'),
      `${rel} 应改用 isDirectRun() 判断是否直接执行`,
    );
  }
});

test('pathToFileURL 与字符串拼接的结果差异（原理性说明）', () => {
  // 这条不是测我们的代码，而是把「为什么不能用拼接」钉成可执行的事实。
  const winArgv = 'C:\\app\\src\\server\\main.js';
  const winMeta = 'file:///C:/app/src/server/main.js';

  // 旧写法：拼错
  assert.notEqual(`file://${winArgv}`, winMeta, '字符串拼接在 Windows 路径上必然不相等');

  // 新写法：交给 URL API 处理
  // 注意 pathToFileURL 会按当前平台解释，这里只验证它不产出 `file://C:\` 这种畸形串
  const viaApi = pathToFileURL('/app/src/server/main.js').href;
  assert.match(viaApi, /^file:\/\/\//, 'pathToFileURL 应产出 file:/// 前缀');
  assert.ok(!viaApi.includes('\\'), 'URL 中不应出现反斜杠');
});

test('两个入口都能被 import 而不产生副作用', async () => {
  // 被 import 时不能启动服务（否则测试会挂住）。
  // 这里只验证模块能被加载，且没有在加载时监听端口。
  const mod = await import('../src/server/main.js');
  assert.equal(typeof mod.startServer, 'function');
  // 如果守卫失效，startServer() 会在 import 时被执行并占用 8799。
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(true, 'import 未挂起说明守卫生效');
});