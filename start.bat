@echo off
setlocal enabledelayedexpansion

REM ===============================================================
REM  TeleAgent Helper - Windows one-click start
REM
REM  Usage:
REM    start.bat              local only (127.0.0.1)
REM    start.bat lan          LAN access (panel password login)
REM    start.bat lan 9000     LAN + custom port
REM
REM  IMPORTANT - why this file is pure ASCII:
REM
REM  cmd.exe reads a .bat byte-by-byte. It does NOT honour a BOM and does
REM  NOT decode UTF-8. If Chinese characters sit in this file as UTF-8
REM  (3 bytes each) while cmd is in code page 936, the parser can split
REM  inside a multi-byte sequence and swallow the line ending, so commands
REM  and `goto` labels stop matching - the window flashes and exits.
REM
REM  So: this file stays ASCII-only. Chinese output is produced at runtime
REM  by `node -e` (UTF-8 safe), see the :say helper at the bottom.
REM ===============================================================

cd /d "%~dp0"

REM ---- locate Node ----------------------------------------------
REM The release bundle ships runtime\node.exe, prefer it so the user does
REM not need Node installed. Fall back to a system node only if missing.

set "NODE_BIN="
set "NODE_SOURCE="

if exist "%~dp0runtime\node.exe" (
  set "NODE_BIN=%~dp0runtime\node.exe"
  set "NODE_SOURCE=bundled"
  goto :gotnode
)

where node >nul 2>&1
if not errorlevel 1 (
  set "NODE_BIN=node"
  set "NODE_SOURCE=system"
  goto :gotnode
)

echo.
echo  [X] No usable Node.js runtime found.
echo.
echo      This service needs Node.js 20 or newer. Two options:
echo.
echo        1. Use the official release bundle (ships its own runtime)
echo           https://github.com/sxdhhh/TeleAgentHelper-JS/releases
echo.
echo        2. Install Node.js yourself
echo           https://nodejs.org/
echo.
pause
exit /b 1

:gotnode
for /f "tokens=*" %%v in ('"!NODE_BIN!" -v 2^>nul') do set "NODEVER=%%v"

REM ---- version check: must be Node 20+ ---------------------------
set "VER=!NODEVER:v=!"
for /f "tokens=1 delims=." %%a in ("!VER!") do set "MAJOR=%%a"
if !MAJOR! LSS 20 (
  echo.
  echo  [X] Node.js too old: !NODEVER! - need 20 or newer.
  echo.
  pause
  exit /b 1
)

REM ---- arguments ------------------------------------------------
set "MODE=%~1"
set "PORT=%~2"
if "!PORT!"=="" set "PORT=8799"

set "ARGS=--port !PORT!"

if /i "!MODE!"=="lan"    goto :lan
if /i "!MODE!"=="remote" goto :lan
if /i "!MODE!"=="local"  goto :local
if "!MODE!"==""          goto :local

echo.
echo  [X] Unknown mode: !MODE!
echo      Available: local / lan
echo.
pause
exit /b 1

:local
echo.
echo   Mode: local only (127.0.0.1)
goto :run

:lan
REM LAN mode exposes the panel to the network. The panel always requires
REM a password, so no token needs to be generated here.
echo.
echo   Mode: LAN (panel login required)
goto :run

:run
REM Optional passphrase for encrypted credential storage (auto re-login).
if not "!TELEAGENT_PASSPHRASE!"=="" (
  set "ARGS=!ARGS! --passphrase "!TELEAGENT_PASSPHRASE!""
  echo   Passphrase configured (auto re-login enabled)
)

echo.
echo   Starting TeleAgent Helper...
echo.
echo   Node: !NODEVER! (!NODE_SOURCE!)

"!NODE_BIN!" src\server\main.js !ARGS!
set "RUNCODE=%ERRORLEVEL%"

echo.
if not "%RUNCODE%"=="0" (
  echo   [X] Service exited with code %RUNCODE%.
) else (
  echo   Service stopped.
)
echo.
echo   If the window closes too fast, run this file from cmd.exe
echo   to keep the output visible.
echo.
pause
exit /b %RUNCODE%

REM ---- helpers ---------------------------------------------------
:say
REM Print one UTF-8 string reliably.
REM
REM node writes the bytes as-is; we switch the console to UTF-8 (65001)
REM right before printing and restore the previous code page afterwards.
REM A global `chcp 65001` would corrupt this batch file's own parsing,
REM so the switch is scoped to this label only.
REM
REM NOTE: only called with ASCII-safe arguments today; kept for future
REM use when a localized message is needed.
set "OLDCP="
for /f "tokens=2 delims=:" %%c in ('chcp') do set "OLDCP=%%c"
set "OLDCP=!OLDCP: =!"
chcp 65001 >nul 2>&1
"!NODE_BIN!" -e "process.stdout.write(process.argv[1]+'\n')" %~1
if not "!OLDCP!"=="" chcp !OLDCP! >nul 2>&1
goto :eof