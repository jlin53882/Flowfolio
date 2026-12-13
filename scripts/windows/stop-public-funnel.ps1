[CmdletBinding()]
param(
    # 維護模式（例如還原備份）：健康監控也不會自動啟動本機服務，直到再次執行啟動腳本。
    [switch]$Maintenance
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

# 先留下記號再動手，健康監控就不會重新公開。
$(if ($Maintenance) { "maintenance" } else { "public-off" }) | Set-Content -LiteralPath $StopFile -Encoding ASCII

$TailscalePath = Get-FlowfolioTailscalePath
$state = Get-FlowfolioFunnelState -Path $FunnelStateFile
$status = Get-FlowfolioFunnelStatus -TailscalePath $TailscalePath

# 除了有記錄的入口，也檢查目前設定的 port：狀態檔遺失時仍要能關掉。
$localPorts = @($FlowfolioSettings.Port)
$funnelPorts = @($FlowfolioSettings.FunnelPort)
if ($state) {
    $localPorts += [int]$state.LocalPort
    $funnelPorts += [int]$state.FunnelPort
}
$stopped = 0
foreach ($port in ($funnelPorts | Select-Object -Unique)) {
    $endpoint = Get-FlowfolioFunnelEndpoint -Status $status -Port $port
    if (-not $endpoint) {
        continue
    }
    if (-not ($localPorts | Where-Object { Test-FlowfolioFunnelTarget -Endpoint $endpoint -LocalPort $_ })) {
        if ($state -and $port -eq [int]$state.FunnelPort) {
            throw "Funnel port $port 不是（或不只是）Flowfolio 的服務，為避免影響其他服務，停止操作。請執行 tailscale funnel status 確認。"
        }
        continue
    }
    Stop-FlowfolioFunnelPort -TailscalePath $TailscalePath -Port $port
    $stopped += 1
}
Remove-Item -LiteralPath $FunnelStateFile -Force -ErrorAction SilentlyContinue
if ($stopped) {
    Write-Host "Flowfolio 公開外網已停止；其他 Tailscale Funnel 設定未變更。" -ForegroundColor Green
} else {
    Write-Host "已確認 Flowfolio 沒有公開入口；其他 Tailscale Funnel 設定未變更。" -ForegroundColor Green
}
Write-Host "健康監控不會自動重新公開；要恢復請執行 scripts/windows/start-public-funnel.ps1。" -ForegroundColor Gray
