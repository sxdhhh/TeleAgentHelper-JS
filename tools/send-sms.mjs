/** 发码验证：直接调用模块，打印关键参数。 */
import { sendSmsCode } from '../src/teleagent/smslogin.js';

const phone = process.argv[2];
if (!phone) {
  console.log('用法: node tools/send-sms.mjs <手机号>');
  process.exit(1);
}

try {
  const s = await sendSmsCode({
    phone,
    onProgress: (msg) => console.log(`  · ${msg}`),
  });
  console.log('\n✓ 发码成功');
  console.log(`  captchaFree:  ${s.captchaFree}`);
  console.log(`  appId:        ${s.appId}`);
  console.log(`  pageKey:      ${s.pageKey}`);
  console.log(`  accountType:  ${s.accountType}`);
  console.log(`  clientType:   ${s.clientType}`);
  console.log(`  isOauth2:     ${s.isOauth2}`);
  console.log(`  paramId:      ${s.paramId ? `${s.paramId.slice(0, 20)}…` : '(空)'}`);
  console.log(`  returnUrl:    ${String(s.returnUrl).slice(0, 80)}`);
  console.log(`  pre:          ${JSON.stringify(s.pre)}`);
  console.log(`  pubKey 长度:  ${s.publicKey.length}`);
  console.log(`  密文长度:     ${s.encryptedPhone.length}`);
  console.log(`  cookie 数:    ${s.jar.store.size}`);
} catch (err) {
  console.log(`\n✗ 失败: ${err.code} ${err.message}`);
  process.exit(1);
}