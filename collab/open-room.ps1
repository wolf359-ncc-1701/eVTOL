$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:8787'
$node = (Get-Command node.exe).Source
function Start-RoomProcess($file,$arguments,$log) {
    Start-Process -FilePath $node -ArgumentList (@($file) + $arguments) -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -RedirectStandardOutput (Join-Path $PSScriptRoot "$log.log") -RedirectStandardError (Join-Path $PSScriptRoot "$log-error.log")
}
if (-not (Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort 8787 -ErrorAction SilentlyContinue)) {
    Start-RoomProcess 'server.mjs' @() 'room'
    Start-Sleep -Seconds 2
}
$health = Invoke-RestMethod "$base/health"
if (-not $health.ok) {throw 'Project Room did not start'}
if (Get-Command tailscale.exe -ErrorAction SilentlyContinue) {
    $address = tailscale ip -4 | Select-Object -First 1
    if ($address -and -not (Get-NetTCPConnection -State Listen -LocalAddress $address -LocalPort 8787 -ErrorAction SilentlyContinue)) {
        Start-RoomProcess 'tailnet.mjs' @($address) 'tailnet'
    }
}
$key = (Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'data/owner.key')).Trim()
Start-Process "$base/#token=$key"
