@echo off
setlocal
echo Starting Universal AI Content Studio on http://127.0.0.1:3000 ...
start "Universal AI Content Studio" cmd /c "npm run start > data\studio.log 2>&1"
echo Server starting in background. Visit http://127.0.0.1:3000
