param([switch]$CheckOnly)
$ErrorActionPreference = 'Stop'
$room = (Resolve-Path -LiteralPath $PSScriptRoot).Path
$node = (Get-Command node.exe).Source
$sources = Get-Content -Encoding utf8 -Raw -LiteralPath (Join-Path $room 'release-files.json') | ConvertFrom-Json
$count = 0
foreach ($src in $sources) {
  if ($src -isnot [string]) { throw 'Invalid release source list.' }
  if ($src -notmatch '\.m?js$') { continue }
  & $node --check (Join-Path $room $src)
  if ($LASTEXITCODE -ne 0) {throw "Syntax error in $src"}
  $count++
}
if ($count -eq 0) { throw 'No scripts found in the release manifest.' }
if ($CheckOnly) { Write-Output "Preflight passed for $count scripts."; return }
$base = 'http://127.0.0.1:8787'
$key = [IO.File]::ReadAllText((Join-Path $room 'data/owner.key')).Trim()
$auth = @{ Authorization = "Bearer $key" }
$before = Invoke-RestMethod "$base/api/state" -Headers $auth -TimeoutSec 10
if ($before.me.role -ne 'owner') { throw 'The listener is not this room.' }
$version = (Get-Content -Encoding utf8 -Raw -LiteralPath (Join-Path $room 'release.json') | ConvertFrom-Json).version
$socket = @(Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort 8787)
if ($socket.Count -ne 1) { throw 'Expected one loopback listener.' }
$old = Get-CimInstance Win32_Process -Filter "ProcessId=$($socket[0].OwningProcess)"
if ($old.Name -ne 'node.exe' -or $old.CommandLine -notmatch '(?:^|[ /\\"])server\.mjs"?\s*$') { throw 'Listener is not the room Node process.' }
Push-Location -LiteralPath $room
try {
  @'
const {DatabaseSync,backup}=require('node:sqlite'),fs=require('node:fs'),path=require('node:path');
const pause=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
  const dir=path.resolve('data'),db=new DatabaseSync(path.join(dir,'room.sqlite'));
  const copies=path.join(dir,'backups');fs.mkdirSync(copies,{recursive:true});
  await backup(db,path.join(copies,'room-before-'+new Date().toISOString().replace(/[:.]/g,'-')+'.sqlite'));
  db.exec('PRAGMA busy_timeout=300');
  const { builtinAgents } = await import('./src/runtime/agent-runtime.mjs');
  const placeholders = builtinAgents.map(() => '?').join(',');
  const end=Date.now()+600000;
  for(;;){
    if(Date.now()>end)throw Error('Room remained busy. The original server is still running.');
    try {db.exec('BEGIN IMMEDIATE');} catch(e){if(/busy|locked/i.test(e.message)){await pause(400);continue;}throw e;}
    const active=db.prepare(`SELECT count(*) n FROM tasks WHERE status='running' OR (status='queued' AND agent IN (${placeholders}))`).get(...builtinAgents).n;
    if(!active){try{process.kill(Number(process.argv[2]));}finally{db.exec('ROLLBACK');}break;}
    db.exec('ROLLBACK');await pause(1500);
  }
  db.close();console.log('Database snapshot saved. No active job at cutover.');
})().catch(e=>{console.error(e.message);process.exitCode=1;});
'@ | & $node --disable-warning=ExperimentalWarning - $old.ProcessId
  if ($LASTEXITCODE -ne 0) { throw 'Could not perform a safe cutover.' }
  Wait-Process -Id $old.ProcessId -Timeout 5 -ErrorAction SilentlyContinue
  $stamp = Get-Date -Format yyyyMMdd-HHmmss
  $new = Start-Process -FilePath $node -ArgumentList 'server.mjs' -WorkingDirectory $room -WindowStyle Hidden -RedirectStandardOutput (Join-Path $room "room-$stamp.log") -RedirectStandardError (Join-Path $room "room-$stamp-error.log") -PassThru
  for ($i=0; $i -lt 35; $i++) {
    Start-Sleep -Milliseconds 250
    if ($new.HasExited) {throw "Room exited with $($new.ExitCode). Inspect room-$stamp-error.log."}
    try {$health=Invoke-RestMethod "$base/health" -TimeoutSec 2} catch {continue}
    if ($health.ok -and $health.version -eq $version) {
      $after = Invoke-RestMethod "$base/api/state" -Headers $auth -TimeoutSec 10
      if($after.me.role -ne 'owner' -or $after.release.version -ne $version) {throw 'The authenticated state failed validation.'}
      [pscustomobject]@{Version=$version;Process=$new.Id;ThreadsBefore=@($before.threads).Count;ThreadsAfter=@($after.threads).Count;MessagesBefore=@($before.messages).Count;MessagesAfter=@($after.messages).Count;FilesBefore=@($before.files).Count;FilesAfter=@($after.files).Count}
      return
    }
  }
  throw 'New release did not pass its health check.'
} finally {Pop-Location}
