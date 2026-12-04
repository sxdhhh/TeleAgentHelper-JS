# 服务模式部署指南

> TeleAgent 号池服务：多账号保活 + 签到，Web 面板远程管理。
> 零依赖，只需 Node.js 20+。

---

## 一、为什么是服务，不是本地 exe

原项目是 Windows 桌面程序。但保活这件事的本质是「**机器得一直开着，程序得一直跑**」——
本地 exe 一旦关窗口或机器休眠就断了。

改成服务后：

| 场景 | 本地 exe | 服务模式 |
|---|---|---|
| 挂在服务器上 7×24 | ✗ 需要 RDP 保持会话 | ✓ 后台常驻 |
| 手机上查看状态 | ✗ | ✓ 浏览器打开即可 |
| 多账号管理 | 一次一个 | ✓ 号池 |
| 换机器 | 重装重登 | ✓ 导出/导入 |

Windows 上**同样跑 Node 服务**，用浏览器访问 `http://127.0.0.1:8799/`。
不需要编译 exe，不需要装 .NET。

---

## 二、快速开始

### Windows

```bat
:: 本机使用（只听 127.0.0.1，不用令牌）
start.bat

:: 局域网 / 远程访问（自动生成令牌并打印）
start.bat lan

:: 指定端口
start.bat lan 9000
```

### Linux / macOS

```bash
chmod +x start.sh

./start.sh              # 本机
./start.sh lan          # 局域网（自动生成令牌）
./start.sh lan 9000     # 局域网 + 端口
./start.sh stop         # 停止
./start.sh status       # 查看状态
```

### 直接用 node

```bash
node src/server/main.js                              # 本机
node src/server/main.js --host 0.0.0.0 --token xxx   # 远程
```

启动后会打印访问地址：

```
  TeleAgent 助手服务 v2.0.0 已启动

  本机访问   http://127.0.0.1:8799/
  局域网     http://192.168.1.100:8799/   (eth0)

  数据目录   /home/user/.local/share/CtyunHelper
  访问令牌   已启用
```

浏览器打开，输入令牌即可。

---

## 三、安全模型（必读）

### 为什么远程访问强制要令牌

这个服务持有每个账号的**会话（bearer token）**。会话泄露 = 账号被接管。
所以：

```
--host 127.0.0.1  → 不强制令牌（只有本机能连）
--host 0.0.0.0    → 必须 --token，否则拒绝启动
--token 长度 < 16 → 拒绝启动（短令牌可被暴力猜）
```

这不是可以跳过的提示，是硬校验。想远程访问就必须设令牌。

### 生成令牌

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"
```

`start.sh lan` / `start.bat lan` 会自动生成并打印。

### 固定令牌（免每次重新生成）

```bash
# Linux / macOS
export TELEAGENT_TOKEN='你生成的令牌'
./start.sh lan
```

```bat
:: Windows
set TELEAGENT_TOKEN=你生成的令牌
start.bat lan
```

### 公网暴露

**不建议直接暴露到公网。** 如果确实需要，前面套一层反向代理（Nginx/Caddy）加 HTTPS：

```nginx
location / {
    proxy_pass http://127.0.0.1:8799;
    proxy_http_version 1.1;

    # SSE 必需：关掉缓冲，否则实时推送会攒着不发
    proxy_buffering off;
    proxy_cache off;
    proxy_set_header Connection '';

    # SSE 是长连接，超时要放宽
    proxy_read_timeout 24h;
}
```

然后服务本身仍只听 `127.0.0.1`，由代理对外。

---

## 四、号池

### 添加账号

面板右上角「+ 添加账号」，填 TeleAgent 登录账号
（`www.teleai.com.cn` 的账号，**不是**平台账号）。

添加后点「登录」，输入密码。程序会走账号密码登录并自动过滑块。

### 密码保存与自动重登

默认**不保存密码**。勾选「保存密码以便自动重登」时需要设一个**口令**：

- 密码用口令派生的密钥加密（scrypt + AES-256-GCM）
- **口令本身不落盘**
- 服务启动时要用同一个口令，才能自动重登：

```bash
TELEAGENT_PASSPHRASE='你的口令' ./start.sh lan
```

```bat
set TELEAGENT_PASSPHRASE=你的口令
start.bat lan
```

忘了口令 → 自动重登失效，需要重新登录并重新保存。

### 保活与签到

每个启用的账号独立跑：

- **心跳**：默认 30 秒一次
- **签到**：30 分钟巡检一次（已签到则跳过）
- **续期**：剩余有效期不足 48 小时时自动续
- **自动拉起**：云电脑停止时自动启动（受 5 分钟冷却限制）
- **失败重试**：2 倍退避，上限 5 分钟

账号之间互不影响：一个账号失效不会拖累其它账号。

### 并发上限

默认同时处理 4 个账号。号池很大时用 `--concurrency` 调整：

```bash
node src/server/main.js --concurrency 8
```

不宜设太大：每个账号 30 秒一次心跳，几十个账号同时跑会瞬间打出上百个连接，
既可能触发风控，也会占满出口带宽。

---

## 五、导出 / 导入

### 两种模式

| 模式 | 内含 | 用途 |
|---|---|---|
| **仅配置**（默认） | 账号名、标签、启用状态 | 分享配置、换机后重新登录 |
| **含登录态** | 额外含 token + cookie | 整机迁移，导入后免登录 |

⚠️ **含登录态的文件 = 账号本身。** 拿到文件的人可以直接用你的账号。
不要放到网盘、不要发到群里。

### 导出

面板右上角「导出」→ 勾选是否含登录态 → 下载。

单账号也能单独导（卡片上的「导出」按钮）。

### 导入

面板「导入」→ 选文件 → 选模式：

- **合并**（默认）：按账号名匹配，已有的更新、没有的新建
- **清空后导入**：先清空现有号池再导（不可撤销）

「同时导入登录态」勾上时，文件里带会话的账号导入后无需重新登录。

### 命令行导出（脚本化）

```bash
TOKEN='你的令牌'
curl -H "Authorization: Bearer $TOKEN" \
  'http://127.0.0.1:8799/api/accounts/export?full=0' \
  -o pool.json
