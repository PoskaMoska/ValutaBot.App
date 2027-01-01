param(
    [string]$TaskName = "ValutaBot_S5_Parquet_Archive",
    [int]$DaysInterval = 3
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir
$RunnerScript = Join-Path $ScriptDir "run_s5_archive_sync.ps1"

if (-not (Test-Path $RunnerScript)) {
    throw "Cannot find $RunnerScript"
}

$Action = New-ScheduledTaskAction `
    -Execute "powershell.exe" `
    -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$RunnerScript`"" `
    -WorkingDirectory $RepoRoot

$Trigger = New-ScheduledTaskTrigger -Daily -DaysInterval $DaysInterval -At "12:30PM"
$Settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries

Register-ScheduledTask `
    -TaskName $TaskName `
    -Action $Action `
    -Trigger $Trigger `
    -Settings $Settings `
    -Description "Incrementally archives Railway PostgreSQL subminute_candles (s5) into ml_service/data/s5_archive.parquet every $DaysInterval days." `
    -Force | Out-Null

Write-Host "[OK] Scheduled task '$TaskName' registered (every $DaysInterval days at 12:30, StartWhenAvailable=true)."
