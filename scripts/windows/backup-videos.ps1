# 把照片庫影片複製到另一個資料夾（建議另一顆硬碟）。ZIP 備份不含影片。
# 只會新增、更新，不會刪除目的地的檔案，誤刪時才救得回來。
param(
    [Parameter(Mandatory = $true)]
    [string]$Destination
)
$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
. (Join-Path $PSScriptRoot "flowfolio-env.ps1")
$FlowfolioSettings = Get-FlowfolioSettings -Root $Root

# 資料目錄設錯時不能當成「沒有影片」而回報成功。
if (-not (Test-Path -LiteralPath (Join-Path $FlowfolioSettings.DataDir "flowfolio.db") -PathType Leaf)) {
    throw "找不到資料庫，影片沒有備份。請確認 .env 的 FLOWFOLIO_DATA_DIR：$($FlowfolioSettings.DataDir)"
}
$Source = Join-Path $FlowfolioSettings.DataDir "media\gallery"

$Target = [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Destination))
$DataDir = $FlowfolioSettings.DataDir.TrimEnd("\") + "\"
if (($Target.TrimEnd("\") + "\").StartsWith($DataDir, [StringComparison]::OrdinalIgnoreCase)) {
    throw "目的地不能放在資料目錄裡面：$Target"
}
if ([IO.Path]::GetPathRoot($Target) -eq [IO.Path]::GetPathRoot($Source)) {
    Write-Warning "目的地和原檔在同一顆硬碟，硬碟壞掉時兩份會一起遺失。"
}

if (Test-Path -LiteralPath $Source -PathType Container) {
    robocopy $Source $Target *.mp4 *.mov /S /XO /R:2 /W:5 /NP /NDL /NJH
    # robocopy 的結束碼 8 以上才是失敗。
    if ($LASTEXITCODE -ge 8) {
        throw "影片複製失敗（robocopy 結束碼 $LASTEXITCODE）"
    }
}

# 依資料庫核對：原檔遺失、資料庫讀不了都不能當成備份成功。
$Missing = @(Invoke-FlowfolioNative -FilePath "uv" -Arguments @("run", "--no-project", "python", (Join-Path $PSScriptRoot "check-videos.py"), $FlowfolioSettings.DataDir, $Target))
if ($LASTEXITCODE -ne 0) {
    $Missing | ForEach-Object { Write-Host "  $_" }
    throw "影片備份不完整，上面是找不到或大小不符的檔案（或讀取資料庫的錯誤）。"
}
Write-Host "影片備份已核對完成：$Target"
exit 0
