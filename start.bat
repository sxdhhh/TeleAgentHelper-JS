@echo off
setlocal enabledelayedexpansion
chcp 65001 >nul 2>&1
REM ═══════════════════════════════════════════════════════════════
REM  TeleAgent 号池服务 · Windows 一键启动
REM
REM  用法:
REM    start.bat               本机启动（只听 127.0.0.1）
REM    start.bat lan           局域网启动（自动生成 token）
REM    start.bat lan 9000      局域网 + 指定端口
REM ═══════════════════════════════════════════════════════════════

cd /d "%~dp0"

REM ── 检查 Node ──────────────────────────────────────────────────
where node >nul 2>&1
if errorlevel 1 (
  echo.
  echo  [X] 没找到 Node.js
  echo.
  echo      这个服务需要 Node.js 20 或更新版本。
  echo      下载: https://nodejs.org/
  echo.
  pause
  exit /b 1
)

for /f "tokens=*" %%v in ('node -v') do set NODEVER=%%v
echo   Node 版本: !NODEVER!

REM 检查主版本号 >= 20
set "VER=!NODEVER:v=!"
for /f "tokens=1 delims=." %%a in ("!VER!") do set "MAJOR=%%a"
if !MAJOR! LSS 20 (
  echo.
  echo  [X] Node.js 版本太低（需要 20+，当前 !NODEVER!^)
  echo.
  pause
  exit /b 1
)

REM ── 参数 ───────────────────────────────────────────────────────
set MODE=%~1
set PORT=%~2
if "!PORT!"=="" set PORT=8799

set ARGS=--port !PORT!

if /i "!MODE!"=="lan" goto :lan
if /i "!MODE!"=="remote" goto :lan
goto :local

:lan
REM 局域网模式：必须带 token，否则服务会拒绝启动。
if "!TELEAGENT_TOKEN!"=="" (
  echo.
  echo   正在生成访问令牌...
  for /f "tokens=*" %%t in ('node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"') do set TOKEN=%%t
  echo.
  echo   ┌────────────────────────────────────────────────┐
  echo   │  访问令牌（请记下来，打开面板要输入）          │
  echo   └────────────────────────────────────────────────┘
  echo.
  echo   !TOKEN!
  echo.
  echo   提示: 下次想用同一个令牌，可以设置环境变量
  echo         TELEAGENT_TOKEN=!TOKEN!
  echo.
) else (
  set TOKEN=!TELEAGENT_TOKEN!
  echo   使用环境变量里的 TELEAGENT_TOKEN
)

set ARGS=!ARGS! --host 0.0.0.0 --token !TOKEN!
goto :run

:local
echo   模式: 仅本机访问
goto :run

:run
REM 口令（用于自动重登），有就用。
if not "!TELEAGENT_PASSPHRASE!"=="" (
  set ARGS=!ARGS! --passphrase "!TELEAGENT_PASSPHRASE!"
  echo   已配置凭据口令（可自动重登）
)

echo.
echo   正在启动服务...
echo.

node src\server\main.js !ARGS!

REM 服务退出后停住，方便看到错误信息。
echo.
echo   服务已退出。
pause
