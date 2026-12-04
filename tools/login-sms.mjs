/**
 * 短信登录两步走（跨进程）。
 *
 * ## 为什么需要它
 *
 * 「发码」和「提交验证码」之间隔着人工输入验证码的时间。
 * 一个进程从头跑到尾会把这段时间卡在内存里，用户拿到验证码后
 * 还得回到那个还活着的进程 —— 实际不可用。
 *
 * 这个脚本把两步拆开，中间用磁盘上的会话文件衔接：
 *
 *   node tools/login-sms.mjs send <手机号>
 *   node tools/login-sms.mjs verify <验证码>
 *
 * 会话文件默认 /tmp/sms-session.json，可用 --session 指定。
 * 里面只有本轮登录的参数与 cookie，不含密码。
 */
import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { sendSmsCode, completeSmsLogin, SmsLoginSession } from '../src/teleagent/smslogin.js';

const args = process.argv.slice(2);
const action = args[0];
const value = args[1];
const sessionPath = (() => {
  const i = args.indexOf('--session');
  return i >= 0 && args[i + 1] ? args[i + 1] : '/tmp/sms-session.json';
})();

const log = (msg) => console.log(`  · ${msg}`);

/** 打印会话摘要，便于确认状态接上了。 */
function describe(session) {
  console.log(`  phone:      ${session.phone}`);
  console.log(`  appId:      ${session.appId}`);
  console.log(`  lt:         ${session.lt ? `${session.lt.slice(0, 24)}…` : '(空)'}`);
  console.log(`  reqId:      ${session.reqId || '(空)'}`);
  console.log(`  pageKey:    ${session.pageKey}`);
  console.log(`  pre:        ${JSON.stringify(session.pre)}`);
  console.log(`  cookie 数:  ${session.jar.store.size}`);
  const age = Math.round((Date.now() - session.createdAt) / 1000);
  console.log(`  会话年龄:   ${age} 秒`);
}

async function doSend(phone) {
  if (!phone) {
    console.log('用法: node tools/login-sms.mjs send <手机号>');
    process.exit(1);
  }

  console.log(`=== 发码到 ${phone} ===`);
  const session = await sendSmsCode({ phone, onProgress: log });

  writeFileSync(sessionPath, JSON.stringify(session.toJSON()), { mode: 0o600 });
  console.log(`\n✓ 发码成功，会话已存到 ${sessionPath}`);
  describe(session);
  console.log('\n下一步：node tools/login-sms.mjs verify <验证码>');
}

async function doVerify(code) {
  if (!code) {
    console.log('用法: node tools/login-sms.mjs verify <验证码>');
    process.exit(1);
  }
  if (!existsSync(sessionPath)) {
    console.log(`会话文件不存在：${sessionPath}`);
    console.log('先跑 send。');
    process.exit(1);
  }

  const raw = JSON.parse(readFileSync(sessionPath, 'utf8'));
  const session = SmsLoginSession.fromJSON(raw);
  session.progress = log;

  console.log('=== 从磁盘恢复会话 ===');
  describe(session);

  if (!session.isFresh()) {
    console.log('\n✗ 会话已超过有效期，需要重新发码。');
    process.exit(1);
  }

  console.log(`\n=== 提交验证码 ${code} ===`);
  let result;
  try {
    result = await completeSmsLogin(session, code, { onProgress: log });
  } catch (err) {
    console.log(`\n✗ 失败`);
    console.log(`  code:    ${err.code}`);
    console.log(`  message: ${err.message}`);
    if (err.details) console.log(`  details: ${JSON.stringify(err.details).slice(0, 500)}`);
    process.exit(1);
  }

  console.log('\n=== 登录成功 ===');
  console.log(`  token:   ${result.token ? `${result.token.slice(0, 48)}…` : '(空)'}`);
  console.log(`  长度:    ${result.token?.length ?? 0}`);
  console.log(`  cookies: ${result.cookies?.length ?? 0} 个`);
  for (const c of (result.cookies || []).slice(0, 15)) {
    console.log(`    ${String(c.domain).padEnd(22)} ${c.name}`);
  }

  // 成功后会话文件没用了，删掉避免残留
  try {
    unlinkSync(sessionPath);
  } catch {
    // 删不掉不影响结果
  }
  console.log(`\n（会话文件已清理）`);
}

if (action === 'send') await doSend(value);
else if (action === 'verify') await doVerify(value);
else {
  console.log('用法:');
  console.log('  node tools/login-sms.mjs send <手机号>');
  console.log('  node tools/login-sms.mjs verify <验证码>');
  console.log('\n可选: --session <路径>  指定会话文件（默认 /tmp/sms-session.json）');
}