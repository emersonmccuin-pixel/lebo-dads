$ErrorActionPreference = 'Stop'
$reviewRoot = Split-Path -Parent $PSScriptRoot
$reviewPort = 5199
$reviewUrl = "http://localhost:$reviewPort"
$reviewNode = (Get-Command node -ErrorAction Stop).Source
$reviewServer = Join-Path $reviewRoot 'serve.mjs'
if ((Get-Content -LiteralPath $reviewServer -Raw) -notmatch 'process\.env\.HOST') {
    throw 'Local review requires serve.mjs to pass process.env.HOST to server.listen.'
}
if (Get-NetTCPConnection -LocalPort $reviewPort -State Listen -ErrorAction SilentlyContinue) {
    throw "Port $reviewPort is already occupied. This launcher will not replace that process."
}
$reviewData = Join-Path $PSScriptRoot 'moderation-local-data'
New-Item -ItemType Directory -Path $reviewData -Force | Out-Null
$reviewKeys = @(
    'DATABASE_URL', 'RAILWAY_ENVIRONMENT', 'RAILWAY_PROJECT_ID',
    'RESEND_API_KEY', 'EMAIL_FROM', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY',
    'GOOGLE_CLIENT_ID', 'ADMIN_EMAILS', 'ADMIN_CLAIM_CODE', 'HOME_KEY',
    'VAPID_PUBLIC', 'VAPID_PRIVATE', 'NODE_OPTIONS',
    'DEV_LOGIN', 'PORT', 'HOST', 'APP_URL', 'UPLOAD_DIR', 'APP_NAME'
)
$reviewOriginal = @{}
foreach ($reviewKey in $reviewKeys) {
    $reviewOriginal[$reviewKey] = [Environment]::GetEnvironmentVariable($reviewKey, 'Process')
}
try {
    foreach ($reviewKey in $reviewKeys) {
        [Environment]::SetEnvironmentVariable($reviewKey, $null, 'Process')
    }
    $env:DEV_LOGIN = '1'
    $env:PORT = "$reviewPort"
    $env:HOST = '127.0.0.1'
    $env:APP_URL = $reviewUrl
    $env:UPLOAD_DIR = $reviewData
    $env:APP_NAME = 'Lebo Dads - local review'
    $reviewProcess = Start-Process -FilePath $reviewNode -ArgumentList 'serve.mjs' `
        -WorkingDirectory $reviewRoot -WindowStyle Hidden -PassThru `
        -RedirectStandardOutput (Join-Path $PSScriptRoot 'moderation-local.stdout.log') `
        -RedirectStandardError (Join-Path $PSScriptRoot 'moderation-local.stderr.log')
}
finally {
    foreach ($reviewKey in $reviewKeys) {
        [Environment]::SetEnvironmentVariable($reviewKey, $reviewOriginal[$reviewKey], 'Process')
    }
}
$reviewProcess.Id | Set-Content -LiteralPath (Join-Path $PSScriptRoot 'moderation-local.pid')
$reviewReady = $false
for ($reviewAttempt = 0; $reviewAttempt -lt 40; $reviewAttempt++) {
    $reviewProcess.Refresh()
    if ($reviewProcess.HasExited) { throw 'Review server exited. See tools/moderation-local.stderr.log.' }
    try {
        $reviewConfig = Invoke-RestMethod -Uri "http://127.0.0.1:$reviewPort/api/config" -TimeoutSec 5
        if ($reviewConfig.devLogin -and $reviewConfig.appName -eq 'Lebo Dads - local review') {
            $reviewReady = $true
            break
        }
    } catch { }
    Start-Sleep -Milliseconds 250
}
if (-not $reviewReady) {
    throw "Server started as PID $($reviewProcess.Id), but readiness was not confirmed. Inspect tools/moderation-local*.log."
}
Write-Output "Local review ready: $reviewUrl (PID $($reviewProcess.Id))."
Write-Output 'Database is temporary and resets on restart. No production service credentials were inherited.'
Write-Output 'Optional sample profiles: node tools/seed-ux-review.mjs'
Write-Output "Stop this review server: Stop-Process -Id $($reviewProcess.Id)"



