$repositoryRoot = Split-Path -Parent $PSScriptRoot
$collectorScript = Join-Path $PSScriptRoot 'router-collector.js'
$logPath = Join-Path $repositoryRoot 'router-collector.log'
$nodeCommand = Get-Command node.exe -ErrorAction Stop

Add-Content -LiteralPath $logPath -Value "`r`n=== Collector started: $(Get-Date -Format o) ===" -Encoding UTF8 -ErrorAction Stop
& $nodeCommand.Source $collectorScript >> $logPath 2>&1
exit $LASTEXITCODE
