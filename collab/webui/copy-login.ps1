param([string]$Runtime = 'E:\TAN-HELI-OpenWebUI')
$ErrorActionPreference='Stop'
$credential = Import-Clixml -LiteralPath (Join-Path $Runtime 'private\admin.clixml')
$pw = $credential.GetNetworkCredential().Password
Set-Clipboard -Value $pw
Write-Host "Login at http://127.0.0.1:8788 as $($credential.UserName). The password is on your clipboard. It clears after 45 seconds unless replaced."
Start-Sleep -Seconds 45
if ((Get-Clipboard -Raw) -eq $pw) { Set-Clipboard -Value '' }
