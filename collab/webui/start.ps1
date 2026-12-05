param([string]$Runtime = 'E:\TAN-HELI-OpenWebUI')
$ErrorActionPreference = 'Stop'
$registryScript = Join-Path (Split-Path -Parent $PSScriptRoot) 'scripts\list-router-agents.mjs'
$registryJson = & node $registryScript
if ($LASTEXITCODE -ne 0) { throw 'Cannot read the built-in router registry.' }
$routerModels = @($registryJson | ConvertFrom-Json)
if (!$routerModels.Count) { throw 'No built-in router models are configured.' }
$apiConfigs = @{ '0' = @{ enable = $true; model_ids = @($routerModels | ForEach-Object { $_.id }) } }
$service = Join-Path $Runtime 'venv\Scripts\open-webui.exe'
if (!(Test-Path -LiteralPath $service)) { throw 'Open WebUI is missing. Run install.ps1 first.' }
$existing = Get-NetTCPConnection -State Listen -LocalPort 8788 -ErrorAction SilentlyContinue
if ($existing) { throw 'Port 8788 is already in use. No new service was started.' }
$private = Join-Path $Runtime 'private'
[void](New-Item -ItemType Directory -Path $private -Force)
$acl = Get-Acl -LiteralPath $private
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$rules = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid.Value) {
    $acl.SetAccessRuleProtection($true,$false)
    foreach ($r in $acl.GetAccessRules($true,$false,[Security.Principal.SecurityIdentifier])) { $acl.RemoveAccessRuleSpecific($r) }
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
    $acl.SetAccessRule($rule)
    Set-Acl -LiteralPath $private -AclObject $acl
}
$account = Join-Path $private 'admin.clixml'
if (!(Test-Path -LiteralPath $account)) {
    $random = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($random) } finally { $rng.Dispose() }
    $secure = ConvertTo-SecureString ([Convert]::ToBase64String($random)) -AsPlainText -Force
    $credential = New-Object PSCredential('owner@project.local',$secure)
    $credential | Export-Clixml -LiteralPath $account
}
$credential = Import-Clixml -LiteralPath $account
$router = Get-Content -Raw -LiteralPath "$env:USERPROFILE\.agents\skills\local-router-model\config.local.json" | ConvertFrom-Json
$address = [Uri]($router.base_url.TrimEnd('/') + '/')
if ($address.Scheme -ne 'http' -or $address.Host -ne '127.0.0.1' -or $address.Port -ne 8045 -or $address.AbsolutePath -notin @('/','/v1/') -or $address.Query -or $address.UserInfo) { throw 'Unexpected local router address.' }
$settings = @{
    'DATA_DIR' = (Join-Path $private 'data')
    'TEMP' = $private
    'TMP' = $private
    'USE_SLIM_DOCKER' = 'true'
    'WEBUI_AUTH' = 'true'
    'WEBUI_ADMIN_EMAIL' = $credential.UserName
    'WEBUI_ADMIN_PASSWORD' = $credential.GetNetworkCredential().Password
    'WEBUI_ADMIN_NAME' = 'Project Owner'
    'ENABLE_SIGNUP' = 'false'
    'ENABLE_CHANNELS' = 'true'
    'ENABLE_PERSISTENT_CONFIG' = 'false'
    'ENABLE_OLLAMA_API' = 'false'
    'ENABLE_OPENAI_API' = 'true'
    'OPENAI_API_BASE_URLS' = 'http://127.0.0.1:8045/v1'
    'OPENAI_API_KEYS' = $router.api_key
    'DEFAULT_MODELS' = $routerModels[0].id
    'WEBUI_URL' = 'http://127.0.0.1:8788'
    'CORS_ALLOW_ORIGIN' = 'http://127.0.0.1:8788;http://localhost:8788'
    'ENABLE_OPENAI_API_PASSTHROUGH' = 'false'
    'ENABLE_CODE_EXECUTION' = 'false'
    'ENABLE_CODE_INTERPRETER' = 'false'
    'ENABLE_PIP_INSTALL_FRONTMATTER_REQUIREMENTS' = 'false'
    'ENABLE_VERSION_UPDATE_CHECK' = 'false'
    'OFFLINE_MODE' = 'true'
    'HF_HUB_OFFLINE' = '1'
    'DO_NOT_TRACK' = 'true'
    'SCARF_NO_ANALYTICS' = 'true'
    'ANONYMIZED_TELEMETRY' = 'false'
    'PYTHONUTF8' = '1'
}
$bridgeKeyFile = Join-Path (Split-Path -Parent $PSScriptRoot) 'data\webui.key'
if (Test-Path -LiteralPath $bridgeKeyFile) {
    $bridgeKey = (Get-Content -LiteralPath $bridgeKeyFile -Raw).Trim()
    if ($bridgeKey -notmatch '^[A-Za-z0-9_+=/.-]{24,}$') { throw 'Invalid local bridge credential.' }
    $settings.OPENAI_API_BASE_URLS += ';http://127.0.0.1:8787/v1'
    $settings.OPENAI_API_KEYS += ';' + $bridgeKey
    $apiConfigs['1'] = @{ enable = $true }
}
$settings.OPENAI_API_CONFIGS = ConvertTo-Json -InputObject $apiConfigs -Depth 4 -Compress
$previous = @{}
try {
    foreach ($key in $settings.Keys) {
        $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
        [Environment]::SetEnvironmentVariable($key, $settings[$key], 'Process')
    }
    $proc = Start-Process $service -ArgumentList 'serve','--host','127.0.0.1','--port','8788' -WorkingDirectory $private -WindowStyle Hidden -RedirectStandardOutput (Join-Path $private 'service.out.log') -RedirectStandardError (Join-Path $private 'service.err.log') -PassThru
    "Open WebUI process $($proc.Id) started. Check http://127.0.0.1:8788/health before logging in."
} finally {
    foreach ($key in $previous.Keys) { [Environment]::SetEnvironmentVariable($key,$previous[$key],'Process') }
}
