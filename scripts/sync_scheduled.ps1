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
$env:RUM_KEEP_DAYS = '7'; $env:HEALTH_KEEP_DAYS = '3'
foreach ($l in Get-Content (Join-Path $repo 'docker\.env')) { if ($l -match '^(SUPABASE_URL|SUPABASE_SERVICE_KEY)=(.*)$') { Set-Item "env:$($Matches[1])" ($Matches[2].Trim('"').Trim()) } }
$stamp = Join-Path $repo 'docker\last_prune.txt'
$due = (-not (Test-Path $stamp)) -or ((Get-Date) - (Get-Item $stamp).LastWriteTime).TotalHours -gt 5
$script = if ($due -and $env:SUPABASE_SERVICE_KEY) { 'scripts/archive_and_prune.mjs' } else { 'scripts/db_sync.mjs' }
# Every sync is a few hundred API requests, which fills Supabase's free log quota. Every 2 hours is enough
# (retention is a day or more, and the watermark catches up everything missed).
$syncStamp = Join-Path $repo 'docker\last_sync.txt'
if ((-not $due) -and (Test-Path $syncStamp) -and ((Get-Date) - (Get-Item $syncStamp).LastWriteTime).TotalMinutes -lt 115) {
  Log 'sync skipped (ran less than 2 h ago)'
} else {
Log "running $script"
$out = node $script 2>&1 | Where-Object { $_ -notmatch '^NOTICE' } | Out-String
if ($script -like '*prune*' -and $LASTEXITCODE -eq 0) { Set-Content $stamp (Get-Date -Format o) }
$out.Trim().Split("`n") | Select-Object -Last 22 | ForEach-Object { Log $_.TrimEnd() }
Set-Content $syncStamp (Get-Date -Format o)
}
# Shiprocket lead polling is OFF (30 Dec 2026): each export call lists and reads the whole Vercel Blob store,
# which used up the free Blob operations. scripts/sync_shiprocket_leads.mjs stays for a one-off manual run.
# Daily shopper-behaviour report (insights/model.py): once per IST day after 06:00, for yesterday.
# Trains on the Docker archive, writes insights/out/report_<day>.{json,md} and publishes to Supabase.
try {
  $ist = [System.TimeZoneInfo]::ConvertTimeBySystemTimeZoneId([DateTime]::UtcNow, 'India Standard Time')
  $day = $ist.AddDays(-1).ToString('yyyy-MM-dd')
  $rep = Join-Path $repo "insights\out\report_$day.json"
  if ($ist.Hour -ge 6 -and -not (Test-Path $rep)) {
    $py = (Get-Command python -ErrorAction SilentlyContinue).Source
    if ($py) {
      Log "running insights/model.py $day"
      $o = & $py -W ignore (Join-Path $repo 'insights\model.py') $day 2>&1 | Out-String
      $o.Trim().Split("`n") | Select-Object -Last 6 | ForEach-Object { Log $_.TrimEnd() }
    } else { Log 'insights skipped: python not found' }
  }
} catch { Log "insights error: $($_.Exception.Message)" }
Log '--- run end'
