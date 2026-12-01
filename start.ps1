$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$apiExe = Join-Path $root '.venv\Scripts\python.exe'
$nodeExe = (Get-Command node.exe -ErrorAction Stop).Source
$viteEntry = Join-Path $root 'frontend\node_modules\vite\bin\vite.js'
$logDir = Join-Path $root 'logs'
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
if (-not (Test-Path -LiteralPath $apiExe)) { throw 'Run install.bat before starting the studio.' }
if (-not (Test-Path -LiteralPath $viteEntry)) { throw 'Frontend dependencies are missing. Run install.bat first.' }
foreach ($port in @(8000, 5173)) {
    if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) { throw "Port $port is already in use. Stop the existing service before starting this workspace." }
}
$api = Start-Process -FilePath $apiExe -ArgumentList @('-m','uvicorn','app.main:app','--app-dir','backend','--host','127.0.0.1','--port','8000') -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir 'backend.log') -RedirectStandardError (Join-Path $logDir 'backend-error.log')
$uiArgs = '"{0}" --host 127.0.0.1 --port 5173 --strictPort' -f $viteEntry
$ui = Start-Process -FilePath $nodeExe -ArgumentList $uiArgs -WorkingDirectory (Join-Path $root 'frontend') -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $logDir 'frontend.log') -RedirectStandardError (Join-Path $logDir 'frontend-error.log')
Set-Content -LiteralPath (Join-Path $logDir 'backend.pid') -Value $api.Id -NoNewline
Set-Content -LiteralPath (Join-Path $logDir 'frontend.pid') -Value $ui.Id -NoNewline
Start-Sleep -Seconds 3
$apiReady = $false
$uiReady = $false
for ($attempt = 0; $attempt -lt 8 -and (-not $apiReady -or -not $uiReady); $attempt++) {
    try { $apiReady = (Invoke-RestMethod 'http://127.0.0.1:8000/api/health' -TimeoutSec 3).status -eq 'ok' } catch {}
    try { $uiReady = (Invoke-WebRequest 'http://127.0.0.1:5173' -UseBasicParsing -TimeoutSec 3).StatusCode -eq 200 } catch {}
    if (-not $apiReady -or -not $uiReady) { Start-Sleep -Seconds 1 }
}
$apiOwner = Get-NetTCPConnection -State Listen -LocalPort 8000 -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess
$uiOwner = Get-NetTCPConnection -State Listen -LocalPort 5173 -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess
if ($apiOwner) { Set-Content -LiteralPath (Join-Path $logDir 'backend.pid') -Value $apiOwner -NoNewline }
if ($uiOwner) { Set-Content -LiteralPath (Join-Path $logDir 'frontend.pid') -Value $uiOwner -NoNewline }
if (-not $apiReady -or -not $uiReady) {
    Write-Error "Startup check failed (API=$apiReady, UI=$uiReady). See logs in $logDir."
    exit 1
}
Start-Process 'http://127.0.0.1:5173'
Write-Output 'Universal AI Content Studio is running.'
Write-Output 'Dashboard: http://127.0.0.1:5173'
Write-Output 'Backend docs: http://127.0.0.1:8000/docs'
