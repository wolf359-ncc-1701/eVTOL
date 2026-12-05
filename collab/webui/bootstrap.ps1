param([string]$Runtime = 'E:\TAN-HELI-OpenWebUI')
$ErrorActionPreference = 'Stop'
$registryScript = Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts\list-router-agents.mjs'
$registryJson = & node $registryScript
if ($LASTEXITCODE -ne 0) { throw 'Cannot read the built-in router registry.' }
$routerModels = @($registryJson | ConvertFrom-Json)
if (!$routerModels.Count) { throw 'No built-in router models are configured.' }
$base = 'http://127.0.0.1:8788'
$listener = @(Get-NetTCPConnection -State Listen -LocalPort 8788)
if ($listener.Count -ne 1 -or $listener[0].LocalAddress -ne '127.0.0.1') { throw 'Expected one IPv4 loopback listener.' }
$proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $listener[0].OwningProcess)
$parent = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $proc.ParentProcessId)
$expected = [IO.Path]::GetFullPath((Join-Path $Runtime 'venv\Scripts\open-webui.exe'))
if (($proc.ExecutablePath -ne $expected) -and ($parent.ExecutablePath -ne $expected) -and !($proc.CommandLine -and $proc.CommandLine.Contains($expected))) { throw 'Unknown service on port 8788. Login aborted.' }
$credential = Import-Clixml -LiteralPath (Join-Path $Runtime 'private\admin.clixml')
function PostLocal($path,$body,$headers=@{}) {
    $payload = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -Depth 8 -Compress -InputObject $body))
    Invoke-RestMethod "$base$path" -Method Post -Headers $headers -Body $payload -ContentType 'application/json; charset=utf-8' -TimeoutSec 60
}
$login = PostLocal '/api/v1/auths/signin' @{email=$credential.UserName; password=$credential.GetNetworkCredential().Password}
if (!$login.token -or $login.role -ne 'admin') { throw 'Admin login failed.' }
$headers = @{Authorization=('Bearer ' + $login.token)}
$channels = Invoke-RestMethod "$base/api/v1/channels/list" -Headers $headers
$channel = $channels | Where-Object { $_.name -eq 'tan-heli' } | Select-Object -First 1
if (!$channel) {
    $channel = PostLocal '/api/v1/channels/create' @{name='tan-heli'; is_private=$true; type='group'; access_grants=@(); description='Private project discussion'; user_ids=@()} $headers
}
$models = Invoke-RestMethod "$base/api/v1/models/all" -Headers $headers
foreach ($model in $routerModels) {
    $alias = if ($model.agent -eq 'neon') { 'project-gemini' } else { 'project-' + $model.agent }
    $name = [Globalization.CultureInfo]::InvariantCulture.TextInfo.ToTitleCase($model.agent)
    if (!($models | Where-Object { $_.id -eq $alias })) {
        $null = PostLocal '/api/v1/models/create' @{
            id = $alias
            base_model_id = $model.id
            name = $name
            meta = @{ description = "$name via local router" }
            params = @{}
            access_grants = @()
        } $headers
    }
}
$visible = (Invoke-RestMethod "$base/api/models" -Headers $headers).data.id
if ($visible -notcontains 'project-gemini') { throw 'Cannot see the workspace model.' }
if (!$channel.id -or $channel.type -ne 'group' -or !$channel.is_private) { throw 'Cannot verify private channel.' }
"Private channel: $base/channels/$($channel.id)"
"Visible model IDs: $($visible -join ', ')"
