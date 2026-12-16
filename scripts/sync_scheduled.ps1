# sync_scheduled.ps1 — keep the Docker archive level with live Supabase, unattended.
# Run by Task Scheduler (task "WM Archive Sync"). Works even when Docker Desktop is closed:
#   1. starts Docker Desktop if the engine is down, waits for it
#   2. starts the archive containers if stopped, waits until Postgres answers
#   3. runs scripts/db_sync.mjs (timestamp watermark: catches up everything missed)
# Log: docker/sync.log
$ErrorActionPreference = 'Continue'
$repo = Split-Path -Parent $PSScriptRoot
$log  = Join-Path $repo 'docker\sync.log'
function Log($m) { "$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  $m" | Add-Content -Path $log -Encoding utf8 }

$env:Path += ';C:\Program Files\Docker\Docker\resources\bin;C:\Program Files\nodejs'
Set-Location $repo
Log '--- run start'

function Engine-Up { docker info *> $null; return ($LASTEXITCODE -eq 0) }

if (-not (Engine-Up)) {
  Log 'Docker engine down - starting Docker Desktop'
  if (-not (Get-Process 'Docker Desktop' -ErrorAction SilentlyContinue)) {
    Start-Process 'C:\Program Files\Docker\Docker\Docker Desktop.exe'
  }
  $deadline = (Get-Date).AddMinutes(5)
  while (-not (Engine-Up) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 5 }
  if (-not (Engine-Up)) { Log 'ABORT: Docker engine did not come up in 5 min'; exit 1 }
  Log 'Docker engine is up'
}

foreach ($c in 'wm-archive-db','wm-archive-rest') {
  $state = docker inspect -f '{{.State.Running}}' $c 2>$null
  if ($state -ne 'true') { Log "starting $c"; docker start $c *> $null }
}

$deadline = (Get-Date).AddMinutes(3); $ready = $false
while ((Get-Date) -lt $deadline) {
  docker exec wm-archive-db pg_isready -U monitor -d monitor *> $null
  if ($LASTEXITCODE -eq 0) { $ready = $true; break }
  Start-Sleep -Seconds 3
}
if (-not $ready) { Log 'ABORT: archive Postgres not ready'; exit 1 }

# Keep windows: raw rows older than this are deleted from Supabase ONLY after the gate proves
# Docker already holds them (archive_and_prune.mjs = sync -> gate -> prune). Docker keeps everything.
$env:RUM_KEEP_DAYS = '14'; $env:HEALTH_KEEP_DAYS = '7'
foreach ($l in Get-Content (Join-Path $repo 'docker\.env')) { if ($l -match '^(SUPABASE_URL|SUPABASE_SERVICE_KEY)=(.*)$') { Set-Item "env:$($Matches[1])" ($Matches[2].Trim('"').Trim()) } }
$stamp = Join-Path $repo 'docker\last_prune.txt'
$due = (-not (Test-Path $stamp)) -or ((Get-Date) - (Get-Item $stamp).LastWriteTime).TotalHours -gt 20
$script = if ($due -and $env:SUPABASE_SERVICE_KEY) { 'scripts/archive_and_prune.mjs' } else { 'scripts/db_sync.mjs' }
Log "running $script"
$out = node $script 2>&1 | Where-Object { $_ -notmatch '^NOTICE' } | Out-String
if ($script -like '*prune*' -and $LASTEXITCODE -eq 0) { Set-Content $stamp (Get-Date -Format o) }
$out.Trim().Split("`n") | Select-Object -Last 22 | ForEach-Object { Log $_.TrimEnd() }
Log '--- run end'
