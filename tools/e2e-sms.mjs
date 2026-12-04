/**
 * 短信登录端到端验证（交互式）。
 *
 * 用法：
 *   node tools/e2e-sms.mjs <手机号>
 *
 * 流程：发码 → 等待在终端输入验证码 → 提交 → 换票。
 * 验证码从 stdin 读一行，方便用 terminal_input 喂进去。
 */

import readline from 'node:readline';
import { sendSmsCode, completeSmsLogin } from '../src/teleagent/smslogin.js';

const phone = process.argv[2];
if (!phone) {
  console.log('用法: node tools/e2e-sms.mjs <手机号>');
  process.exit(1);
}

const log = (msg) => console.log(`  · ${msg}`);

console.log(`\n=== 1) 发码到 ${phone} ===`);
const session = await sendSmsCode(phone, { onProgress: log });
console.log(`  ✓ 已发送（captchaFree=${session.captchaFree}）`);

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const code = await new Promise((resolve) => {
  rl.question('\n请输入收到的验证码（6 位数字）: ', (answer) => {
    rl.close();
    resolve(answer.trim());
  });
});

if (!code) {
  console.log('没输入验证码，退出。');
  process.exit(1);
}

console.log(`\n=== 2) 提交验证码 ${code} ===`);
let result;
try {
  result = await completeSmsLogin(session, code, { onProgress: log });
} catch (err) {
  console.log(`\n✗ 失败`);
  console.log(`  code:    ${err.code}`);
  console.log(`  message: ${err.message}`);
  if (err.details) console.log(`  details: ${JSON.stringify(err.details).slice(0, 400)}`);
  process.exit(1);
}

console.log('\n=== 3) 结果 ===');
console.log(`  token:   ${result.token ? `${result.token.slice(0, 40)}… (长度 ${result.token.length})` : '(空)'}`);
console.log(`  cookies: ${result.cookies?.length ?? 0} 个`);
if (result.cookies?.length) {
  for (const c of result.cookies.slice(0, 12)) {
    console.log(`    ${String(c.domain).padEnd(22)} ${c.name}`);
  }
}