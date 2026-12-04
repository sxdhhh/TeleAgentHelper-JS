/**
 * 真实跑一次：登录 -> 查实例 -> 保活心跳 -> 每日签到。
 *
 * 用法：
 *   node tools/run-real.mjs <账号> <密码>          # 只读，不动实例
 *   node tools/run-real.mjs <账号> <密码> --signin # 真的签到
 */
import { passwordLogin } from '../src/teleagent/login.js';
import { TeleAgentClient } from '../src/teleagent/client.js';
import { claimDailyPoints } from '../src/teleagent/signin.js';
import { Keepalive } from '../src/teleagent/keeper.js';

const [username, password] = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const doSignin = process.argv.includes('--signin');
const step = (n, t) => console.log(`\n=== ${n}) ${t} ===`);

step(1, '登录');
const session = await passwordLogin({ username, password });
console.log(`  ✓ token 长度 ${session.token.length}`);
const client = new TeleAgentClient({ session });

step(2, '账号信息');
const info = await client.userInfo();
console.log(`  ${info.accountName} / ${info.phone} / uid=${info.userId}`);

step(3, '实例列表');
const list = await client.instances();
console.log(`  ${list.length} 个实例`);
for (const i of list) {
  console.log(`    id=${i.id} status=${i.status} reason=${i.statusReason}`);
}

if (!list.length) {
  console.log('  没有实例，跳过保活');
  process.exit(0);
}
const inst = list[0];

step(4, '心跳保活');
try {
  const hb = await client.heartbeat(inst.id);
  console.log(`  ✓ heartbeat: ${JSON.stringify(hb).slice(0, 200)}`);
} catch (err) {
  console.log(`  ✗ heartbeat: ${err.code ?? ''} ${err.message}`.slice(0, 200));
}

step(5, 'Keepalive 状态');
const ka = new Keepalive(client, {
  instanceId: inst.id,
  autoStart: false, // 只读模式不改实例状态
  log: (lv, m, extra) => console.log(`    [${lv}] ${m} ${extra ? JSON.stringify(extra) : ''}`),
});
const st = ka.getState();
console.log(`  ${JSON.stringify(st).slice(0, 320)}`);

step(6, doSignin ? '每日签到（真实）' : '每日签到（跳过）');
if (doSignin) {
const r = await claimDailyPoints(client, {
  log: (lv, m, extra) => console.log(`    [${lv}] ${m} ${extra ? JSON.stringify(extra) : ''}`),
});
console.log(`  claimed=${r.claimed} already=${r.already}`);
console.log(`  积分 ${r.pointsBefore} → ${r.pointsAfter}`);
console.log(`  action=${r.actionText}`);
} else {
  const uc = await client.userCenter();
  console.log(`  当前积分: ${uc.current_points_balance}  套餐: ${uc.plan_display_name}`);
}
