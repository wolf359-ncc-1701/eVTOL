param([string]$Runtime = 'E:\TAN-HELI-OpenWebUI')
$ErrorActionPreference = 'Stop'
# 0.13.5 uses an absolute Unix temp directory on import, including on Windows.
$file = Join-Path $Runtime 'venv\Lib\site-packages\open_webui\utils\machines\managed.py'
$src = [IO.File]::ReadAllText($file)
$original = "RUN_DIR = Path(tempfile.mkdtemp(prefix='open-webui-', dir='/tmp'))"
$fixed = "RUN_DIR = Path(tempfile.mkdtemp(prefix='open-webui-'))"
if ($src.Contains($fixed)) { return }
if (!$src.Contains($original)) { throw 'Unrecognized Open WebUI source. Refusing to patch.' }
# Atomic replacement avoids changing the hardlinked file in uv's shared cache.
$new = "$file.$([guid]::NewGuid().ToString('N')).tmp"
[IO.File]::WriteAllText($new, $src.Replace($original,$fixed), (New-Object Text.UTF8Encoding($false)))
[IO.File]::Replace($new, $file, "$new.original")
