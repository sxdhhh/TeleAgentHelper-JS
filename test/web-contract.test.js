/**
 * 面板与后端的接口契约测试。
 *
 * 起因是一个真实缺陷：后端实现了 20 个接口，前端只接了 12 个 ——
 * 「查看详情」「改名」「保存密码」「删除已存密码」「清空登录态」
 * 「短信待提交查询」「单个导出预览」全都没有入口，代码写了但用户点不到。
 *
 * 这类缺陷不会报错、不会失败，只是功能「静默消失」，所以必须用测试守住：
 * 从 routes.js 里把路由抠出来，逐个到 app.js 里找调用点。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const routes = readFileSync(join(root, 'src/server/routes.js'), 'utf8');
const web = readFileSync(join(root, 'src/server/web/app.js'), 'utf8');

/**
 * 前端是否需要、以及如何调用某个子动作。
 *
 * 键是后端 action 名，值是前端应出现的关键字。
 * `''` 代表 `/api/accounts/:id` 本身（PATCH / DELETE）。
 */
const EXPECTED = {
  login: '/login',
  'sms/send': '/sms/send',
  'sms/verify': '/sms/verify',
  'sms/pending': '/sms/pending',
  signin: '/signin',
  refresh: '/refresh',
  keepalive: '/keepalive',
  status: '/status',
  credential: '/credential',
  session: '/session',
  // 一键远控 + 启动实例：面板上的主按钮。
  connect: '/connect',
  start: '/start',
};

test('后端每个账号子动作在前端都有调用点', () => {
  const missing = [];
  for (const [action, needle] of Object.entries(EXPECTED)) {
    // 后端确实实现了这个动作？
    assert.match(
      routes,
      new RegExp(`action === '${action.replace(/[/]/g, '\\/')}'`),
      `后端缺少动作 ${action}，测试本身需要更新`,
    );
    if (!web.includes(needle)) missing.push(action);
  }
  assert.deepEqual(missing, [], `这些接口后端有但前端没接：${missing.join(', ')}`);
});

test('全局接口在前端都有调用点', () => {
  for (const path of ['/api/info', '/api/accounts', '/api/accounts/import', '/api/logs',
    '/api/pool/start', '/api/pool/stop']) {
    assert.ok(web.includes(path), `前端没有调用 ${path}`);
  }
  assert.ok(
    web.includes('/api/accounts/export'),
    '前端没有调用 /api/accounts/export',
  );
});

test('隧道与更新接口在前端都有调用点', () => {
  // 这两块功能在独立的 extras.js 里（app.js 已经很长了）。
  const extras = readFileSync(join(root, 'src/server/web/extras.js'), 'utf8');

  const needed = [
    '/api/tunnel',       // 状态探测
    '/api/tunnel/start', // 一键启动
    '/api/tunnel/stop',  // 停止
    '/api/update/check', // 检查更新
    '/api/update/apply', // 一键更新
    '/api/deep',         // 深度保活状态
    '/api/deep/start',   // 启动深度保活
    '/api/deep/stop',    // 停止深度保活
  ];
  for (const path of needed) {
    assert.ok(extras.includes(path), `前端没有调用 ${path}`);
    assert.ok(routes.includes(path), `后端没有实现 ${path}`);
  }
});

test('隧道 URL 出现后要能一键复制到剪贴板', () => {
  const extras = readFileSync(join(root, 'src/server/web/extras.js'), 'utf8');
  assert.ok(extras.includes('copyText'), '应有复制实现');
  assert.ok(extras.includes('clipboard.writeText'), '应优先用 Clipboard API');
  // Clipboard API 只在安全上下文可用；通过局域网 http 访问时必须有降级，
  // 否则用户点了「复制」什么都不会发生。
  assert.ok(extras.includes('execCommand'), '应保留 execCommand 降级路径');
  assert.ok(extras.includes('data-x="copyTunnel"'), '应有复制按钮');
});

