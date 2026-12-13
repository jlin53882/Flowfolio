[CmdletBinding()]
param(
    [Nullable[int]]$Port = $null,

    # 由健康監控呼叫：使用者要求停止公開時不會重新公開，網址沒變也不重複通知。
    [switch]$Recovery,

    # 只啟動本機服務，不公開。
    [switch]$LocalOnly
)

$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $Root
. (Join-Path $PSScriptRoot "flowfolio-env.ps1")
. (Join-Path $PSScriptRoot "flowfolio-webhook.ps1")
$FlowfolioSettings = Get-FlowfolioSettings -Root $Root
$EffectivePort = $FlowfolioSettings.Port
$FunnelPort = $FlowfolioSettings.FunnelPort
if ($PSBoundParameters.ContainsKey("Port")) {
    if ($Port -lt 1 -or $Port -gt 65535) {
        throw "Port 必須是 1 到 65535 的整數。"
    }
    $EffectivePort = [int]$Port
}
$LocalHealthUrl = Get-FlowfolioLocalHealthUrl -Settings $FlowfolioSettings -Port $EffectivePort
$ReportDirectory = Join-Path $Root "reports"
$LogFile = Join-Path $ReportDirectory "public-funnel.log"
$FunnelStateFile = Join-Path $ReportDirectory "flowfolio-funnel-state.json"
$StopFile = Join-Path $ReportDirectory "flowfolio-public-stopped.txt"
New-Item -ItemType Directory -Force -Path $ReportDirectory | Out-Null

function Write-Log {
    param(
        [string]$Message,
        [ConsoleColor]$Color = "Gray"
    )

    $Message | Add-Content -LiteralPath $LogFile -Encoding utf8
    Write-Host $Message -ForegroundColor $Color
}

function Invoke-TailscaleCommand {
    param([string[]]$Arguments)

    $output = @(Invoke-FlowfolioNative -FilePath $TailscalePath -Arguments $Arguments)
    $exitCode = $LASTEXITCODE
    $output | ForEach-Object { Write-Log $_ }
    if ($exitCode -ne 0) {
        throw "Tailscale 指令失敗：tailscale $($Arguments -join ' ')"
    }
    return $output
}

# 換過公開 port 時，先關掉 Flowfolio 之前開的舊入口，舊網址才不會一直有效。
function Close-PreviousFunnel {
    if (-not $previousState -or [int]$previousState.FunnelPort -eq $FunnelPort) {
        return
    }
    $oldPort = [int]$previousState.FunnelPort
    $endpoint = Get-FlowfolioFunnelEndpoint -Status $funnelStatus -Port $oldPort
    if (-not $endpoint) {
        return
    }
    if (-not (Test-FlowfolioFunnelTarget -Endpoint $endpoint -LocalPort $previousPorts)) {
        if (Test-FlowfolioFunnelTarget -Endpoint $endpoint -LocalPort $previousPorts -AllowOtherPaths) {
            throw "先前的公開入口 port $oldPort 還和其他服務共用，無法由 Flowfolio 關閉。請先執行 tailscale funnel status 確認，手動移除它的根路徑後再試。"
        }
        Write-Log "port $oldPort 現在是其他服務使用，不更動。" Yellow
        return
    }
    Write-Log "公開 port 已改為 $FunnelPort，關閉先前的入口 $oldPort。" Yellow
    Stop-FlowfolioFunnelPort -TailscalePath $TailscalePath -Port $oldPort
}

