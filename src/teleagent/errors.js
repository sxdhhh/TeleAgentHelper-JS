/**
 * 常量与错误类型。
 *
 * 这些值全部来自 Go 版 `internal/teleagent` 的实测常量，改动前请先确认上游是否变更。
 */

/** TeleAgent 网页端源站（管理面 + 积分接口都挂在这里）。 */
export const DEFAULT_ORIGIN = 'https://agent.teleai.com.cn';

/** 与网页端 x-app-version 保持一致。上游升级后需要同步。 */
export const DEFAULT_APP_VERSION = '3.1.0-rc.1';

/** 统一认证前端源站，登录接口前缀挂在它的 /teleai-api 下。 */
export const LOGIN_ORIGIN = 'https://www.teleai.com.cn';

/** upms 公共接口前缀。 */
export const LOGIN_API_PREFIX = '/teleai-api';

/** 网页端的 source 枚举值。 */
export const AUTH_SOURCE_WEB = '3';

/** 管理面「云端登录已失效」业务码，命中即需要重新登录。 */
export const CLOUD_AUTH_EXPIRED_CODE = '4001';

/** 登录成功业务码。 */
export const ACCOUNT_LOGIN_OK = '10980001';

/** 登录被拒（账号或密码错误）。 */
export const ACCOUNT_BAD_AUTH = '10980039';

/** 服务端繁忙（验证码/风控触发时也会走这个）。 */
export const ACCOUNT_SERVER_BUSY = '10980005';

/** 实例处于运行中（抓包实测值）。 */
export const INSTANCE_STATUS_RUNNING = 100;

/** 活动今天已完成。 */
export const ACTION_STATUS_COMPLETED = 'completed';

export const DEFAULT_TIMEOUT_MS = 30_000;

/** 响应体上限 8MB，防止异常响应把内存打爆。 */
export const MAX_RESPONSE_BYTES = 8 << 20;

/** 与网页端一致的 UA。 */
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36 Edg/141.0.0.0';

/** 保活默认心跳间隔：与网页端一致，30 秒。 */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

/** 实例状态复查间隔：缓存 5 分钟，避免每 30 秒拉一次实例列表。 */
export const DEFAULT_STATUS_INTERVAL_MS = 5 * 60_000;

/** 两次自动启动之间的最小间隔。 */
export const DEFAULT_START_COOLDOWN_MS = 5 * 60_000;

/** 保活失败退避上限。 */
export const MAX_KEEPALIVE_BACKOFF_MS = 5 * 60_000;

/** 签到巡检间隔。 */
export const DEFAULT_SIGNIN_INTERVAL_MS = 30 * 60_000;

/** 登录态续期检查间隔。 */
export const DEFAULT_REFRESH_INTERVAL_MS = 30 * 60_000;

/** 剩余有效期低于这个值才去续期。 */
export const REFRESH_THRESHOLD_MS = 48 * 60 * 60_000;

/** 服务端返回的业务失败。 */
export class ApiError extends Error {
  /**
   * @param {object} init
   * @param {number} init.status HTTP 状态码
   * @param {string} [init.code] 业务码
   * @param {string} [init.message] 服务端消息
   * @param {string} [init.path] 请求路径
   */
  constructor({ status, code, message, path }) {
    const text = message || (status ? `HTTP ${status}` : '请求失败');
    super(code ? `${path || ''} 返回 ${status}/${code}：${text}` : `${path || ''} 返回 ${status}：${text}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code || '';
    this.serverMessage = text;
    this.path = path || '';
  }
}

/** 登录被服务端拒绝。`errCount` 是服务端累计的密码错误次数。 */
export class LoginError extends Error {
  constructor({ code, message, errCount = 0 }) {
    super(message ? `${message}${code ? `（${code}）` : ''}` : '登录失败');
    this.name = 'LoginError';
    this.code = code || '';
    this.errCount = errCount;
  }
}

/** 登录态失效，需要重新登录。 */
export const ERR_SESSION_EXPIRED = 'SESSION_EXPIRED';
/** token 格式不正确。 */
export const ERR_INVALID_TOKEN = 'INVALID_TOKEN';
/** 账号下没有任何云电脑实例。 */
export const ERR_NO_INSTANCE = 'NO_INSTANCE';
/** 缺少实例 ID。 */
export const ERR_MISSING_INSTANCE = 'MISSING_INSTANCE';
/** 本地没有保存过会话。 */
export const ERR_NO_SESSION = 'NO_SESSION';
/** 账号密码不能为空。 */
export const ERR_CREDENTIALS_REQUIRED = 'CREDENTIALS_REQUIRED';
/** 授权跳转里拿不到 client_id / redirect_uri。 */
export const ERR_LOGIN_FLOW_MISSING = 'LOGIN_FLOW_MISSING';
/** 登录响应里没有回调地址。 */
export const ERR_NO_REDIRECT = 'NO_REDIRECT';
/** 签到后回查不到「已完成」，说明领取没生效。 */
export const ERR_SIGNIN_UNCONFIRMED = 'SIGNIN_UNCONFIRMED';
/** 验证码图片尺寸不匹配。 */
export const ERR_CAPTCHA_IMAGE_MISMATCH = 'CAPTCHA_IMAGE_MISMATCH';
/** 验证码 secretKey 长度不合法。 */
export const ERR_CAPTCHA_SECRET_KEY = 'CAPTCHA_SECRET_KEY';

/** 带 code 的业务错误，便于调用方按 code 分支。 */
export class HelperError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'HelperError';
    this.code = code;
  }
}

/** 判断错误是否表示登录态失效。 */
export function isSessionExpired(err) {
  if (!err) return false;
  if (err.code === ERR_SESSION_EXPIRED) return true;
  return /登录状态已失效|登录态失效/.test(err.message || '');
}
