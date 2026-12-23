@echo off
chcp 65001 >nul
title Ascend FAE Ops Platform
cd /d %~dp0
rem Auto-detect WorkBuddy bundled node if node is not in PATH
where node >nul 2>nul
if errorlevel 1 (
  for /d %%v in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do set "PATH=%PATH%;%%v"
)
echo ============================================
echo   Ascend FAE Ops Platform
echo   http://127.0.0.1:7788
echo   Login required (default: admin / fae@123456)
echo   (Close this window to stop the service)
echo ============================================
node server.js
pause
