[CmdletBinding()]
param(
    [switch]$Once
)

$ErrorActionPreference = "Continue"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $Root
. (Join-Path $PSScriptRoot "flowfolio-env.ps1")
$FlowfolioSettings = Get-FlowfolioSettings -Root $Root
$ReportDirectory = Join-Path $Root "reports"
$LogFile = Join-Path $ReportDirectory "health-monitor.log"
$FunnelStateFile = Join-Path $ReportDirectory "flowfolio-funnel-state.json"
$StartScript = Join-Path $PSScriptRoot "start-public-funnel.ps1"
$LocalHealthUrl = $FlowfolioSettings.LocalHealthUrl
$StopFile = Join-Path $ReportDirectory "flowfolio-public-stopped.txt"
$MutexName = "Local\Flowfolio-Health-Monitor-$($FlowfolioSettings.Port)"
$ExitCode = 0

New-Item -ItemType Directory -Force -Path $ReportDirectory | Out-Null

function Write-Log {
    param(
        [string]$Message,
        [ConsoleColor]$Color = "Gray"
    )

    $line = "$(Get-Date -Format o) $Message"
    $line | Add-Content -LiteralPath $LogFile -Encoding UTF8
    Write-Host $line -ForegroundColor $Color
}

# 確認入口是 Flowfolio 自己的、已對外公開，而且從公開網址真的讀得到服務。
function Test-PublicHealth {
    try {
        $state = Get-FlowfolioFunnelState -Path $FunnelStateFile
        if (-not $state -or [int]$state.FunnelPort -ne $FlowfolioSettings.FunnelPort -or [int]$state.LocalPort -ne $FlowfolioSettings.Port) {
            return $false
        }
        $status = Get-FlowfolioFunnelStatus -TailscalePath (Get-FlowfolioTailscalePath)
        $endpoint = Get-FlowfolioFunnelEndpoint -Status $status -Port $FlowfolioSettings.FunnelPort
        if (-not $endpoint -or -not (Test-FlowfolioFunnelTarget -Endpoint $endpoint -LocalPort $FlowfolioSettings.Port)) {
            return $false
        }
        if (-not $status.AllowFunnel -or -not $status.AllowFunnel.($endpoint.Name)) {
            return $false
        }
        $publicUrl = Get-FlowfolioFunnelPublicUrl -Status $status -Port $FlowfolioSettings.FunnelPort
        return (Test-FlowfolioHealth -Url "$publicUrl/health" -TimeoutSec 10)
    } catch {
        Write-Log "無法確認公開狀態：$($_.Exception.Message)" Yellow
        return $false
    }
}

function Test-AllHealth {
    $localHealthy = Test-FlowfolioHealth -Url $LocalHealthUrl
    if (Get-FlowfolioStopMode -Path $StopFile) {
        Write-Log "本機健康：$localHealthy；公開 Funnel：依使用者要求停止中。" Gray
        return $localHealthy
    }
    $publicHealthy = Test-PublicHealth
    Write-Log "本機健康：$localHealthy；公開 Funnel：$publicHealthy。" Gray
    return ($localHealthy -and $publicHealthy)
}

function Invoke-Recovery {
    Write-Log "健康檢查失敗，執行啟動腳本進行自動復原。" Yellow
    $arguments = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $StartScript, "-Recovery")
    if (Get-FlowfolioStopMode -Path $StopFile) {
        $arguments += "-LocalOnly"
    }
    Invoke-FlowfolioNative -FilePath "powershell.exe" -Arguments $arguments |
        ForEach-Object { $_ | Add-Content -LiteralPath $LogFile -Encoding UTF8 }

    # 以實際檢查結果為準；公開入口剛設定好時可能要等幾秒。
    foreach ($attempt in 1..3) {
        if (Test-AllHealth) {
            Write-Log "自動復原完成。" Green
            return $true
        }
        Start-Sleep -Seconds 5
    }
    Write-Log "自動復原失敗；請確認 Tailscale 已顯示 Connected，並查看 reports\public-funnel.log。" Red
    return $false
}

$monitorMutex = New-Object System.Threading.Mutex($false, $MutexName)
if (-not $monitorMutex.WaitOne(0)) {
    Write-Log "已有另一個監控程序執行中，本輪略過。" Yellow
    exit 0
}

try {
    Write-Log "===== Flowfolio 健康監控開始 =====" Cyan

    if ((Get-FlowfolioStopMode -Path $StopFile) -eq "maintenance") {
        Write-Log "維護模式中，不檢查也不啟動任何服務。" Yellow
    } elseif (Test-AllHealth) {
        Write-Log "本輪健康檢查通過。" Green
    } elseif (-not (Invoke-Recovery)) {
        $ExitCode = 1
    }
} catch {
    Write-Log "監控執行失敗：$($_.Exception.Message)" Red
    $ExitCode = 1
} finally {
    $monitorMutex.ReleaseMutex()
    $monitorMutex.Dispose()
}
# 讓工作排程器看得出這一輪沒有恢復。
exit $ExitCode
