$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir
$ExportScript = Join-Path $ScriptDir "export_s5_archive.py"
$LogFile = Join-Path $ScriptDir "s5_archive_sync.log"

$Timestamp = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
Add-Content -Path $LogFile -Value "[$Timestamp] Starting s5 Parquet incremental sync..."

try {
    Push-Location $RepoRoot
    $hasDotEnvUrl = $false
    foreach ($cand in @((Join-Path $ScriptDir ".env"), (Join-Path $RepoRoot ".env"), (Join-Path $HOME ".env"))) {
        if ((Test-Path $cand) -and (Select-String -Quiet -Pattern '^(export\s+)?(DATABASE_PUBLIC_URL|DATABASE_URL)=' -Path $cand)) {
            $hasDotEnvUrl = $true
            break
        }
    }

    if ($env:DATABASE_PUBLIC_URL -or $env:DATABASE_URL -or $hasDotEnvUrl) {
        $out = & py $ExportScript 2>&1
    } else {
        $env:RAILWAY_TOKEN = ""
        $out = & railway run `
            --project "a41ec772-6ded-4770-88c1-f10e5be9c1c3" `
            --environment "8d6a3bba-3b51-4f0d-867f-12d3b43d95a2" `
            --service "9ff314fe-27a1-4dde-bb15-e41a88cb345f" `
            -- py $ExportScript 2>&1
    }

    $exitCode = $LASTEXITCODE
    Add-Content -Path $LogFile -Value ($out | Out-String).Trim()
    if ($exitCode -ne 0) {
        throw "export_s5_archive.py exited with code $exitCode"
    }
} catch {
    Add-Content -Path $LogFile -Value "[ERROR] $($_.Exception.Message)"
    throw
} finally {
    Pop-Location
}
