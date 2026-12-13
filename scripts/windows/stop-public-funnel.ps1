[CmdletBinding()]
param(
    # 維護模式（例如還原備份）：健康監控也不會自動啟動本機服務，直到再次執行啟動腳本。
    [switch]$Maintenance,

    # 由健康監控呼叫：上次要求停止時沒能確認，再試一次。使用者已經重新啟動就不動作。
    [switch]$Retry
)

$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $Root
. (Join-Path $PSScriptRoot "flowfolio-env.ps1")
$FlowfolioSettings = Get-FlowfolioSettings -Root $Root
$ReportDirectory = Join-Path $Root "reports"
$FunnelStateFile = Join-Path $ReportDirectory "flowfolio-funnel-state.json"
$StopFile = Join-Path $ReportDirectory "flowfolio-public-stopped.txt"
New-Item -ItemType Directory -Force -Path $ReportDirectory | Out-Null

# 先留下記號再動手，健康監控就不會重新公開；確認關閉之後才拿掉 unconfirmed。
if ($Retry) {
    $mode = Get-FlowfolioStopMode -Path $StopFile
    if (-not $mode) {
        exit 0
    }
} else {
    $mode = if ($Maintenance) { "maintenance" } else { "public-off" }
    @($mode, "unconfirmed") | Set-Content -LiteralPath $StopFile -Encoding ASCII
}

$TailscalePath = Get-FlowfolioTailscalePath
$state = Get-FlowfolioFunnelState -Path $FunnelStateFile
$status = Get-FlowfolioFunnelStatus -TailscalePath $TailscalePath

# 除了有記錄的入口，也檢查目前設定的 port：狀態檔遺失時仍要能關掉。
$owned = [ordered]@{}
if ($state) {
    $owned[[string]$state.FunnelPort] = @(Get-FlowfolioStatePorts -State $state)
}
$currentPort = [string]$FlowfolioSettings.FunnelPort
$recorded = $owned.Contains($currentPort)
$owned[$currentPort] = @(@($owned[$currentPort]) + $FlowfolioSettings.Port | Where-Object { $_ } | Select-Object -Unique)

$stopped = 0
foreach ($port in $owned.Keys) {
    $endpoint = Get-FlowfolioFunnelEndpoint -Status $status -Port ([int]$port)
    if (-not $endpoint) {
        continue
    }
    $isRecorded = $recorded -or $port -ne $currentPort
    if (-not (Test-FlowfolioFunnelTarget -Endpoint $endpoint -LocalPort $owned[$port])) {
        if ($isRecorded -or (Test-FlowfolioFunnelTarget -Endpoint $endpoint -LocalPort $owned[$port] -AllowOtherPaths)) {
            throw "Funnel port $port 不是（或不只是）Flowfolio 的服務，為避免影響其他服務，停止操作。請執行 tailscale funnel status 確認。"
        }
        continue
    }
    # 沒有紀錄證明是 Flowfolio 開的：本機 port 上若是別的程式在回應，就不能替它關掉。
    if (-not $isRecorded -and (Test-FlowfolioPortIsForeign -LocalPort $FlowfolioSettings.Port)) {
        throw "Funnel port $port 轉送到的程式不是 Flowfolio，沒有關閉。請執行 tailscale funnel status 確認。"
    }
    Stop-FlowfolioFunnelPort -TailscalePath $TailscalePath -Port ([int]$port)
    $stopped += 1
}
Remove-Item -LiteralPath $FunnelStateFile -Force -ErrorAction SilentlyContinue
if (Test-Path -LiteralPath $StopFile) {
    $mode | Set-Content -LiteralPath $StopFile -Encoding ASCII
}
if ($stopped) {
    Write-Host "Flowfolio 公開外網已停止；其他 Tailscale Funnel 設定未變更。" -ForegroundColor Green
} else {
    Write-Host "已確認 Flowfolio 沒有公開入口；其他 Tailscale Funnel 設定未變更。" -ForegroundColor Green
}
Write-Host "健康監控不會自動重新公開；要恢復請執行 scripts/windows/start-public-funnel.ps1。" -ForegroundColor Gray