```

### 迁移流程

```
旧机器                          新机器
  │                               │
  ├─ 导出（含登录态）──→ pool.json ─┤
  │                               ├─ 启动服务
  │                               ├─ 导入 pool.json
  │                               └─ 账号直接可用，无需重登
```

---

## 六、数据位置

| 内容 | Linux | Windows |
|---|---|---|
| 号池总表 | `~/.local/share/CtyunHelper/accounts.json` | `%LOCALAPPDATA%\CtyunHelper\accounts.json` |
| 各账号会话 | `.../accounts/<id>/session.json` | 同左 |
| 各账号凭据 | `.../accounts/<id>/cred.enc` | 同左 |
| 日志 | `.../logs/teleagent.log` | 同左 |

目录权限 0700、文件 0600（Windows 上 chmod 基本无效，靠用户目录本身的 ACL）。

可用 `--data-dir` 或环境变量 `TELEAGENT_DATA_DIR` 改到别处（比如挂载的卷）。

---

## 七、后台常驻

### Linux: systemd

```ini
# /etc/systemd/system/teleagent.service
[Unit]
Description=TeleAgent 号池服务
After=network-online.target

[Service]
Type=simple
User=你的用户名
WorkingDirectory=/opt/TeleAgentHelper-JS
Environment=TELEAGENT_TOKEN=你的令牌
Environment=TELEAGENT_PASSPHRASE=你的口令
ExecStart=/usr/bin/node src/server/main.js --host 0.0.0.0
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now teleagent
sudo journalctl -u teleagent -f     # 看日志
```

### macOS: launchd

```xml
<!-- ~/Library/LaunchAgents/com.teleagent.pool.plist -->
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.teleagent.pool</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/opt/TeleAgentHelper-JS/src/server/main.js</string>
    <string>--host</string><string>0.0.0.0</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>TELEAGENT_TOKEN</key><string>你的令牌</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict>
</plist>
```

```bash
launchctl load ~/Library/LaunchAgents/com.teleagent.pool.plist
```

### Windows: 计划任务

```powershell
# 以管理员身份运行
$action = New-ScheduledTaskAction -Execute "node.exe" `
  -Argument "src\server\main.js --host 0.0.0.0" `
  -WorkingDirectory "C:\TeleAgentHelper-JS"

$trigger = New-ScheduledTaskTrigger -AtStartup

Register-ScheduledTask -TaskName "TeleAgent号池" `
  -Action $action -Trigger $trigger `
  -RunLevel Highest -User "$env:USERNAME"
```

令牌通过系统环境变量设：`系统属性 → 环境变量 → 新建 TELEAGENT_TOKEN`。

---

## 八、API 参考

所有 `/api/` 接口都需要 `Authorization: Bearer <token>`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/info` | 服务信息（版本、运行时长、号池大小） |
| GET | `/api/accounts` | 账号列表 + 运行状态 |
| POST | `/api/accounts` | 新增账号 `{username, label?}` |
| PATCH | `/api/accounts/:id` | 改启用状态/标签 `{enabled?, label?}` |
| DELETE | `/api/accounts/:id` | 删除账号（含本地会话） |
| POST | `/api/accounts/:id/login` | 登录 `{password, savePassword?, passphrase?}` |
| POST | `/api/accounts/:id/signin` | 立即签到 |
| POST | `/api/accounts/:id/keepalive` | 立即心跳 |
| GET | `/api/accounts/:id/status` | 实时状态（积分/实例/签到） |
| POST | `/api/accounts/:id/credential` | 保存密码 `{password, passphrase}` |
| DELETE | `/api/accounts/:id/credential` | 删除保存的密码 |
| DELETE | `/api/accounts/:id/session` | 清空登录态（保留账号） |
| GET | `/api/accounts/export?full=0\|1` | 导出（下载文件） |
| POST | `/api/accounts/import` | 导入 `{payload, mode?, importSessions?}` |
| POST | `/api/pool/start` | 启动全部账号 |
| POST | `/api/pool/stop` | 停止全部账号 |
| GET | `/api/logs?lines=200` | 日志尾部 |
| GET | `/events?token=` | SSE 实时推送 |

### SSE 事件

```
event: accounts
data: [{id, username, status, running, points, ...}]
```

面板收到后全量替换账号列表。心跳注释行每 25 秒一次，防中间设备掐连接。

---

## 九、常见问题

**面板打开是空白**
浏览器控制台看报错。多半是 `app.js` 加载失败 —— 确认用 `http://` 而不是 `https://` 访问，
或代理没转发静态文件。

**实时状态不动**
SSE 被中间设备缓冲了。Nginx 要 `proxy_buffering off`（见第三节）。

**账号一直「需登录」**
点卡片上的「登录」重新登录。若开了自动重登，检查 `TELEAGENT_PASSPHRASE`
是否与服务启动时一致。

**登录报「密码错误」但密码是对的**
连续错误会累计服务端 `errCount`，可能触发风控。等一段时间再试，
不要反复试错。

**多个账号会不会互相干扰**
不会。每个账号独立客户端、独立会话、独立循环。只共享并发信号量。

**换机器后要重新登录吗**
用「含登录态」导出就不需要。只用「仅配置」导出则需要重新登录。

**服务能跑在手机上吗**
可以（Node.js 有 Android 构建），但保活依赖机器不休眠，
手机通常不适合长期跑。
