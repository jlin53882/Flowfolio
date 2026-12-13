function Import-FlowfolioEnv {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)]
        [string]$Root
    )

    # 同一個視窗裡會重複執行腳本：記住哪些值是上次從 .env 讀進來的，改過 .env 後才會更新。
    # 使用者自己設定的變數（值和記錄不同）仍然優先，和 Pydantic Settings 一致。
    $process = [EnvironmentVariableTarget]::Process
    $record = "_FLOWFOLIO_FROM_DOTENV"
    $previous = [Environment]::GetEnvironmentVariable($record, $process)
    if ($previous) {
        foreach ($entry in ($previous | ConvertFrom-Json).PSObject.Properties) {
            if ([Environment]::GetEnvironmentVariable($entry.Name, $process) -ceq $entry.Value) {
                [Environment]::SetEnvironmentVariable($entry.Name, $null, $process)
            }
        }
        [Environment]::SetEnvironmentVariable($record, $null, $process)
    }
    $imported = [ordered]@{}

    $envPath = Join-Path $Root ".env"
    if (-not (Test-Path -LiteralPath $envPath -PathType Leaf)) {
        return
    }

    foreach ($line in Get-Content -LiteralPath $envPath -Encoding UTF8) {
        $trimmed = $line.Trim()
        if ([string]::IsNullOrWhiteSpace($trimmed) -or $trimmed.StartsWith("#")) {
            continue
        }

        if ($trimmed -notmatch '^(?:export\s+)?(?<Name>FLOWFOLIO_[A-Za-z0-9_]*)\s*=\s*(?<Value>.*)$') {
            continue
        }

        $name = $Matches.Name
        $value = $Matches.Value.Trim()
        $isQuoted = $false
        if ($value.Length -ge 2) {
            $first = $value.Substring(0, 1)
            $last = $value.Substring($value.Length - 1, 1)
            if (($first -eq '"' -and $last -eq '"') -or ($first -eq "'" -and $last -eq "'")) {
                $isQuoted = $true
                $value = $value.Substring(1, $value.Length - 2)
            }
        }
        if (-not $isQuoted) {
            $value = [regex]::Replace($value, '\s+#.*$', '').TrimEnd()
        }

        if ($imported.Contains($name) -or $null -eq [Environment]::GetEnvironmentVariable($name, $process)) {
            # 同一個名稱寫兩次時以後面的為準，和 Pydantic Settings 一致。
            [Environment]::SetEnvironmentVariable($name, $value, $process)
            $imported[$name] = $value
        }
    }
    if ($imported.Count) {
        [Environment]::SetEnvironmentVariable($record, ($imported | ConvertTo-Json -Compress), $process)
    }
}

function Get-FlowfolioSettings {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)]
        [string]$Root
    )

    $resolvedRoot = (Resolve-Path -LiteralPath $Root).Path
    Import-FlowfolioEnv -Root $resolvedRoot

    $environment = [Environment]::GetEnvironmentVariable("FLOWFOLIO_ENV", [EnvironmentVariableTarget]::Process)
    if ([string]::IsNullOrWhiteSpace($environment)) {
        $environment = [Environment]::GetEnvironmentVariable("FLOWFOLIO_ENVIRONMENT", [EnvironmentVariableTarget]::Process)
    }
    if ([string]::IsNullOrWhiteSpace($environment)) {
        $environment = "development"
    }

    $dataDirValue = [Environment]::GetEnvironmentVariable("FLOWFOLIO_DATA_DIR", [EnvironmentVariableTarget]::Process)
    if ([string]::IsNullOrWhiteSpace($dataDirValue)) {
        $dataDirValue = "data"
    }
    if ([IO.Path]::IsPathRooted($dataDirValue)) {
        $dataDir = [IO.Path]::GetFullPath($dataDirValue)
    } else {
        $dataDir = [IO.Path]::GetFullPath((Join-Path $resolvedRoot $dataDirValue))
    }

    $hostValue = [Environment]::GetEnvironmentVariable("FLOWFOLIO_HOST", [EnvironmentVariableTarget]::Process)
    if ([string]::IsNullOrWhiteSpace($hostValue)) {
        $hostValue = "127.0.0.1"
    }

    $portValue = [Environment]::GetEnvironmentVariable("FLOWFOLIO_PORT", [EnvironmentVariableTarget]::Process)
    $port = 8000
    if (-not [string]::IsNullOrWhiteSpace($portValue)) {
        try {
            $port = [int]$portValue.Trim()
        } catch {
            throw "FLOWFOLIO_PORT 必須是 1 到 65535 的整數。"
        }
    }
    if ($port -lt 1 -or $port -gt 65535) {
        throw "FLOWFOLIO_PORT 必須是 1 到 65535 的整數。"
    }

    $funnelPortValue = [Environment]::GetEnvironmentVariable("FLOWFOLIO_FUNNEL_PORT", [EnvironmentVariableTarget]::Process)
    $funnelPort = 10000
    if (-not [string]::IsNullOrWhiteSpace($funnelPortValue)) {
        try {
            $funnelPort = [int]$funnelPortValue.Trim()
        } catch {
            throw "FLOWFOLIO_FUNNEL_PORT 必須是 443、8443 或 10000。"
        }
    }
    if (@(443, 8443, 10000) -notcontains $funnelPort) {
        throw "FLOWFOLIO_FUNNEL_PORT 必須是 443、8443 或 10000。"
    }

    $webhookUrl = [Environment]::GetEnvironmentVariable("FLOWFOLIO_WEBHOOK_URL", [EnvironmentVariableTarget]::Process)

    $localHost = $hostValue
    if ($localHost -in @("0.0.0.0", "::", "[::]")) {
        $localHost = "127.0.0.1"
    }
    $urlHost = if ($localHost.Contains(":") -and -not $localHost.StartsWith("[")) {
        "[$localHost]"
    } else {
        $localHost
    }

    [pscustomobject]@{
        Root = $resolvedRoot
        Environment = $environment
        DataDir = $dataDir
        Host = $hostValue
        Port = $port
        FunnelPort = $funnelPort
        WebhookUrl = $webhookUrl
        LocalHost = $localHost
        LocalHealthUrl = "http://{0}:{1}/health" -f $urlHost, $port
    }
}

