$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $Root
. (Join-Path $PSScriptRoot "flowfolio-env.ps1")
$FlowfolioSettings = Get-FlowfolioSettings -Root $Root
$ReportDirectory = Join-Path $Root "reports"
$LogFile = Join-Path $ReportDirectory "backup.log"
New-Item -ItemType Directory -Force -Path $ReportDirectory | Out-Null
"===== $(Get-Date -Format o) =====" | Tee-Object -FilePath $LogFile -Append
Invoke-FlowfolioNative -FilePath "uv" -Arguments @("run", "python", "backend/scripts/backup.py") -LogFile $LogFile
# Pass the result on so that Task Scheduler shows a failed backup as failed.
exit $LASTEXITCODE
