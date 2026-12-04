/**
 * TeleAgentHelper 的库入口。
 *
 * 想把保活/签到嵌到自己程序里时用这个，而不是调 CLI 子进程：
 *
 * ```js
 * import { TeleAgentClient, Keepalive, claimDailyPoints } from 'teleagent-helper';
 *
 * const client = new TeleAgentClient({ session });
 * await claimDailyPoints(client);
 * await new Keepalive(client).step();
 * ```
 */

export {
  TeleAgentClient,
  CookieJar,
  parsePoints,
  activityCompleted,
  pickSignInActivity,
} from './teleagent/client.js';

export {
  emptySession,
  parseTokenMeta,
  newToken,
  sessionValid,
  sessionEmpty,
  cookieHeader,
  normalizeSession,
} from './teleagent/session.js';

export {
  passwordLogin,
  aesGcmSeal,
  tokenFromCookies,
} from './teleagent/login.js';

export { CaptchaSolver, solveOffset, encryptCaptchaPoint } from './teleagent/captcha.js';
export { decodePng, pixelAt } from './teleagent/png.js';

export { Keepalive, sleep } from './teleagent/keeper.js';
export { claimDailyPoints, runSignInLoop } from './teleagent/signin.js';
export { refreshSession, isRefreshUnavailable, RefreshUnavailableError } from './teleagent/refresh.js';

export {
  ApiError,
  LoginError,
  HelperError,
  isSessionExpired,
  ERR_SESSION_EXPIRED,
  ERR_NO_SESSION,
} from './teleagent/errors.js';

export { Runtime } from './runtime.js';

export {
  dataDir,
  logDir,
  sessionPath,
  credentialPath,
  loadSession,
  saveSession,
  deleteSession,
  loadCredential,
  saveCredential,
  deleteCredential,
} from './storage/index.js';

export { Logger } from './logging/index.js';