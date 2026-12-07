@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo Virtual environment not found. Run install-worker.bat first.
    exit /b 1
)

:loop
echo [%DATE% %TIME%] Starting AIChannelWorker...
".venv\Scripts\python.exe" worker.py
echo [%DATE% %TIME%] Worker exited with code %ERRORLEVEL%. Restarting in 5 seconds...
timeout /t 5 /nobreak >nul
goto loop
