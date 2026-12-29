@echo off
setlocal
cd /d "%~dp0"

echo [AIChannelWorker] Installing Windows Local Worker into %CD% ...
python --version >nul 2>&1
if errorlevel 1 (
    echo ERROR: Python 3.10+ not found in PATH. Install Python 3.11+ and retry.
    exit /b 1
)

if not exist ".venv" (
    python -m venv .venv
)

call ".venv\Scripts\activate.bat"
python -m pip install --upgrade pip
pip install -r requirements.txt

if not exist ".env" (
    copy ".env.example" ".env" >nul
    echo Created .env from .env.example. Edit .env with your CLOUD_API_URL and WORKER_TOKEN.
)

ffmpeg -version >nul 2>&1
if errorlevel 1 (
    echo WARNING: ffmpeg not detected on PATH. Install FFmpeg (winget install Gyan.FFmpeg) for video rendering.
) else (
    echo FFmpeg detected OK.
)

curl -s http://127.0.0.1:11434/api/tags >nul 2>&1
if errorlevel 1 (
    echo WARNING: Ollama not responding at http://127.0.0.1:11434. Start Ollama desktop/service and run:
    echo   ollama pull qwen3:8b
    echo   ollama pull qwen3:4b
    echo   ollama pull llama3.2:latest
    echo   ollama pull nomic-embed-text
) else (
    echo Ollama detected OK.
)

echo Installation complete. Run start-worker.bat or register-task.ps1 for auto-start.
endlocal
