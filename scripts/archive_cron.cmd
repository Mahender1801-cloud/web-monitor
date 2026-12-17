@echo off
rem ============================================================================
rem archive_cron.cmd - the daily "keep Supabase on Free, Docker holds all" job.
rem Registered in Windows Task Scheduler. Loads secrets from docker\.env, then
rem runs: sync Supabase -> Docker, verify the archive covers the prune range,
rem then trim raw older than the keep window from Supabase. Aggregates untouched.
rem If Docker is down the sync fails and NOTHING is pruned (safe by design).
rem ============================================================================
setlocal enabledelayedexpansion
cd /d "C:\Users\hp\Documents\Hashtag Work\Apps and Tools\Monitor\repo-clone"

rem Load KEY=VALUE pairs from docker\.env (eol=# skips comment lines).
for /f "usebackq eol=# tokens=1,* delims==" %%a in ("docker\.env") do set "%%a=%%b"

rem Smart retention: keep ~6 months of raw in Supabase (Sep slice stays until
rem ~mid-March, then ages out), 2 weeks of health. Docker keeps everything.
set RUM_KEEP_DAYS=180
set HEALTH_KEEP_DAYS=14

set LOG=%TEMP%\wm_archive_cron.log
echo ================ %DATE% %TIME% ================ >> "%LOG%"
node scripts\archive_and_prune.mjs >> "%LOG%" 2>&1
echo exit=%ERRORLEVEL% >> "%LOG%"
endlocal
