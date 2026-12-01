@echo off
setlocal
cd /d "%~dp0"
echo === Universal AI Content Studio setup ===
where node >nul 2>nul || (echo Node.js 20+ is required. & exit /b 1)
set "PYTHON_EXE="
if exist "%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe" set "PYTHON_EXE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe"
if not defined PYTHON_EXE for /f "delims=" %%P in ('where python 2^>nul') do if not defined PYTHON_EXE set "PYTHON_EXE=%%P"
if not defined PYTHON_EXE (echo Python 3.11+ is required. & exit /b 1)
"%PYTHON_EXE%" -c "import sys; assert sys.version_info >= (3,11), 'Python 3.11+ is required'" || (echo A working Python 3.11+ installation is required. & exit /b 1)
node -e "const v=process.versions.node.split('.')[0]; if(+v<20) process.exit(1)" || (echo Node.js 20+ is required. & exit /b 1)
if not exist .venv "%PYTHON_EXE%" -m venv .venv || exit /b 1
call .venv\Scripts\activate.bat
python -m pip install --upgrade pip
pip install -r backend\requirements.txt || exit /b 1
pushd frontend
call npm install || (popd & exit /b 1)
popd
if not exist .env copy .env.example .env >nul
python health_check.py --init
if errorlevel 1 exit /b 1
echo.
echo Setup complete. Edit .env to configure AI and platform credentials.
echo Simulation mode is enabled; public publishing is disabled.
endlocal
