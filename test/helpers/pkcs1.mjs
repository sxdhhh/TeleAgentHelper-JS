/**
 * 测试辅助：解开 PKCS#1 v1.5 填充的 RSA 密文。
 *
 * ## 为什么不用 `privateDecrypt({ padding: RSA_PKCS1_PADDING })`
 *
 * Node 20 起，`privateDecrypt` **禁止**用 PKCS#1 v1.5 填充解密
 * （CVE-2023-46809 / Marvin Attack 缓解），会抛：
 *
 *   RSA_PKCS1_PADDING is no longer supported for private decryption,
 *   this can be reverted with --security-revert=CVE-2023-46809
 *
 * 而 Node 22/24 又允许，导致同一份测试在不同 Node 版本上结果不一致 ——
 * 本地（Node 24）全绿、CI（Node 20）全红，很难查。
 *
 * **生产代码不受影响**：本项目只用公钥加密（`publicEncrypt` 的
 * PKCS1_PADDING 是允许的），从不做私钥解密。受限的只有测试。
 *
 * ## 这里的做法
 *
 * 用 `RSA_NO_PADDING` 解出原始块，再手工剥掉填充：
 *
 *   0x00 0x02 <至少 8 字节随机非零> 0x00 <消息>
 *
 * 顺带成了更强的断言：能解出 `00 02` 开头，就直接证明服务端要求的是
 * PKCS#1 v1.5，而不是 OAEP。
 */

import { constants as cryptoConstants, privateDecrypt } from 'node:crypto';
import cryptoModule from 'node:crypto';

/**
 * 解开 PKCS#1 v1.5 填充的密文。
 *
 * @param {import('node:crypto').KeyObject | string | Buffer} privateKey
 * @param {Buffer} cipherText
 * @returns {Buffer} 去掉填充后的明文
 * @throws {Error} 填充结构不合法时
 */
export function pkcs1v15Decrypt(privateKey, cipherText) {
  const raw = privateDecrypt(
    { key: privateKey, padding: cryptoConstants.RSA_NO_PADDING },
    cipherText,
  );

  // 结构：[0x00][0x02][PS: 非零随机][0x00][M]
  if (raw.length < 11) {
    throw new Error(`PKCS#1 块太短：${raw.length} 字节`);
  }
  if (raw[0] !== 0x00 || raw[1] !== 0x02) {
    throw new Error(
      `不是 PKCS#1 v1.5 结构（期望开头 00 02，实际 ${raw.subarray(0, 2).toString('hex')}）`,
    );
  }

  // 找分隔符：第一个 0x00 之后就是消息
  let index = 2;
  while (index < raw.length && raw[index] !== 0x00) index += 1;
  if (index >= raw.length) {
    throw new Error('PKCS#1 块里没有找到分隔符');
  }
  // 规范要求填充串至少 8 字节
  if (index - 2 < 8) {
    throw new Error(`PKCS#1 填充串太短：${index - 2} 字节`);
  }

  return raw.subarray(index + 1);
}

/**
 * 判断当前 Node 是否允许用 PKCS1_PADDING 做私钥解密。
 *
 * 用于在测试里给出清晰诊断，而不是让断言莫名其妙地失败。
 * （ESM 模块里不能直接用 require，所以要静态 import 需要的函数。）
 *
 * @returns {boolean}
 */
export function canPrivateDecryptPkcs1() {
  try {
    const { generateKeyPairSync, publicEncrypt } = cryptoModule;
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 512 });
    const ct = publicEncrypt(
      { key: publicKey, padding: cryptoConstants.RSA_PKCS1_PADDING },
      Buffer.from('x'),
    );
    privateDecrypt({ key: privateKey, padding: cryptoConstants.RSA_PKCS1_PADDING }, ct);
    return true;
  } catch {
    return false;
  }
}