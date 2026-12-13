$ErrorActionPreference = "Continue"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $Root
. (Join-Path $PSScriptRoot "flowfolio-env.ps1")
$FlowfolioSettings = Get-FlowfolioSettings -Root $Root
$failures = New-Object System.Collections.Generic.List[string]

if (-not (Test-Path (Join-Path $Root "frontend\dist\index.html"))) { $failures.Add("缺少 frontend/dist/index.html") }
if (-not (Test-Path -LiteralPath $FlowfolioSettings.DataDir)) { New-Item -ItemType Directory -Force -Path $FlowfolioSettings.DataDir | Out-Null }
$backupDirectory = Join-Path $FlowfolioSettings.DataDir "backups"
if (-not (Test-Path -LiteralPath $backupDirectory)) { New-Item -ItemType Directory -Force -Path $backupDirectory | Out-Null }

try {
    # 備份要能寫入、改名和刪除；資料夾存在不代表備份存得下來。
    $probe = Join-Path $backupDirectory ".write-test-$([Guid]::NewGuid().ToString('N'))"
    [IO.File]::WriteAllText($probe, "ok")
    [IO.File]::Move($probe, "$probe.moved")
    [IO.File]::Delete("$probe.moved")
} catch { $failures.Add("備份目錄無法寫入、改名或刪除檔案：$backupDirectory") }

if (Test-FlowfolioHealth -Url $FlowfolioSettings.LocalHealthUrl) { Write-Host "健康端點：正常" -ForegroundColor Green }
else { $failures.Add("$($FlowfolioSettings.LocalHealthUrl) 沒有回應，或不是正常運作的 Flowfolio") }

if (Get-Command uv -ErrorAction SilentlyContinue) {
    uv run alembic current --check-heads
    if ($LASTEXITCODE -ne 0) { $failures.Add("資料庫版本不是最新，或無法讀取") }
} else { $failures.Add("找不到 uv") }

if (Get-Command tailscale -ErrorAction SilentlyContinue) {
    # Tailscale 1.98.x 的 Serve/Funnel 查詢會回傳同一份服務入口設定，避免重複列印。
    Write-Host "Tailscale Serve／Funnel 狀態：以下為本機查詢結果" -ForegroundColor Cyan
    tailscale funnel status
    if ($LASTEXITCODE -ne 0) { $failures.Add("無法讀取 Tailscale 狀態") }
} else { Write-Host "Tailscale：未安裝或不在 PATH，未驗證" -ForegroundColor Yellow }

if ($failures.Count -gt 0) {
    Write-Host "部署驗證失敗：" -ForegroundColor Red
    $failures | ForEach-Object { Write-Host "- $_" -ForegroundColor Red }
    exit 1
}
Write-Host "部署基本驗證完成。" -ForegroundColor Green
