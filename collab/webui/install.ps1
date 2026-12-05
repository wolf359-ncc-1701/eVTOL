param([string]$Runtime = 'E:\TAN-HELI-OpenWebUI', [string]$Python = '3.12')
$ErrorActionPreference = 'Stop'
$runtimePath = [IO.Path]::GetFullPath($Runtime)
if ((Get-PSDrive -Name ($runtimePath.Substring(0,1))).Free -lt 2GB) { throw 'Choose a drive with at least 2 GiB free.' }
foreach ($dir in @($runtimePath, "$runtimePath\cache", "$runtimePath\tmp")) { [void](New-Item -ItemType Directory -Force -Path $dir) }
$old = @{}
try {
    $settings = @{UV_CACHE_DIR="$runtimePath\cache"; TEMP="$runtimePath\tmp"; TMP="$runtimePath\tmp"; UV_CONCURRENT_DOWNLOADS='8'; UV_HTTP_TIMEOUT='120'}
    $proxy = [Net.WebRequest]::GetSystemWebProxy().GetProxy([Uri]'https://pypi.org/')
    if ($proxy.Host -ne 'pypi.org' -and !$env:HTTPS_PROXY) { $settings.HTTPS_PROXY = $proxy.AbsoluteUri }
    foreach ($key in $settings.Keys) { $old[$key]=[Environment]::GetEnvironmentVariable($key,'Process'); [Environment]::SetEnvironmentVariable($key,$settings[$key],'Process') }
    $venv = "$runtimePath\venv\Scripts\python.exe"
    if (!(Test-Path $venv)) {
        uv venv --python $Python "$runtimePath\venv"
        if ($LASTEXITCODE) { throw 'uv venv failed' }
    }
    $req = "$runtimePath\requirements-slim.txt"
    Invoke-WebRequest -UseBasicParsing 'https://raw.githubusercontent.com/open-webui/open-webui/v0.13.5/backend/requirements-slim.txt' -OutFile $req
    uv pip install --system-certs --only-binary ':all:' --python $venv -r $req
    if ($LASTEXITCODE) { throw 'Installing slim dependencies failed' }
    uv pip install --system-certs --no-deps --python $venv 'open-webui==0.13.5'
    if ($LASTEXITCODE) { throw 'Installing Open WebUI failed' }
    & "$PSScriptRoot\windows-temp.ps1" -Runtime $runtimePath
} finally {
    foreach ($key in $old.Keys) { [Environment]::SetEnvironmentVariable($key,$old[$key],'Process') }
}
