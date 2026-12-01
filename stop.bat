@echo off
setlocal
if exist data\studio.pid (
  for /f %%p in (data\studio.pid) do taskkill /PID %%p /T /F >nul 2>nul
  del data\studio.pid >nul 2>nul
)
for /f "tokens=5" %%a in ('netstat -aon ^| findstr :3000 ^| findstr LISTENING') do (
  taskkill /PID %%a /T /F >nul 2>nul
)
echo Universal AI Content Studio stopped.