# 執行外部程式，合併輸出並（選擇性）寫進記錄檔；成敗由呼叫端檢查 $LASTEXITCODE。
# PowerShell 5.1 在 ErrorActionPreference 為 Stop 時，外部程式只要寫 stderr（uvicorn 的一般訊息也是）
# 就會中斷腳本，所以只在這個函式裡改成 Continue。
function Invoke-FlowfolioNative {
    param(
        [Parameter(Mandatory = $true)]
        [string]$FilePath,

        [string[]]$Arguments = @(),

        [string]$LogFile
    )

    $ErrorActionPreference = "Continue"
    $toText = { if ($_ -is [Management.Automation.ErrorRecord]) { $_.Exception.Message } else { [string]$_ } }
    if ($LogFile) {
        & $FilePath @Arguments 2>&1 | ForEach-Object $toText | Tee-Object -FilePath $LogFile -Append
    } else {
        & $FilePath @Arguments 2>&1 | ForEach-Object $toText
    }
}

function Get-FlowfolioTailscalePath {
    $command = Get-Command tailscale -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command) {
        return $command.Source
    }
    $default = "C:\Program Files\Tailscale\tailscale.exe"
    if (Test-Path -LiteralPath $default) {
        return $default
    }
    throw "找不到 Tailscale CLI，請先確認 Tailscale 已安裝並已加入 PATH。"
}

# 回傳目前的設定（沒有任何入口時是空物件）；查不到就丟出錯誤，不可當成「沒有公開」。
function Get-FlowfolioFunnelStatus {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)]
        [string]$TailscalePath
    )

    $ErrorActionPreference = "Continue"
    $jsonLines = & $TailscalePath funnel status --json 2>$null
    $exitCode = $LASTEXITCODE
    $ErrorActionPreference = "Stop"
    if ($exitCode -ne 0 -or -not $jsonLines) {
        throw "無法讀取 Tailscale Funnel 狀態，請確認 Tailscale 正在執行。"
    }
    try {
        return (($jsonLines -join [Environment]::NewLine) | ConvertFrom-Json)
    } catch {
        throw "Tailscale Funnel 狀態無法解析。"
    }
}

# 只核對是不是 Flowfolio 的服務且能讀取資料庫；其他程式的 /health 不算。
function Test-FlowfolioHealth {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Url,

        [int]$TimeoutSec = 5
    )

    try {
        $health = Invoke-RestMethod -Uri $Url -TimeoutSec $TimeoutSec
        return ($health.status -eq "ok" -and $health.service -eq "flowfolio")
    } catch {
        return $false
    }
}

# port 上有程式在回應，但不是 Flowfolio。沒有程式或沒有回應時回傳 $false。
function Test-FlowfolioPortIsForeign {
    param(
        [Parameter(Mandatory = $true)]
        [int]$LocalPort
    )

    try {
        $body = Invoke-RestMethod -Uri "http://127.0.0.1:$LocalPort/health" -TimeoutSec 5
        return ($body.service -ne "flowfolio")
    } catch {
        $response = $_.Exception.Response
        if (-not $response) {
            return $false
        }
        # Flowfolio 讀不到資料庫時回 503，內容仍然有 service。
        $reader = New-Object IO.StreamReader($response.GetResponseStream())
        try {
            return ($reader.ReadToEnd() -notmatch '"service"\s*:\s*"flowfolio"')
        } finally {
            $reader.Dispose()
        }
    }
}

