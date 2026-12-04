/**
 * 把 189 验证码原件存盘，供 JPEG 解码器比对用。
 *
 * 输出：
 *   /tmp/cap/bg.jpg     底图原件
 *   /tmp/cap/front.png  拼图块原件
 *   /tmp/cap/meta.json  token 等
 */
import crypto from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { encodeKeepColon, SmsLoginSession } from '../src/teleagent/smslogin.js';

const S189_ORIGIN = 'https://open.e.189.cn';
const LOGIN_ORIGIN = 'https://www.teleai.com.cn';
const AGENT_ORIGIN = 'https://agent.teleai.com.cn';
const CAPTCHA_PUBKEY =
  'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDky91Sokyr2UI/K87VMiZp/Pmiggg4fFKgclUZoPCoO+FvdeU/wSvv59Z6fEZi4Uvtzzv5UqCMfFRykokoiGSq8B3X1kr24RbtsWif/+pxfRDCA8tXw3V2DIZ/a03tg8BBgQLpdWuwTmM1448WFIs5O9pyFgjKDFoo5cWvs88HBQIDAQAB';

function newEnvelope(plain) {
  const key = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-128-cbc', key, key);
  const cipherText = Buffer.concat([cipher.update(plain), cipher.final()]);
  const pub = crypto.createPublicKey({
    key: Buffer.from(CAPTCHA_PUBKEY, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const encryptedKey = crypto.publicEncrypt(
    { key: pub, padding: crypto.constants.RSA_PKCS1_PADDING },
    Buffer.from(key.toString('base64'), 'utf8'),
  );
  const alphabet = '0123456789abcdefghijklmnopqrstuvwxyz';
  let reqId = '';
  for (const b of crypto.randomBytes(32)) reqId += alphabet[b % 36];
  return { pb: cipherText.toString('hex').toUpperCase(), cp: encryptedKey.toString('hex'), key, reqId };
}

const parseJsonp = (t) => JSON.parse(t.slice(t.indexOf('(') + 1, t.lastIndexOf(')')));

mkdirSync('/tmp/cap', { recursive: true });

const session = new SmsLoginSession({});
const auth = await session.fetch(`${AGENT_ORIGIN}/superCowork/sapi/cowork/auth?source=3`, {
  headers: { Accept: 'text/html,*/*' },
});
const au = new URL(auth.finalUrl);
const clientId = au.searchParams.get('client_id');
const redirectUri = au.searchParams.get('redirect_uri');
const transfer = `https://www.teleai.com.cn/transfer?redirect_uri=${encodeURIComponent(redirectUri)}&client_id=${encodeURIComponent(clientId)}`;
const r2 = await session.fetch(
  `${LOGIN_ORIGIN}/teleai-api/upms/public/auth/getOpenLoginUrl?openType=TYID&redirectUri=${encodeKeepColon(transfer)}&type=1&clientId=${encodeURIComponent(clientId)}`,
  { headers: { Accept: 'application/json', Referer: auth.finalUrl } },
);
const r3 = await session.fetch(JSON.parse(r2.text).data, { headers: { Accept: 'text/html,*/*' } });
const appId = new URL(r3.finalUrl).searchParams.get('appId');
const referer = r3.finalUrl;

const env = newEnvelope(
  Buffer.from(
    JSON.stringify({ appId, captchaType: 1, referer, time: Date.now(), finger: 218789835, width: '310' }),
    'utf8',
  ),
);
const q =
  `pb=${encodeURIComponent(env.pb)}&cp=${encodeURIComponent(env.cp)}` +
  `&appId=${encodeURIComponent(appId)}&version=1.0.1` +
  `&reqId=${encodeURIComponent(env.reqId)}&callback=callback_${Date.now()}`;
const res = await fetch(`${S189_ORIGIN}/gw/captcha/get.do?${q}`, {
  headers: { 'User-Agent': session.userAgent, Accept: '*/*', Referer: referer },
});
const payload = parseJsonp(await res.text());
if (payload.result !== '0') {
  console.log('取图失败:', payload.result, payload.msg);
  process.exit(1);
}

const bgBuf = Buffer.from(payload.data.bg.slice(payload.data.bg.indexOf(',') + 1), 'base64');
const frontBuf = Buffer.from(payload.data.front.slice(payload.data.front.indexOf(',') + 1), 'base64');

writeFileSync('/tmp/cap/bg.jpg', bgBuf);
writeFileSync('/tmp/cap/front.png', frontBuf);
writeFileSync(
  '/tmp/cap/meta.json',
  JSON.stringify(
    { token: payload.data.token, appId, referer, captchaType: payload.data.captchaType },
    null,
    2,
  ),
);

console.log('已保存:');
console.log(`  /tmp/cap/bg.jpg     ${bgBuf.length} 字节`);
console.log(`  /tmp/cap/front.png  ${frontBuf.length} 字节`);
console.log(`  token = ${payload.data.token}`);