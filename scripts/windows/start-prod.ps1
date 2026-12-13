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
if ($LASTEXITCODE -ne 0) {
    throw "資料庫更新失敗，服務沒有啟動。"
}
Write-Host "Flowfolio $($FlowfolioSettings.Environment) 正式服務將啟動於 http://$($FlowfolioSettings.LocalHost):$($FlowfolioSettings.Port)" -ForegroundColor Green
Write-Host "資料目錄：$($FlowfolioSettings.DataDir)" -ForegroundColor Green
"===== Flowfolio 正式服務啟動 $(Get-Date -Format o) =====" | Tee-Object -FilePath $ServerLog -Append
# 記錄檔裡的中文檔名和錯誤訊息才不會變亂碼。
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$env:PYTHONUTF8 = "1"
$ServerArguments = @("run", "uvicorn", "app.main:app", "--app-dir", "backend", "--host", $FlowfolioSettings.Host, "--port", $FlowfolioSettings.Port, "--workers", "1", "--log-level", "info", "--access-log")
Invoke-FlowfolioNative -FilePath "uv" -Arguments $ServerArguments -LogFile $ServerLog
$ServerExitCode = $LASTEXITCODE
if ($ServerExitCode -ne 0) {
    throw "Flowfolio 正式服務已停止，退出碼：$ServerExitCode。請查看 $ServerLog"
}