# 入口的根路徑轉送到本機的指定 port。預設還要求沒有其他路徑：共用的入口不能由 Flowfolio 整個關掉。
function Test-FlowfolioFunnelTarget {
    param(
        [Parameter(Mandatory = $true)]
        $Endpoint,

        [Parameter(Mandatory = $true)]
        [int[]]$LocalPort,

        [switch]$AllowOtherPaths
    )

    if (-not $Endpoint.Value.Handlers) {
        return $false
    }
    $handlers = @($Endpoint.Value.Handlers.PSObject.Properties)
    $root = $handlers | Where-Object { $_.Name -eq "/" }
    if (-not $root -or ($handlers.Count -ne 1 -and -not $AllowOtherPaths)) {
        return $false
    }
    $target = $null
    if (-not [Uri]::TryCreate([string]$root.Value.Proxy, [UriKind]::Absolute, [ref]$target)) {
        return $false
    }
    return ($LocalPort -contains $target.Port -and $target.Host -in @("127.0.0.1", "localhost") -and $target.AbsolutePath -eq "/")
}

function Stop-FlowfolioFunnelPort {
    param(
        [Parameter(Mandatory = $true)]
        [string]$TailscalePath,

        [Parameter(Mandatory = $true)]
        [int]$Port
    )

    Invoke-FlowfolioNative -FilePath $TailscalePath -Arguments @("funnel", "--https=$Port", "off") | Out-Host
    # 以實際狀態為準，不只看指令有沒有成功。
    if (Get-FlowfolioFunnelEndpoint -Status (Get-FlowfolioFunnelStatus -TailscalePath $TailscalePath) -Port $Port) {
        throw "停止 Tailscale Funnel 失敗，port $Port 的公開入口仍然存在。"
    }
}

function Get-FlowfolioFunnelState {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path
    )

    if (-not (Test-Path -LiteralPath $Path)) {
        return $null
    }
    try {
        $state = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
        if ([int]$state.FunnelPort -gt 0 -and [int]$state.LocalPort -gt 0) {
            return $state
        }
    } catch { }
    throw "Flowfolio Funnel 狀態檔無法讀取，為避免影響其他服務，停止操作：$Path"
}

# 入口可能轉送到的本機 port：平常只有一個；改 port 途中失敗時，舊的還沒確認換掉，所以都要認得。
function Get-FlowfolioStatePorts {
    param($State)

    return @(@($State.LocalPort) + @($State.LocalPorts) | Where-Object { $_ } | ForEach-Object { [int]$_ } | Select-Object -Unique)
}

# 要求停止後，是否已經向 Tailscale 確認入口真的關掉。
function Test-FlowfolioStopConfirmed {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path
    )

    return (@(Get-Content -LiteralPath $Path) -notcontains "unconfirmed")
}

# 使用者要求停止公開的記號：public-off 只停公開，maintenance 連本機服務也不要自動啟動。
function Get-FlowfolioStopMode {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path
    )

    if (-not (Test-Path -LiteralPath $Path)) {
        return ""
    }
    if (@(Get-Content -LiteralPath $Path)[0] -eq "maintenance") {
        return "maintenance"
    }
    return "public-off"
}

function Get-FlowfolioFunnelEndpoint {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)]
        [psobject]$Status,

        [Parameter(Mandatory = $true)]
        [int]$Port
    )

    if (-not $Status.Web) {
        return $null
    }

    return @($Status.Web.PSObject.Properties | Where-Object { $_.Name -like "*:$Port" } | Select-Object -First 1)
}

function Get-FlowfolioFunnelPublicUrl {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)]
        [psobject]$Status,

        [Parameter(Mandatory = $true)]
        [int]$Port
    )

    $endpoint = Get-FlowfolioFunnelEndpoint -Status $Status -Port $Port
    if (-not $endpoint) {
        return $null
    }

    $funnelSuffix = ":$Port"
    $funnelHost = $endpoint.Name.Substring(0, $endpoint.Name.Length - $funnelSuffix.Length)
    $portSuffix = if ($Port -eq 443) { "" } else { $funnelSuffix }
    return "https://$funnelHost$portSuffix"
}

function Get-FlowfolioLocalHealthUrl {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)]
        [psobject]$Settings,

        [int]$Port = 0
    )

    $effectivePort = if ($Port -gt 0) { $Port } else { $Settings.Port }
    $urlHost = $Settings.LocalHost
    if ($urlHost.Contains(":") -and -not $urlHost.StartsWith("[")) {
        $urlHost = "[$urlHost]"
    }
    return "http://{0}:{1}/health" -f $urlHost, $effectivePort
}
