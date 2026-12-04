/**
 * 每日登录积分签到。
 *
 * 与 Go 版 `signin.go` 的判定顺序完全一致：
 *  1. 先查积分中心拿「签到前余额」
 *  2. 查活动列表，若「每日登录」已完成 → 直接返回 Already，不发领取请求
 *  3. 否则发领取，**再查一次活动列表确认已完成**
 *  4. 回查余额
 *
 * 第 3 步的二次确认很重要：领取接口返回成功不代表真的到账，
 * 只认「活动状态变成 completed」这一条硬证据。
 */

import { DEFAULT_SIGNIN_INTERVAL_MS, ERR_SIGNIN_UNCONFIRMED, isSessionExpired } from './errors.js';
import { activityCompleted, parsePoints, pickSignInActivity } from './client.js';
import { sleep } from './keeper.js';

/**
 * 检查并领取当日登录积分。重复调用安全：已完成时直接返回。
 *
 * @param {import('./client.js').TeleAgentClient} client
 * @param {object} [options]
 * @param {(result: object) => void} [options.onResult]
 * @param {(level: string, message: string, extra?: object) => void} [options.log]
 * @param {() => number} [options.clock]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{claimed: boolean, already: boolean, actionText: string, pointsBefore: number, pointsAfter: number, at: string}>}
 */
export async function claimDailyPoints(client, options = {}) {
  const clock = options.clock || (() => Date.now());
  const signal = options.signal;
  const log = options.log || null;

  const result = {
    claimed: false,
    already: false,
    actionText: '',
    pointsBefore: 0,
    pointsAfter: 0,
    at: new Date(clock()).toISOString(),
  };

  // 1) 签到前余额。查不到不致命 —— 余额只是展示用。
  try {
    const center = await client.userCenter(signal);
    result.pointsBefore = parsePoints(center);
  } catch (err) {
    if (isSessionExpired(err)) throw err;
    if (log) log('warn', '查询积分中心失败', { error: err.message });
  }

  // 2) 活动列表
  let task;
  try {
    task = await client.dayTask(signal);
  } catch (err) {
    throw err;
  }

  const activity = pickSignInActivity(task);
  if (activity) {
    result.actionText = String(activity.action_text ?? '');
    if (activityCompleted(activity)) {
      result.already = true;
      result.pointsAfter = result.pointsBefore;
      if (log) log('debug', '今日登录积分已领取');
      if (options.onResult) options.onResult(result);
      return result;
    }
  }

  // 3) 领取
  await client.claimDailyLogin(signal);

  // 3b) 二次确认：只认活动状态，不认领取接口的返回值
  const verified = await client.dayTask(signal);
  const after = pickSignInActivity(verified);
  if (!after || !activityCompleted(after)) {
    throw Object.assign(new Error('签到后回查不到「已完成」，领取可能未生效'), {
      code: ERR_SIGNIN_UNCONFIRMED,
    });
  }

  result.claimed = true;
  result.actionText = String(after.action_text ?? '');

  // 4) 回查余额
  try {
    const latest = await client.userCenter(signal);
    result.pointsAfter = parsePoints(latest);
  } catch (err) {
    if (isSessionExpired(err)) throw err;
    result.pointsAfter = result.pointsBefore;
  }

  if (log) {
    log('info', '每日签到完成', {
      before: result.pointsBefore,
      after: result.pointsAfter,
    });
  }
  if (options.onResult) options.onResult(result);
  return result;
}

/**
 * 定时巡检签到，直到 signal 结束。
 *
 * @param {import('./client.js').TeleAgentClient} client
 * @param {object} [options]
 * @param {number} [options.interval]
 * @param {AbortSignal} [options.signal]
 * @param {(result: object) => void} [options.onResult]
 * @param {(level: string, message: string, extra?: object) => void} [options.log]
 */
export async function runSignInLoop(client, options = {}) {
  const interval = options.interval || DEFAULT_SIGNIN_INTERVAL_MS;
  const signal = options.signal;
  const log = options.log || null;

  while (!signal?.aborted) {
    try {
      const result = await claimDailyPoints(client, { ...options, signal });
      if (result.claimed && log) log('info', '已自动领取当日登录积分');
    } catch (err) {
      if (isSessionExpired(err)) throw err;
      if (log) log('warn', '签到失败', { error: err.message });
    }
    await sleep(interval, signal);
  }
  return { reason: 'aborted' };
}