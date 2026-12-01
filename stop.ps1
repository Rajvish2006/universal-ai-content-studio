$logDir = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) 'logs'
foreach ($name in @('backend','frontend')) {
    $pidPath = Join-Path $logDir "$name.pid"
    if (Test-Path -LiteralPath $pidPath) {
        $servicePid = [int](Get-Content -LiteralPath $pidPath -Raw)
        if (Get-Process -Id $servicePid -ErrorAction SilentlyContinue) {
            & taskkill.exe /PID $servicePid /T /F | Out-Null
        }
        Remove-Item -LiteralPath $pidPath -Force -ErrorAction SilentlyContinue
    }
}
Write-Output 'Universal AI Content Studio processes stopped.'
