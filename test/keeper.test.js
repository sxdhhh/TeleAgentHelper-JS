/**
 * 保活判定的回归测试。
 *
 * 这些用例全部来自真实事故：
 *
 *   用户报「面板显示保活正常，云电脑却关机了」。
 *
 * 排查发现 `instance/list` 在关机时返回 `status: 3`，而代码只认
 * `status === 100`，加上 5 分钟状态缓存，导致：
 *
 *   - 关机后仍被判成「运行中」
 *   - `autoStart` 分支永远不执行
 *   - `startAttempts` 恒为 0
 *
 * 修复方案是把「它到底跑没跑」交给 `connect` 接口判定——
 * 服务端只在真正运行中时才返回 connectURL，停止态报 ECPC_1000。
 * 这一条比任何状态码都可靠。
 *
 * 下面的测试锁死这些行为，防止以后退回到单状态码判定。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Keepalive, emptyKeepaliveState } from '../src/teleagent/keeper.js';
import { HelperError, ERR_SESSION_EXPIRED } from '../src/teleagent/errors.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** 造一个最小可用的假 client，记录调用次数。 */
function fakeClient({ instances, connect, start, heartbeat } = {}) {
  const calls = { connect: 0, start: 0, heartbeat: 0, instances: 0 };
  return {
    calls,
    async instances() {
      calls.instances += 1;
      return instances ?? [{ id: 'inst-1', status: 100, statusReason: 0 }];
    },
    async connect(id) {
      calls.connect += 1;
      return connect ? connect(id, calls.connect) : 'https://pc.ctyun.cn/#/fullview?token=T';
    },
    async connectDetail(id) {
      calls.connect += 1;
      const value = connect ? connect(id, calls.connect) : 'https://pc.ctyun.cn/#/fullview?token=T';
      if (value instanceof Error) throw value;
      return { connectURL: value, previewURL: '', status: value ? 2 : 0, statusReason: 0 };
    },
    async start(id) {
      calls.start += 1;
      if (start) return start(id, calls.start);
      return null;
    },
    async heartbeat(id) {
      calls.heartbeat += 1;
      if (heartbeat) return heartbeat(id, calls.heartbeat);
      return null;
    },
  };
}

test('云电脑关机（list.status=3）时判定为未运行', async () => {
  // 真实观测值：关机后 list.status 是 3，不是 100。
  const client = fakeClient({
    instances: [{ id: 'inst-1', status: 3, statusReason: 11 }],
    // 停止态服务端会报 ECPC_1000。
    connect: () => {
      throw new HelperError('ECPC_1000', 'ECPC_1000 云电脑状态不是运行状态，无法生成连接token');
    },
  });
  const keeper = new Keepalive(client, { autoStart: false, log: () => {} });
  const state = await keeper.step();

  assert.equal(state.running, false, '关机时必须判定为未运行');
  assert.equal(state.connectOk, false);
  assert.equal(state.notRunningStreak, 1);
});

test('关机时 autoStart 必须真的调用 start', async () => {
  // 这是事故的核心：原来 startAttempts 一直是 0，说明 start 从没被调用过。
  const client = fakeClient({
    instances: [{ id: 'inst-1', status: 3, statusReason: 11 }],
    connect: () => {
      throw new HelperError('ECPC_1000', 'ECPC_1000 云电脑状态不是运行状态');
    },
  });
  const keeper = new Keepalive(client, { autoStart: true, log: () => {} });
  const state = await keeper.step();

  assert.equal(client.calls.start, 1, '关机时必须发起启动');
  assert.equal(state.startAttempts, 1);
});

test('start 之后不能立刻谎报 running', async () => {
  // start 是异步的：服务端受理后云电脑要几十秒才起来。
  // 原来代码在这里写 instance.status = RUNNING，等于骗面板。
  const client = fakeClient({
    instances: [{ id: 'inst-1', status: 3, statusReason: 11 }],
    connect: () => {
      throw new HelperError('ECPC_1000', '云电脑状态不是运行状态');
    },
  });
  const keeper = new Keepalive(client, { autoStart: true, log: () => {} });
  const state = await keeper.step();

  assert.equal(state.running, false, '刚发起启动时不能报运行中');
});