test('页面加载 extras 模块并注入依赖', () => {
  assert.ok(
    web.includes("from './extras.js'"),
    'app.js 应引入 extras 模块',
  );
  assert.ok(web.includes('initExtras('), 'app.js 应初始化 extras');

  // 初始化必须在 enter() 里：这些接口都要登录，放 boot() 会一路 401。
  const enter = web.slice(web.indexOf('async function enter('));
  const body = enter.slice(0, enter.indexOf('function loginWithPassword'));
  assert.ok(body.includes('initExtras('), 'initExtras 应在登录成功后调用');
});

test('添加账号表单自带登录，不是加完再点登录', () => {
  // 「添加」必须能直接提交登录：否则用户加完看到「需登录」还要再点一次。
  const add = web.slice(web.indexOf('async function modalAdd()'));
  const body = add.slice(0, add.indexOf('async function modalLogin('));
  assert.ok(body.includes('loginFormHtml'), '添加弹窗应复用登录表单');
  assert.ok(body.includes('form.submit()'), '添加弹窗应能直接提交登录');
  assert.ok(body.includes('ensureAccount'), '添加弹窗应先建号再登录');
});

test('添加表单的按钮文案表明会登录', () => {
  assert.match(web, /添加并登录/, '添加按钮应写明会一并登录');
});

test('登录校验不能打公开接口', () => {
  // 真实踩过的坑：enter() 原来用 /api/info 校验会话，
  // 但 /api/info 在服务端是公开接口（不鉴权），于是任何假 token 都拿到 200，
  // 页面误判为已登录，直到用户点按钮才 401 弹「未登录或登录已过期」。
  const enter = web.slice(web.indexOf('async function enter('));
  const body = enter.slice(0, enter.indexOf('function loginWithPassword'));

  assert.ok(
    !/api\('\/api\/info'\)/.test(body),
    'enter() 不能用 /api/info 校验 —— 它是公开接口，假 token 也会返回 200',
  );
  assert.ok(
    body.includes("/api/accounts"),
    'enter() 必须打需要登录的接口（如 /api/accounts）来校验会话',
  );
});

test('401 必须全局踢回登录页，不能只弹 toast', () => {
  // 只弹 toast 的话，界面还停在"已登录"的样子，用户不知道要重新登录。
  const apiFn = web.slice(web.indexOf('async function api('));
  const body = apiFn.slice(0, apiFn.indexOf('function toast'));
  assert.ok(body.includes('401'), 'api() 应显式处理 401');
  assert.ok(body.includes('removeItem'), '401 时应清掉本地凭证');
  assert.ok(body.includes('location.reload'), '401 应回登录页');
});

test('公开接口清单与前端登录校验保持一致', () => {
  // 服务端认定哪些接口免鉴权，前端就不能拿它们当"已登录"的证据。
  const http = readFileSync(join(root, 'src/server/http.js'), 'utf8');
  const block = http.slice(http.indexOf('const isPublicApi'));
  const publicPaths = [...block.slice(0, block.indexOf(';')).matchAll(/'(\/api\/[^']+)'/g)]
    .map((m) => m[1]);
  assert.ok(publicPaths.includes('/api/info'), '测试前提：/api/info 是公开接口');

  const enter = web.slice(web.indexOf('async function enter('));
  const body = enter.slice(0, enter.indexOf('function loginWithPassword'));
  for (const path of publicPaths) {
    assert.ok(
      !body.includes(`api('${path}')`),
      `enter() 不能用公开接口 ${path} 校验登录态`,
    );
  }
});

test('登录表单能提示未提交的短信会话', () => {
  // 用户发过码又关掉弹窗，再打开时不该让他重发（额度有限）。
  assert.ok(web.includes('/sms/pending'), '登录前应查 pending 状态');
  assert.match(web, /还有一条待用的短信会话/, '应提示已有待用会话');
});
