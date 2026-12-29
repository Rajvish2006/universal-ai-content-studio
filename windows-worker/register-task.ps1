param(
    [string]$WorkerDir = "C:\AIChannelWorker",
    [string]$TaskName = "AIChannelLocalWorker",
    [switch]$Headless = $true,
    [switch]$Unregister
)

$ErrorActionPreference = "Stop"

if ($Unregister) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "Removed Windows Scheduled Task '$TaskName'."
    exit 0
}

$PythonwPath = Join-Path $WorkerDir ".venv\Scripts\pythonw.exe"
$WorkerScript = Join-Path $WorkerDir "worker.py"
$BatPath = Join-Path $WorkerDir "start-worker.bat"

if (!(Test-Path $WorkerScript)) {
    throw "Could not find $WorkerScript. Copy windows-worker files to $WorkerDir first."
}

if ($Headless -and (Test-Path $PythonwPath)) {
    $Action = New-ScheduledTaskAction -Execute $PythonwPath -Argument "`"$WorkerScript`"" -WorkingDirectory $WorkerDir
} elseif (Test-Path $BatPath) {
    $Action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$BatPath`"" -WorkingDirectory $WorkerDir
} else {
    throw "Neither $PythonwPath nor $BatPath found. Run install-worker.bat first."
}

$TriggerStartup = New-ScheduledTaskTrigger -AtStartup
$TriggerLogon = New-ScheduledTaskTrigger -AtLogOn
$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -Hidden `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit (New-TimeSpan -Days 365) `
    -MultipleInstances IgnoreNew

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger @($TriggerStartup, $TriggerLogon) `
    -Settings $Settings `
    -Description "Headless Autonomous AI Channel Manager Local RTX 3060 + Ollama Worker (outbound polling only, no browser)" `
    -Force

Write-Host "Registered headless Windows Scheduled Task '$TaskName' cleanly."
Write-Host "Start now: Start-ScheduledTask -TaskName '$TaskName'"
Write-Host "Logs:      Get-Content -Wait `"$WorkerDir\logs\worker.log`""