function Assert-FunnelPortAvailable {
    $endpoint = Get-FlowfolioFunnelEndpoint -Status $funnelStatus -Port $FunnelPort
    if ($endpoint) {
        # 入口已經指向這個服務，或是 Flowfolio 自己先前開的（本機 port 改過）。
        $ours = Test-FlowfolioFunnelTarget -Endpoint $endpoint -LocalPort $EffectivePort
        if (-not $ours -and $previousState -and [int]$previousState.FunnelPort -eq $FunnelPort) {
            $ours = Test-FlowfolioFunnelTarget -Endpoint $endpoint -LocalPort $previousPorts
        }
        if (-not $ours) {
            throw "Tailscale Funnel HTTPS port $FunnelPort 已被其他服務使用；Flowfolio 不會覆蓋既有設定。請在 .env 設定未使用的 FLOWFOLIO_FUNNEL_PORT。"
        }
        return
    }

    if ($funnelStatus.TCP -and $funnelStatus.TCP.PSObject.Properties[$FunnelPort.ToString()]) {
        throw "Tailscale Funnel port $FunnelPort 已被其他 TCP 服務使用；Flowfolio 不會覆蓋既有設定。請在 .env 設定未使用的 FLOWFOLIO_FUNNEL_PORT。"
    }
}

# 以 Funnel 實際轉送的位址確認：FLOWFOLIO_HOST 設成別的網卡時，127.0.0.1 上可能是其他程式。
function Assert-FunnelTargetIsFlowfolio {
    if (-not (Test-FlowfolioHealth -Url "http://127.0.0.1:$EffectivePort/health")) {
        throw "Funnel 會轉送到 127.0.0.1:$EffectivePort，但那裡不是 Flowfolio；沒有公開。請把 FLOWFOLIO_HOST 設為 127.0.0.1。"
    }
}

# 自動復原期間使用者要求停止公開時，以使用者的要求為準。
function Assert-StillWanted {
    if ($Recovery -and (Get-FlowfolioStopMode -Path $StopFile)) {
        throw "已要求停止公開，自動復原不會重新公開。"
    }
}

function Start-LocalService {
    if (Test-FlowfolioHealth -Url $LocalHealthUrl) {
        Write-Log "本機服務已在執行（$LocalHealthUrl）。" Green
        return
    }

    # port 有程式在用卻不是正常的 Flowfolio：不可把它公開，再啟動一個也會失敗。
    $client = New-Object Net.Sockets.TcpClient
    try {
        $client.Connect($FlowfolioSettings.LocalHost.Trim("[", "]"), $EffectivePort)
        $occupied = $true
    } catch {
        $occupied = $false
    } finally {
        $client.Dispose()
    }
    if ($occupied) {
        throw "port $EffectivePort 已有程式在使用，但不是正常運作的 Flowfolio；沒有公開。請查看 reports\server-prod.log 或更換 FLOWFOLIO_PORT。"
    }

    if ($Recovery -and (Get-FlowfolioStopMode -Path $StopFile) -eq "maintenance") {
        throw "維護模式中，自動復原不會啟動本機服務。"
    }
    $serverScript = Join-Path $PSScriptRoot "start-prod.ps1"
    if (-not (Test-Path -LiteralPath $serverScript)) {
        throw "找不到正式服務啟動腳本：$serverScript"
    }

    Write-Log "尚未找到本機服務，正在背景啟動 $($FlowfolioSettings.Host):$EffectivePort。" Yellow
    $quotedServerScript = '"{0}"' -f $serverScript
    # 只有這個子程序需要指定的 port，不留在使用者的視窗裡。
    $originalPort = $env:FLOWFOLIO_PORT
    $env:FLOWFOLIO_PORT = [string]$EffectivePort
    $serverProcess = Start-Process -FilePath "powershell.exe" -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $quotedServerScript) -WorkingDirectory $Root -WindowStyle Hidden -PassThru
    $env:FLOWFOLIO_PORT = $originalPort
    Write-Log "正式服務啟動程序已建立（PID：$($serverProcess.Id)），等待健康檢查。" Cyan

    for ($attempt = 1; $attempt -le 30; $attempt++) {
        Start-Sleep -Seconds 1
        if (Test-FlowfolioHealth -Url $LocalHealthUrl) {
            Write-Log "本機服務已就緒（$LocalHealthUrl）。" Green
            return
        }
    }

    throw "本機服務在 30 秒內沒有通過健康檢查，請查看 reports\server-prod.log。"
}

