$ErrorActionPreference = 'Stop'

$repositoryRoot = Split-Path -Parent $PSScriptRoot
$configPath = Join-Path $repositoryRoot '.env.router-collector'
$launcherScript = Join-Path $PSScriptRoot 'run-router-collector-startup.vbs'
$playwrightPath = Join-Path $repositoryRoot 'node_modules\playwright-core'
$taskName = 'QR Area Tracker Router Collector'

if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
  throw 'Copy .env.router-collector.example to .env.router-collector and configure the app URL and collector secret first.'
}

$nodeCommand = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
  throw 'Node.js is not installed or node.exe is not on PATH.'
}
if (-not (Test-Path -LiteralPath $playwrightPath -PathType Container)) {
  throw 'Project dependencies are missing. Run npm install in the repository first.'
}
if (-not (Test-Path -LiteralPath $launcherScript -PathType Leaf)) {
  throw 'The hidden router collector launcher is missing.'
}

$chromePaths = @(
  (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'),
  (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe'),
  (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
)
if (-not ($chromePaths | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })) {
  throw 'Google Chrome is required by the router collector. Install Chrome, then run this setup again.'
}

$config = Get-Content -LiteralPath $configPath -Raw
$appUrlMatch = [regex]::Match($config, '(?m)^\s*COLLECTOR_APP_URL\s*=\s*(.+?)\s*$')
$secretMatch = [regex]::Match($config, '(?m)^\s*COLLECTOR_SECRET\s*=\s*(.+?)\s*$')
if (-not $appUrlMatch.Success -or $appUrlMatch.Groups[1].Value -match 'your-app\.vercel\.app') {
  throw 'Set COLLECTOR_APP_URL in .env.router-collector to the deployed QR tracker URL.'
}
if (-not $secretMatch.Success -or $secretMatch.Groups[1].Value -match 'replace-with-the-same') {
  throw 'Set COLLECTOR_SECRET in .env.router-collector to the same secret configured on the deployed app.'
}

$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$windowsScriptHost = Join-Path $env:WINDIR 'System32\wscript.exe'
$collectorScript = Join-Path $PSScriptRoot 'router-collector.js'
$action = New-ScheduledTaskAction `
  -Execute $windowsScriptHost `
  -Argument ('//B //NoLogo "{0}" "{1}" "{2}"' -f $launcherScript, $nodeCommand.Source, $collectorScript) `
  -WorkingDirectory $repositoryRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity
$principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -StartWhenAvailable `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 3 `
  -RestartInterval (New-TimeSpan -Minutes 1)

Register-ScheduledTask `
  -TaskName $taskName `
  -Action $action `
  -Trigger $trigger `
  -Principal $principal `
  -Settings $settings `
  -Description 'Starts the QR area tracker router collector when this Windows user signs in.' `
  -Force | Out-Null

Start-ScheduledTask -TaskName $taskName
Write-Output 'Router collector startup is installed and has been started without a PowerShell console.'
Write-Output 'Click each saved router IP in QR Admin to open and sign in to that router in the collector-managed Chrome window.'
Write-Output 'The collector will start automatically at your next Windows sign-in. Keep this laptop connected to the router networks.'