test('启动冷却期内不重复 start', async () => {
  const client = fakeClient({
    instances: [{ id: 'inst-1', status: 3, statusReason: 11 }],
    connect: () => {
      throw new HelperError('ECPC_1000', '云电脑状态不是运行状态');
    },
  });
  let now = 1_000_000;
  const keeper = new Keepalive(client, {
    autoStart: true,
    startCooldown: 5 * 60_000,
    clock: () => now,
    log: () => {},
  });

  await keeper.step();
  assert.equal(client.calls.start, 1);

  // 冷却期内再走一轮：不该再发 start。
  now += 60_000;
  await keeper.step();
  assert.equal(client.calls.start, 1, '冷却期内不能重复启动');

  // 超过冷却期后允许再试。
  now += 5 * 60_000;
  await keeper.step();
  assert.equal(client.calls.start, 2, '冷却结束后应允许重试');
});

test('能拿到 connectURL 就判定为运行中，且不触发 start', async () => {
  const client = fakeClient({
    instances: [{ id: 'inst-1', status: 100, statusReason: 0 }],
    connect: () => 'https://pc.ctyun.cn/#/fullview?token=ABC',
  });
  const keeper = new Keepalive(client, { autoStart: true, log: () => {} });
  const state = await keeper.step();

  assert.equal(state.running, true);
  assert.equal(state.connectOk, true);
  assert.equal(client.calls.start, 0, '运行中不该触发启动');
  assert.equal(state.notRunningStreak, 0);
});

test('connect 返回空地址按未运行处理', async () => {
  const client = fakeClient({
    instances: [{ id: 'inst-1', status: 100, statusReason: 0 }],
    connect: () => '',
  });
  const keeper = new Keepalive(client, { autoStart: false, log: () => {} });
  const state = await keeper.step();
  assert.equal(state.running, false, '没有连接地址就不能算运行中');
});

test('网络错误不能被当成关机去反复 start', async () => {
  // 这条很关键：如果把网络抖动判成「已关机」，会把正常运行的实例反复重启。
  const client = fakeClient({
    instances: [{ id: 'inst-1', status: 100, statusReason: 0 }],
    connect: () => new Error('connect ECONNRESET'),
  });
  const keeper = new Keepalive(client, { autoStart: true, log: () => {} });

  await assert.rejects(() => keeper.step(), /ECONNRESET/);
  assert.equal(client.calls.start, 0, '网络错误时不能触发启动');
});

test('登录态失效要向上抛出，交给上层重登', async () => {
  const client = fakeClient({
    instances: [{ id: 'inst-1', status: 100, statusReason: 0 }],
    connect: () => {
      throw new HelperError(ERR_SESSION_EXPIRED, '登录状态已失效，请重新登录');
    },
  });
  const keeper = new Keepalive(client, { autoStart: true, log: () => {} });
  await assert.rejects(() => keeper.step(), /登录状态已失效/);
});

test('实例列表为空时给出明确错误', async () => {
  const client = fakeClient({ instances: [] });
  const keeper = new Keepalive(client, { log: () => {} });
  await assert.rejects(() => keeper.step(), /没有云电脑实例/);
});

test('状态快照含权威判定字段', () => {
  const state = emptyKeepaliveState();
  // 面板要靠这两个字段区分「真在跑」和「只是本地循环在转」。
  assert.ok('connectOk' in state, '快照必须带 connectOk');
  assert.ok('notRunningStreak' in state, '快照必须带 notRunningStreak');
});

test('keeper 不能用单一状态码判定运行', () => {
  const source = readFileSync(join(root, 'src/teleagent/keeper.js'), 'utf8');

  // 权威判定必须基于 connect，而不是 instance.status。
  assert.ok(
    source.includes('connectDetail') || source.includes('client.connect'),
    'keeper 必须用 connect 做权威运行判定',
  );
  assert.ok(
    source.includes('ECPC_1000'),
    'keeper 必须把 ECPC_1000 识别为「未运行」而不是错误',
  );

  // 状态缓存不能用来决定「跑没跑」——这是事故根因。
  //
  // 注意：不能简单搜 "running" 字样，因为 #probeRunning 的 JSDoc 里就有
  // `{running: boolean}`。这里要检查的是「#resolve 里有没有拿 status 做判定」。
  const resolveBlock = source.slice(
    source.indexOf('async #resolve'),
    source.indexOf('async #probeRunning'),
  );
  assert.ok(
    !/status\s*===\s*INSTANCE_STATUS_RUNNING/.test(resolveBlock),
    '#resolve 不能拿 status 判定运行状态（这是关机被漏判的根因）',
  );
  assert.ok(
    !resolveBlock.includes('this.state.running ='),
    '#resolve 不能写 running 状态',
  );
});