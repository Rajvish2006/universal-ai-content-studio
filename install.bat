@echo off
setlocal
echo Installing Universal AI Content Studio dependencies...
where node >nul 2>nul
if %errorlevel% neq 0 (
  echo Node.js 22+ is required. Install from https://nodejs.org/
  exit /b 1
)
call npm ci --ignore-scripts
if %errorlevel% neq 0 exit /b %errorlevel%

if not exist .env (
  copy .env.example .env >nul
  echo Created .env from .env.example. Configure your keys before live OAuth/AI use.
)

call npm run build
if %errorlevel% neq 0 exit /b %errorlevel%
echo Install complete. Run start.bat to launch Universal AI Content Studio.
