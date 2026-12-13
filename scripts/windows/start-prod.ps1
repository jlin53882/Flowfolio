$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $Root
. (Join-Path $PSScriptRoot "flowfolio-env.ps1")
$FlowfolioSettings = Get-FlowfolioSettings -Root $Root
$ReportDirectory = Join-Path $Root "reports"
$ServerLog = Join-Path $ReportDirectory "server-prod.log"
New-Item -ItemType Directory -Force -Path $ReportDirectory | Out-Null
if (-not (Test-Path (Join-Path $Root "frontend\dist\index.html"))) {
    throw "找不到前端編譯輸出，請先執行 scripts/windows/build-web.ps1"
}

# 升級 ffmpeg 後資料夾會換名字；還沒重新登入的程式拿到的是舊 PATH，這裡補上目前的設定。
$env:Path = @($env:Path, [Environment]::GetEnvironmentVariable("Path", "Machine"), [Environment]::GetEnvironmentVariable("Path", "User")) -join ";"
uv run alembic upgrade head
Write-Host "Flowfolio $($FlowfolioSettings.Environment) 正式服務將啟動於 http://$($FlowfolioSettings.LocalHost):$($FlowfolioSettings.Port)" -ForegroundColor Green
"===== Flowfolio 正式服務啟動 $(Get-Date -Format o) =====" | Tee-Object -FilePath $ServerLog -Append
# uvicorn 的一般訊息走 stderr；Stop 會把第一行當成錯誤，中斷記錄並結束 uv。
$ErrorActionPreference = "Continue"
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$env:PYTHONUTF8 = "1"
& uv run uvicorn app.main:app --app-dir backend --host $FlowfolioSettings.Host --port $FlowfolioSettings.Port --workers 1 --log-level info --access-log 2>&1 |
    ForEach-Object { if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { $_ } } |
    Tee-Object -FilePath $ServerLog -Append
$ServerExitCode = $LASTEXITCODE
if ($ServerExitCode -ne 0) {
    throw "Flowfolio 正式服務已停止，退出碼：$ServerExitCode。請查看 $ServerLog"
}