try {
    Write-Log "===== Flowfolio 公開外網啟動 $(Get-Date -Format o) =====" Cyan
    if ($LocalOnly) {
        Start-LocalService
        exit 0
    }
    Assert-StillWanted
    $TailscalePath = Get-FlowfolioTailscalePath
    $previousState = Get-FlowfolioFunnelState -Path $FunnelStateFile
    $previousPorts = Get-FlowfolioStatePorts -State $previousState
    $funnelStatus = Get-FlowfolioFunnelStatus -TailscalePath $TailscalePath
    Assert-FunnelPortAvailable
    Write-Log "確認 Tailscale 連線：" Cyan
    $tailscaleIp = Invoke-TailscaleCommand @("ip", "-4")
    if (-not $tailscaleIp) {
        throw "Tailscale 尚未連線，請先從 Tailscale 圖示登入並確認 Connected。"
    }

    Start-LocalService
    Assert-FunnelTargetIsFlowfolio
    Close-PreviousFunnel
    if (-not $Recovery) {
        Remove-Item -LiteralPath $StopFile -Force -ErrorAction SilentlyContinue
    }
    Assert-StillWanted
    # 先記錄再公開：之後任何一步失敗，停止腳本都還找得到這個入口。
    $state = [ordered]@{
        FunnelPort = $FunnelPort
        LocalPort = $EffectivePort
        LocalPorts = @(@($EffectivePort) + $previousPorts | Select-Object -Unique)
        StartedAt = (Get-Date -Format o)
        PublicUrl = [string]$previousState.PublicUrl
    }
    $state | ConvertTo-Json | Set-Content -LiteralPath $FunnelStateFile -Encoding UTF8
    Write-Log "啟動 Tailscale Funnel；這會讓網址公開到網際網路。" Yellow
    # 使用 --yes 跳過命令列更新提示；首次使用仍可能需要開啟 Tailscale 授權頁一次。
    Invoke-TailscaleCommand @("funnel", "--yes", "--bg", "--https=$FunnelPort", $EffectivePort) | Out-Null
    try {
        Assert-StillWanted
    } catch {
        Stop-FlowfolioFunnelPort -TailscalePath $TailscalePath -Port $FunnelPort
        throw
    }
    $publicUrl = Get-FlowfolioFunnelPublicUrl -Status (Get-FlowfolioFunnelStatus -TailscalePath $TailscalePath) -Port $FunnelPort
    if (-not $publicUrl) {
        throw "Tailscale 沒有建立 port $FunnelPort 的公開入口。"
    }
    $state.PublicUrl = $publicUrl
    $state.LocalPorts = @($EffectivePort)
    $state | ConvertTo-Json | Set-Content -LiteralPath $FunnelStateFile -Encoding UTF8
    Write-Log "Flowfolio 公開網址：$publicUrl" Green
    if ([string]::IsNullOrWhiteSpace($FlowfolioSettings.WebhookUrl)) {
        Write-Log "未設定 FLOWFOLIO_WEBHOOK_URL，略過 webhook 通知。" Gray
    } elseif ($Recovery -and $publicUrl -eq [string]$previousState.PublicUrl) {
        Write-Log "公開網址沒有改變，不重複通知。" Gray
    } elseif (Send-FlowfolioWebhook -WebhookUrl $FlowfolioSettings.WebhookUrl -PublicUrl $publicUrl) {
        Write-Log "Flowfolio webhook 通知已送出。" Green
    } else {
        Write-Log "Flowfolio webhook 通知失敗；公開 Funnel 仍維持啟動。" Yellow
    }
    Write-Log "Flowfolio Funnel 使用 Tailscale HTTPS port $FunnelPort；其他服務的 Funnel 設定不會被重設。" Cyan
    Write-Log "手機不需要安裝 Tailscale，使用瀏覽器開啟上方 https://...ts.net 網址即可。" Cyan
    Write-Log "停止 Flowfolio 公開外網：scripts/windows/stop-public-funnel.ps1" Yellow
    Write-Log "記錄檔：$LogFile" Gray
} catch {
    Write-Log "公開外網啟動失敗：$($_.Exception.Message)" Red
    exit 1
}
