# TeleAgentHelper（Node.js 版）

> TeleAgent 云电脑助手：多账号保活、每日签到、登录态自动续期。
> 服务模式运行，浏览器远程管理，零运行时依赖。

从 [analysis1462/TeleAgentHelper](https://github.com/analysis1462/TeleAgentHelper)（Go 版）移植。
原版是 Windows 桌面程序（walk 原生 GUI + DPAPI + 内嵌浏览器登录）；这个版本改成
**全平台统一的服务模式**：机器一直开着、程序一直跑，用浏览器在手机或别的电脑上管理。

---

## 为什么做成服务

保活的本质是「机器一直开着、程序一直跑」。本地 exe 一关窗口就断，而绝大多数时间
人不在电脑前。服务模式还顺带解决了三个实际问题：

- **远程看状态**：手机上打开面板就能看每个号的心跳、积分、剩余天数
- **多账号**：号池，每账号独立循环，互不拖累
- **掉线可恢复**：session 丢了能用保存的密码自动重登

---

## 环境

- Node.js **≥ 20**
- 运行时依赖：**零**（`dependencies` 为空对象）

**用官方发布包的话不需要自己装 Node** —— 每个包都自带一份官方运行时，
解压即可启动。见下面「发布包」一节。

---

## 发布包（自带运行时）

CI 会为每个平台打一份包，里面含 `runtime/node`（官方二进制，只保留本体不含 npm）：

| 平台 | 文件 |
|---|---|
| Windows x64 | `teleagent-helper-*-win32-x64.zip` |
| Windows 32 位 (x86) | `teleagent-helper-*-win32-ia32.zip` |
| Windows ARM64 | `teleagent-helper-*-win32-arm64.zip` |
| Linux x64 | `teleagent-helper-*-linux-x64.tar.gz` |
| Linux ARM64 | `teleagent-helper-*-linux-arm64.tar.gz` |
| macOS Intel | `teleagent-helper-*-darwin-x64.tar.gz` |
| macOS Apple Silicon | `teleagent-helper-*-darwin-arm64.tar.gz` |

包里除了 Node 运行时，还带一份 `runtime/cloudflared`（内网穿透用，
见 [内网穿透](#内网穿透cloudflare-隧道)）。因此包体比只带 Node 时大约 +36 MB。

> Windows ARM64 的包里**没有** cloudflared —— 上游 Cloudflare 官方 release
> 只提供 386 和 amd64 两种 Windows 二进制，没有 ARM64。这个平台上要穿透
> 需要自己装一份，面板会给出提示。

### 发布流程

CI **只在打 tag 时运行**（推 main 不触发）：

```bash
git tag -a v1.6.0 -m '说明'
git push origin v1.6.0     # 触发 CI：测试 → 打包 7 平台 → 发 release
git push origin main       # 不触发 CI
```

为什么推 main 不跑：每个平台包约 240 MB，七个平台要十几分钟并产出
1.3 GB 流量。日常提交没必要每次全量构建，发布靠 tag 就够。
需要临时验证 main 时用 `workflow_dispatch` 手动触发，或开 PR。

```bash
tar xzf teleagent-helper-*-linux-x64.tar.gz
cd teleagent-helper-*-linux-x64
./start.sh
```

启动脚本会打印实际用的是哪个 Node：

```
Node 版本: v22.23.5（内置运行时）
```

### 运行时的选择顺序

1. `./runtime/node`（包内自带）
2. 系统 `PATH` 里的 `node`

两个都找不到时给出明确提示，而不是抛一句 `command not found`。

如果本机已装了 Node.js 20+，可以删掉 `runtime/` 目录改用自己那份；
**但本机没有 Node 时不要删**，删了就没法启动了。

### 自己打包

```bash
npm run bundle -- --platform linux --arch arm64 --node v22.23.5
npm run bundle:local            # 不下载，拿当前 node 顶替（只看结构用）
```

包含 SHA256 校验（比对官方 `SHASUMS256.txt`）与打包后自检
（用包内的 node 真加载一次项目入口）。

---

## 深度保活（让云电脑不关机）

普通心跳只续约会话，**不会**让云电脑保持在线。要有真实客户端连着才行。

### 为什么需要浏览器

云电脑「保活」的真正机制是 Clink 长连接：

```
wss://deskmsgz.ctyun.cn:9011/clinkProxy/<desktopId>
```

从 `pc.ctyun.cn/js/main.bcc45f.js` 逆出的协议要点：
`new WebSocket(uri, "binary")`、`CLINK_MSGC_HEARTBEAT = 7`、心跳 30 秒、
握手需要 `cert` / `ca` / `key` 三项 **mTLS 客户端证书**。

直接实现被三个硬限制挡住（都实测过）：

1. `deskmsgz.ctyun.cn:9011` 的 TLS 握手对**非天翼客户端**直接断开
   （`openssl s_client` 显示 `read 0 bytes`，服务端没回 ServerHello）
2. 证书只能由 `desk.ctyun.cn:8810/api/desktop/client/connect` 下发，
   该接口要天翼专属签名
3. 前端 bundle 里的 `getCtAppSecret()` 已被抹成 `"***"`，
   拿不到签名用的 secretKey

所以换个思路：**让官方网页端自己去连**。

### 怎么做的

发布包内置一份 Chrome for Testing，启动无头浏览器打开 `connectURL`，
官方前端 JS 自己完成证书获取、mTLS 握手、30 秒心跳。我们只负责：

- 起浏览器（关掉后台定时器节流，否则 30 秒心跳会被降频到 1 分钟）
- 用 CDP 打开桌面页
- **注入 WebSocket 监控**，真实追踪 Clink 连接状态
- 健康检查：连接断了 / token 老了就换新地址重开
- 看门狗：浏览器崩了自动重启

### 为什么健康检查要看 Clink 状态

只看「页面还活着」是不够的：token 过期后官方前端会静默断开连接，
页面却照常显示。那就是「面板显示正常、云电脑却关机」的翻版。

所以健康检查的权威判据是 **Clink 连接是否处于 OPEN 状态**。
面板上绿色「保活中」表示连接真的连着；黄色表示浏览器在跑但连接断了。

### 平台支持

| 平台 | 内置浏览器 | 说明 |
|---|---|---|
| linux-x64 / linux-arm64 | ✅ | |
| darwin-x64 / darwin-arm64 | ✅ | |
| win32-x64 | ✅ | |
| win32-ia32 | ❌ | 官方无 Chrome for Testing |
| win32-arm64 | ❌ | 官方无 Chrome for Testing |

没有浏览器的平台自动退化为「关机后自动拉起」模式（v1.3.0 的修复），
不影响其它功能。

### 关掉深度保活

```bash
node src/server/main.js --no-deep
```

或在面板上点「停止」。

### 已知限制

**这份代码是在 proot 环境里开发的，那环境跑不了真 Chrome**
（seccomp/ptrace 限制导致多进程启动直接 `SIGTRAP`）。
所以浏览器相关的逻辑用电端到端测试验证：`npm run test:e2e` 用
「假浏览器 + 假 CDP 服务」真跑一遍状态机（16 项检查全通过），
但「真 Chrome 打开真云电脑」这一步只在 CI 的 ubuntu runner 与
用户实机上能验证。

## 内网穿透（Cloudflare 隧道）

发布包里带一份 `runtime/cloudflared`，所以**不需要单独安装**。面板上有
「一键启动隧道」按钮，点一下会：

1. 启动 `cloudflared tunnel --url http://127.0.0.1:<端口>`
2. 从 cloudflared 的输出里解析出云端分配的地址
3. 把地址显示在面板上，并**自动复制到剪贴板**

得到的地址形如：

```
https://seeds-alerts-random-victor.trycloudflare.com
```

发给别人，对方直接就能打开面板（**仍然需要面板密码** —— 隧道只解决
「怎么连进来」，不绕过鉴权）。

### 两种模式

| 模式 | 需要账号 | 地址 | 用途 |
|---|---|---|---|
| 快速隧道 | 不需要 | 每次启动都变 | 临时给朋友看一眼 |
| 命名隧道 | 需要 | 固定不变 | 长期使用 |

命名隧道需要在 Cloudflare Zero Trust → Networks → Tunnels 里创建，
然后在面板里点「用固定域名（token）」粘贴 token。token 只存在服务端
内存里，不落盘、不写日志。

### 找不到 cloudflared 时

查找顺序：

1. 环境变量 `TELEAGENT_CLOUDFLARED` 指定的路径
2. 包内 `runtime/cloudflared[.exe]`
3. 系统 `PATH` 里的 `cloudflared`

三个都找不到时，面板会显示完整的原因和解决办法，而不是给一个点了没反应的按钮。

### 常见问题

- **等 90 秒还没地址**：多半是出站 7844 端口被防火墙拦了（cloudflared
  要用它连 Cloudflare 边缘），或者 DNS 解析不了 `region1.v2.argotunnel.com`。
- **提示「跑不起来」**：架构不对。比如在 arm64 机器上放了 amd64 的二进制，
  执行会报 `Illegal instruction`。
- **复制没反应**：通过局域网 http 访问时，浏览器的 Clipboard API 不可用
  （它要求 https 或 localhost）。页面会自动降级为选中文本，按 Ctrl+C 即可。

---

## 一键更新

面板的「版本更新」卡片会查 GitHub 上最新的 release tag，有新版就出现
「一键更新」按钮。点下去之后：

1. 下载对应平台的发布包（自动识别当前平台，如 `linux-arm64`）
2. 用 release 里的 `SHA256SUMS.txt` 校验完整性
3. 解压到临时目录（纯 Node 实现，不依赖 `unzip` / `python3`）
4. 启动一个独立助手进程，本进程退出后由它覆盖程序文件
5. 按原来的参数自动重启服务，页面自动重连

### 为什么更新要绕这么大一圈

正在运行的进程无法替换自己的代码：Windows 上文件被占用会直接 `EBUSY`；
Linux 上虽然能覆盖，但内存里跑的还是旧代码，行为难以预料。所以替换动作
交给一个独立进程，它等父进程真正退出后再动手。

### 用户数据不受影响

更新只覆盖**安装目录**里的程序文件。数据目录（账号、凭据、口令、设置）
在安装目录之外，完全不动：

| 平台 | 数据目录 |
|---|---|
| Linux | `~/.local/share/CtyunHelper` |
| macOS | `~/Library/Application Support/CtyunHelper` |
| Windows | `%LOCALAPPDATA%\CtyunHelper` |

更新过程会写日志到安装目录下的 `teleagent-update.log`，出问题就看它。

### 命令行也能更新

```bash
./start.sh update
```

逻辑与面板一致，适合没有图形界面的服务器。

---

## 快速开始

```bash
# 本机服务（只听 127.0.0.1）
./start.sh

# 局域网（面板用密码登录）
./start.sh lan

# 停止 / 查看状态
./start.sh stop
./start.sh status
```

Windows 用 `start.bat`，参数同构。

打开 <http://127.0.0.1:8799/> 就是管理面板。

**首次登录用密码 `admin`，进去后在右上角「改密码」改掉。**

直接跑服务：

```bash
node src/server/main.js \
  --port 8799 \
  --host 0.0.0.0 \
  --concurrency 4 \
  --heartbeat 30
```

### 安全模型

**面板用密码登录**，不再要求粘贴随机令牌：

- 首次启动自动建默认密码 `admin`，标记「待修改」，面板会一直提示改
- 密码用 scrypt（N=2^15）派生后存 `panel-auth.json`，不存明文
- 登录成功发随机会话凭证（内存态，7 天滑动续期），走
  `Authorization: Bearer`；SSE 走 `?token=`（`EventSource` 不能设自定义头）
- 改密码后**所有会话立即失效**，必须重新登录
- 同一 IP 连续失败 3 次起退避（1s→2s→4s…上限 5 分钟），退避期内正确密码也拒绝
- 面板 HTML 与静态资源不鉴权，因为它们不含敏感数据

`--token <至少16字符>` 仍然支持，是给脚本/自动化的**额外**通道，与面板密码并存。

---

## 三种登录方式

| 方式 | 适用 | 说明 |
|---|---|---|
| **账号密码** | 首选 | 全自动过滑块，约 2 秒完成，拿到 `operationToken` |
| **短信验证码** | 手机在身边 | 走天翼账号 189 登录框，自动过图形验证码 |
| **导入会话** | 已有别的机器登录过 | 从导出文件恢复 session |

### 账号密码登录

```bash
node tools/login-password.mjs <账号> <密码>
```

### 短信验证码登录（两步走）

发码与提交之间有「人读短信」的间隔，所以拆成两条命令，中间用磁盘会话衔接：

```bash
node tools/login-sms.mjs send <手机号>     # 发码，会话落盘
node tools/login-sms.mjs verify <验证码>    # 提交换票（可换进程/换时间）
```

会话文件默认 `/tmp/sms-session.json`，权限 0600，含本轮登录参数与 cookie，**不含密码**，
成功后自动删除。

---

## 号池与面板

面板支持：

- 添加 / 删除 / 启用 / 停用账号
- 每个账号独立卡片：状态、云电脑运行情况、积分、今日签到、**剩余天数**、到期时间
- 单账号操作：登录、签到、保活、**续期**、导出、删除
- 日志区丝滑滚动（贴底自动跟随、上滑脱随、回到底部再介入）
- 账号导入 / 导出（meta 与 full 两种模式）

### 账号导入导出

| 模式 | 内含 | 用途 |
|---|---|---|
| `meta`（默认） | 账号名、标签、启用状态 | 可安全分享 |
| `full` | 额外含 token 与 cookie | **拿到文件即等于拿到账号**，仅限本人迁移 |

导入按 `username` 合并，支持 `merge` / `replace`。密码不参与导出
（口令不落盘，导出密文无意义）。

---

## 登录态续期（token refresh）

服务端给两种票：登录发的是长票、续期接口发的是 **7 天短票**，两者共享同一个
`abs`（绝对上限，实测签发后 90 天）。

所以续期逻辑有一条硬约束：**续期绝不能缩短有效期**。实现上取「旧到期时间」与
「新 token exp」中较晚的那个，再用 `abs` 封顶。

- 自动续期：进入「剩余 48 小时」窗口触发
- 手动续期：面板「续期」按钮，不看窗口，点了就发
- 两种「不致命」情况只记录、继续用旧 token：`40115`（会话被轮换）、续期接口临时不可用

### 续期三态

| 返回 | 含义 | 应对 |
|---|---|---|
| 成功 | 有新 token 与有效期 | 写回本地，取较晚的到期时间 |
| `40115` | 会话被轮换，**过期前仍可用** | 继续用，不触发重登（否则招风控） |
| `40112`–`40116` | 必须重登 | 走登录流程 |

---

## 无人值守

```bash
# 面板勾选「保存密码以便自动重登」，或 API 传 {"password":"...","savePassword":true}
# 就完了 —— 不需要填口令，也不需要设环境变量。
```

口令由服务端自动生成并存到数据目录（`teleagent-passphrase.key`，权限 0600），
启动时自动加载。用户看不到也不需要知道它。

session 丢失时，`startAccount` 会先查 `cred.enc`，有密码就自动重登一次；
没有才标记「未登录」。

如需覆盖自动口令（多机共享同一份凭据时），仍可用
`--passphrase` 或 `TELEAGENT_PASSPHRASE`，优先级高于自动托管。

---

## 数据目录

| 平台 | 路径 |
|---|---|
| Linux | `~/.local/share/CtyunHelper` |
| Windows | `%LOCALAPPDATA%\CtyunHelper` |
| macOS | `~/Library/Application Support/CtyunHelper` |

可用 `TELEAGENT_DATA_DIR` 或 `--data-dir` 覆盖。沿用 `CtyunHelper` 这个名字，
是为了让原 Go 版用户能直接读到旧会话。

目录权限 0700，文件 0600。号池总表 `accounts.json`，各账号
`accounts/<id>/session.json` 与 `cred.enc`。

---

## 快捷工具

```bash
node tools/run-real.mjs <账号> <密码>            # 只读：登录 / 实例 / 心跳
node tools/run-real.mjs <账号> <密码> --signin   # 真的签到
node tools/login-sms.mjs send|verify             # 短信两步走
node tools/send-sms.mjs <手机号>                 # 只发码，打印会话参数
node tools/grab-captcha.mjs                      # 把 189 验证码原件存到 /tmp/cap
node tools/e2e-sms.mjs <手机号>                  # 交互式：发码→输入→换票
```

---

## API

| 端点 | 说明 |
|---|---|
| `GET /api/auth/status` | 是否需要登录、是否还是默认密码（公开） |
| `POST /api/auth/login` | 面板密码登录，返回会话凭证（公开） |
| `POST /api/auth/logout` | 退出登录 |
| `POST /api/auth/password` | 修改面板密码（改完所有会话失效） |
| `GET /api/info` | 服务信息 |
| `GET/POST /api/accounts` | 列表 / 新增 |
| `PATCH/DELETE /api/accounts/:id` | 改标签或启用状态 / 删除 |
| `POST /api/accounts/:id/login` | 账号密码登录 |
| `POST /api/accounts/:id/sms/send` | 发短信验证码 |
| `POST /api/accounts/:id/sms/verify` | 提交验证码 |
| `GET /api/accounts/:id/sms/pending` | 是否有待验证的短信登录 |
| `POST /api/accounts/:id/signin` | 立即签到 |
| `POST /api/accounts/:id/keepalive` | 立即保活 |
| `POST /api/accounts/:id/refresh` | 立即续期 |
| `POST /api/accounts/:id/credential` | 保存凭据 |
| `DELETE /api/accounts/:id/credential` | 删除凭据 |
| `DELETE /api/accounts/:id/session` | 删除会话 |
| `GET /api/accounts/:id/status` | 实时状态（含积分、实例） |
| `POST /api/accounts/:id/connect` | 一键远控：取一次性连接地址（需实例运行中） |
| `POST /api/accounts/:id/start` | 启动云电脑实例 |
| `GET /api/accounts/:id/export` | 导出单个 |
| `GET /api/accounts/export?full=0\|1` | 批量导出 |
| `POST /api/accounts/import` | 导入 |
| `POST /api/pool/start` / `stop` | 启停号池 |
| `GET /api/logs?lines=N` | 日志 |
| `GET /api/tunnel` | 隧道状态 + cloudflared 探测结果 |
| `POST /api/tunnel/start` | 启动隧道（`mode: quick \| token`） |
| `POST /api/tunnel/stop` | 停止隧道 |
| `GET /api/update/check` | 检查最新 release（返回 hasUpdate / asset） |
| `POST /api/update/apply` | 下载并更新到最新版，然后重启 |
| `GET /api/update/log` | 上次更新的日志 |
| `GET /events?token=` | SSE 实时推送（含 `tunnel` 事件） |

---

## 协议要点（改代码前必读）

### 主站账号密码登录

```
1. GET  {origin}/superCowork/sapi/cowork/auth?source=3   → 取 client_id / redirect_uri
2. POST {login}/upms/public/captcha/get                  → 拿滑块图（注意是 POST）
3. GET  {login}/upms/public/auth/getRsaPublicKey         → 拿 RSA 公钥
4. 生成 16 字节 AES key + 12 字节 IV
   AES-128-GCM 加密【密码原文】，AAD = loginName=..&keyId=..&timestamp=..&requestId=..&clientId=..
5. RSA-OAEP(SHA-256) 包裹 key||iv
6. POST {login}/upms/public/auth/accountNameLogin
7. 跟随 redirectUri 回调，从 cookie 里取 token
```

**两个必须踩对的细节**（错一个就返回 `10980039`，看起来像密码错误）：

1. 密码**不要 `JSON.stringify`**。网页端对原文加密；加引号后服务端解出 `"密码"`，比对必败。
2. AAD 的**字段顺序与名字**不能改。

### 跟随回调要手动逐跳

登录响应给的 `redirectUri` 会 302 到 `www.teleai.com.cn` 再 302 回来。
`fetch` 在 `redirect: 'follow'` 跨域跟随时**会丢弃 Cookie**，于是真正的回调拿不到
`operToken`，转而发起新一轮授权挑战，最后什么 token 都写不进来。

必须用 `redirect: 'manual'` 手动逐跳，每一跳都用当前 cookie jar 重组请求头。
实测对照：

| 跟随方式 | jar 里的 cookie | 业务接口 |
|---|---|---|
| `follow` | `operToken`, `acw_tc` | ✗ 401 `UserInfo JWT 解析失败` |
| `manual` | 上面 + **`operationToken`**, **`user_token`** | ✓ 正常 |

### `operToken` ≠ `operationToken`

`operToken` 是天翼账号授权 token（`tokenType: "auth_token_ty"`），拿去调业务接口会 401。
真正的业务 token 是 `operationToken`（622 字符）。取 token 时前者必须排在后者之后。

### 滑块验证码

上游只校验**横坐标**，`pointJson` 恒为 `{"x":N,"y":5}`，没有轨迹数组。
所以不需要伪造拖动轨迹，直接像素模板匹配：

- 遍历所有 offset，算滑块不透明像素与背景的 RGB 差异均值，取最小
- y 每 2 行采样一次（与原版一致，改采样密度可能让本来能过的题变错）
- 票据 = `AES-ECB(secretKey, token + "---" + pointJson)`

### 短信登录（天翼账号 189）

与主站的关键差异：**RSA PKCS#1 v1.5 + hex**（不是 OAEP + base64），hex 需左补零到
**256 字符**（RSA-1024）。九步：

```
授权跳转 → 签发 189 地址 → 跟到登录框取 appId/lt/reqId → appConf
→ encryptConf 取 pubKey/pre → smsNeedcaptcha 判断是否免图形验证码
→ sendSmsCode → loginSubmit → 三接口换票 → 最终回调
```

#### `appConf` 必须带 `lt` 请求头

否则返回 `22001 非正确来源`。实测对照（同一次登录，只改这一个变量）：

| 请求头 | 结果 |
|---|---|
| Referer + `lt` | ✓ `result=0` |
| 只 Referer | ✗ `22001` |
| 只 `lt` | ✓ `result=0` |
| 都不带 | ✗ `22001` |

#### 手机号加密要带 `pre` 前缀

`encryptConf` 返回的 `pre` 通常是 `{NRP}`，加密结果必须是 `pre + hex`。
漏掉前缀会返回 `20107 手机号码格式不对`。

#### 图形验证码：密钥必须是 16 个 ASCII 字符

189 的验证码接口用自有加密信封（`pb` / `cp`）：

```js
keyStr = uuid(16)              // 16 个 a-z0-9 字符
n      = base64(UTF8(keyStr))  // 交给 RSA 加密的就是这个字符串
key    = base64Decode(n)       // AES 密钥 = 那 16 个 ASCII 字符
pb     = AES-128-CBC(明文, key, iv=key).hex 大写
```

用 16 个随机**字节**当密钥会返回 `59999 系统异常`。这条错了极难自查。

#### 交卷回包是 hex，不是 base64

`check.do` 成功返回的 `data` 是 hex（416 字符 → 208 字节）。按 base64 解会得到
312 字节、长度不是 16 的倍数，OpenSSL 报 `wrong final block length`。

#### 图形验证码票据是一次性的

发码时用过的那份 `captchaToken` / `validateCode`，带到 `loginSubmit.do` 会返回
`-20010 图形验证码错误`。**提交前必须重新取图交卷拿新的。**

#### `toUrl` 在响应顶层

`loginSubmit.do` 成功响应把 `toUrl` 放在**顶层**，不在 `data` 里。

### 续期接口发短票

登录发 29 天长票、续期发 7 天短票，`abs` 都是 90 天。详见上文「登录态续期」。

### 签到判定

领取接口返回成功**不代表到账**。硬证据只有一条：回查活动列表，
`action_status == "completed"`。查不到就报 `SIGNIN_UNCONFIRMED`。

---

## 开发

```bash
node --test 'test/*.test.js'    # 76 个单元测试
node test/storage-smoke.mjs     # 存储层冒烟（写真实临时文件）
```

测试覆盖的关键点：AES-GCM 的 AAD 参与校验、AES-ECB 填充、RSA PKCS1v15 与 OAEP 的区别、
PNG 解码、JPEG 解码（baseline + IDCT）、189 验证码缺口匹配、滑块定位、JWT 解析与 `abs`、
cookie 覆盖语义、脱敏正则、会话序列化、续期不倒退。

### JPEG 解码器

189 验证码底图是 JPEG。项目坚持零依赖，所以 `src/teleagent/jpeg.js` 是自己写的
baseline JPEG 解码器（SOF0/SOF1、任意整数采样因子、带/不带重启标记）。
与 PIL 逐字节比对：平均差 0.68、最大差 26、99.67% 的字节差 ≤8。

---

## 目录结构

```
src/
  teleagent/
    client.js      HTTP 客户端（请求头对齐、cookie jar、信封解析）
    session.js     token 解析（含 abs）、cookie 管理、过期判断
    login.js       账号密码登录（RSA-OAEP + AES-GCM 握手 + 手动逐跳回调）
    smslogin.js    短信登录（189 九步 + 会话序列化）
    captcha.js     主站滑块求解
    captcha189.js  189 图形验证码求解（加密信封 + 缺口匹配 + 轨迹）
    png.js         极简 PNG 解码（zlib + 手写滤波）
    jpeg.js        baseline JPEG 解码（含 IDCT）
    keeper.js      保活循环（状态缓存 + 冷却 + 指数退避）
    signin.js      每日签到（含二次确认）
    refresh.js     登录态续期（到期时间不倒退 + abs 封顶）
    errors.js      常量与错误类型
  pool/
    store.js       号池持久化
    manager.js     多账号调度（每账号独立循环 + 信号量限并发）
    transfer.js    导入导出
  server/
    http.js        零依赖 HTTP 服务端
    routes.js      REST API
    main.js        入口（参数校验 + 优雅关闭）
    web/           面板（原生 ES 模块，无构建步骤）
  storage/         会话与凭据落盘（跨平台路径 + 权限）
  logging/         日志与脱敏
  cli/main.js      命令行
test/              单元测试与冒烟测试
tools/             诊断与验证脚本
```

---

## 已知限制

- 只保活账号下第一个实例。
- 短信路径受天翼账号每日发码次数限制（超限返回 `51129`），排查期容易打满。
- 纯 HTTP 换票在部分情况下仍需浏览器：`/transfer` 是单页应用，`x-token` 由页面脚本写入。
- 协议常量来自对前端的逆向，上游升级后可能需要同步（`errors.js` 集中管理）。
- 密码错误会累计服务端 `errCount`，连续错误触发风控，别反复试。
- 滑块求解是像素匹配，遇到极端图（低对比度）可能失败，会自动换图重试。
- 不开系统代理时不走代理（Node `fetch` 默认不读 `HTTP_PROXY`）。

---

## 许可与来源

- 新增的 Node.js 实现与文档：MIT
- 原 [uvwt/CtyunHelper](https://github.com/uvwt/CtyunHelper) 相关代码权利归其原作者
- 本项目为非官方辅助工具，与 TeleAgent、中国电信无隶属、授权或背书关系
