/**
 * 启动脚本的「转译」约束测试。
 *
 * 起因是 Windows 上真实发生的故障：双击 start.bat，窗口输出一堆乱码后一闪
 * 就退。根因有两条，都不是「看起来能跑」能发现的：
 *
 *  1. 文件是 UTF-8 存的中文，但 cmd.exe 按字节解析批处理、不做 UTF-8 解码。
 *     中文变成 3 字节乱码，多字节序列被从中间切开时会吞掉行尾，导致
 *     `goto` 的标签匹配不上 —— 脚本中途退出。
 *
 *  2. 文件是 LF 行尾。cmd 的 goto/label 在 LF 下解析不可靠。
 *
 * 所以约束是硬的：.bat 必须 **纯 ASCII + CRLF**，.sh 必须 **LF**。
 * 这两条一旦被编辑器或 git 改回去，用户就是「双击没反应」，
 * 而且报不出任何有用信息 —— 必须用测试守住。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 读成 Buffer，避免 Node 帮我们做任何解码。 */
const raw = (name) => readFileSync(join(root, name));

test('start.bat 必须是纯 ASCII', () => {
  const buf = raw('start.bat');
  const bad = [];
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] > 127) bad.push({ offset: i, byte: buf[i] });
  }
  assert.deepEqual(
    bad.slice(0, 5),
    [],
    `start.bat 含 ${bad.length} 个非 ASCII 字节。cmd 不解析 UTF-8，` +
      '中文必须改成运行时由 node 输出，文件本身保持 ASCII。',
  );
});

test('start.bat 必须是 CRLF 行尾', () => {
  const buf = raw('start.bat');
  const crlf = buf.toString('binary').split('\r\n').length - 1;
  const lf = buf.toString('binary').split('\n').length - 1;
  assert.ok(crlf > 0, 'start.bat 完全没有 CRLF —— cmd 的 goto 在纯 LF 下不可靠');
  assert.equal(lf - crlf, 0, `start.bat 有 ${lf - crlf} 个裸 LF，必须全部是 CRLF`);
});

test('start.bat 不带 BOM', () => {
  const buf = raw('start.bat');
  assert.ok(
    !(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf),
    'start.bat 不能有 UTF-8 BOM —— cmd 会把 BOM 当成命令的一部分',
  );
});

test('start.bat 不能全局 chcp 65001', () => {
  // 全局 chcp 65001 正是当初乱码的原因：切了代码页但文件还是 UTF-8 字节，
  // 解析器照样按字节切。现在的做法是不切，输出中文交给 node。
  const text = raw('start.bat').toString('ascii');
  const lines = text.split('\r\n').filter((line) => !line.trim().startsWith('REM'));
  const offenders = lines.filter((line) => /^\s*chcp\s+65001/i.test(line));
  // 允许在 :say 里局部切换（前后有 chcp 恢复），所以只要求它不在文件开头附近。
  const atTop = offenders.filter((line) => {
    const index = text.indexOf(line);
    return index >= 0 && index < text.indexOf('cd /d');
  });
  assert.deepEqual(atTop, [], '文件开头不能 chcp 65001，否则批处理自身解析会错位');
});

test('start.sh 必须是 LF 行尾', () => {
  const buf = raw('start.sh');
  assert.ok(
    !buf.toString('binary').includes('\r\n'),
    'start.sh 含 CRLF —— shebang 行尾会多一个 \\r，报 bad interpreter',
  );
});

test('start.sh 首行 shebang 干净', () => {
  const first = raw('start.sh').toString('binary').split('\n')[0];
  assert.equal(first, '#!/usr/bin/env bash', 'shebang 行不能有多余字符（含 \\r）');
});

test('.gitattributes 固定了两类脚本的行尾', () => {
  const path = join(root, '.gitattributes');
  assert.ok(existsSync(path), '缺少 .gitattributes，行尾会被各平台 git 配置随意改动');
  const text = readFileSync(path, 'utf8');

  // .bat 必须用 `-text`（彻底关掉转换）。
  //
  // 用 `text eol=crlf` 是不够的：那只控制检出方向，`git add` 时仍会把
  // 工作区的 CRLF 归一化成 LF 存进仓库，别人 clone 下来就是 LF。
  assert.match(text, /^\*\.bat\s+-text$/m, '*.bat 应为 -text（不做任何行尾转换）');
  assert.match(text, /^\*\.sh\s+text\s+eol=lf$/m, '*.sh 应固定为 lf');
});

test('.gitattributes 的默认规则必须写在特例之前', () => {
  // git 同一属性的规则是「后面的覆盖前面的」。`* text=auto eol=lf`
  // 如果写在 `*.bat -text` 后面，就会把 .bat 的特例吃掉 —— 这个坑真踩过。
  const text = readFileSync(join(root, '.gitattributes'), 'utf8');
  const lines = text.split('\n');
  const wildcard = lines.findIndex((l) => /^\*\s+text=auto/.test(l));
  const batRule = lines.findIndex((l) => /^\*\.bat\s+-text/.test(l));

  assert.ok(wildcard >= 0, '应有 `* text=auto` 默认规则');
  assert.ok(batRule >= 0, '应有 `*.bat -text` 特例');
  assert.ok(
    wildcard < batRule,
    `默认规则必须写在特例之前，否则特例会失效（当前 * 在第 ${wildcard} 行，*.bat 在第 ${batRule} 行）`,
  );
});

test('start.bat 的 goto 目标都存在', () => {
  // 标签拼错在 Windows 上是静默失败：goto 找不到标签就走到文件末尾退出，
  // 表现和"闪退"一模一样，极难排查。
  const text = raw('start.bat').toString('ascii');
  const labels = new Set(
    [...text.matchAll(/^:([A-Za-z_][\w-]*)\s*$/gm)].map((m) => m[1].toLowerCase()),
  );
  const gotos = [...text.matchAll(/goto\s+:?([A-Za-z_][\w-]*)/gi)]
    .map((m) => m[1].toLowerCase())
    // `goto :eof` 是 cmd 的内建目标（跳到文件末尾），不需要对应标签。
    .filter((target) => target !== 'eof');

  assert.ok(gotos.length > 0, '应该有 goto');
  const missing = [...new Set(gotos)].filter((target) => !labels.has(target));
  assert.deepEqual(missing, [], `这些 goto 目标没有对应标签：${missing.join(', ')}`);
});

test('start.bat 启动的是 main.js 且带上参数', () => {
  const text = raw('start.bat').toString('ascii');
  assert.match(text, /src\\server\\main\.js/, '应启动 src\\server\\main.js');
  assert.match(text, /--port/, '应传 --port');
  // 端口默认值要和 start.sh 一致，否则两个平台行为不同。
  assert.match(text, /set "PORT=8799"/, '默认端口应与 start.sh 一致（8799）');
});
