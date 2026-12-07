param(
    [string]$WorkerDir = "C:\AIChannelWorker",
    [string]$TaskName = "AIChannelLocalWorker"
)

$ErrorActionPreference = "Stop"
$BatPath = Join-Path $WorkerDir "start-worker.bat"
if (!(Test-Path $BatPath)) {
    throw "Could not find $BatPath. Copy windows-worker files to $WorkerDir first."
}

$Action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c `"$BatPath`"" -WorkingDirectory $WorkerDir
$TriggerStartup = New-ScheduledTaskTrigger -AtStartup
$TriggerLogon = New-ScheduledTaskTrigger -AtLogOn
$Settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -RestartCount 999 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit (New-TimeSpan -Days 365)

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger @($TriggerStartup, $TriggerLogon) `
    -Settings $Settings `
    -Description "Autonomous AI Channel Manager Local RTX 3060 + Ollama Worker (outbound polling only)" `
    -Force

Write-Host "Registered Windows Scheduled Task '$TaskName' cleanly."
