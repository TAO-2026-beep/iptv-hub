@echo off
REM ============================================================
REM  Windows 双击部署入口
REM  等价于在 Git Bash 里执行 bash deploy.sh
REM ============================================================
setlocal
cd /d "%~dp0"

where bash >nul 2>nul
if %errorlevel%==0 (
  bash "%~dp0deploy.sh" %*
) else (
  echo [错误] 未找到 Git Bash。
  echo 请安装 Git for Windows 后重试，或改用 deploy-login.sh
  pause
  exit /b 1
)

pause
