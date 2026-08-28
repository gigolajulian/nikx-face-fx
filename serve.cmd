@echo off
REM Browsers block getUserMedia and fetch() on file:// - so the app must be
REM served over http. localhost counts as a secure origin, so this is enough.
cd /d "%~dp0"
where node >nul 2>nul || (
  echo Node.js was not found on PATH.
  echo Install Node, or serve this folder with any static web server over http://.
  pause
  exit /b 1
)
start "" http://localhost:8080/
node serve.js 8080
