Write-Host "Starting Universal AI Content Studio on http://127.0.0.1:3000 ..."
$proc = Start-Process -FilePath "npm.cmd" -ArgumentList "run","start" -PassThru -WindowStyle Hidden
$proc.Id | Out-File -FilePath "data\studio.pid" -Encoding ascii
Write-Host "Started PID $($proc.Id). Open http://127.0.0.1:3000"
