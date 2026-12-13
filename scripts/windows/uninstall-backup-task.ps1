$ErrorActionPreference = "Stop"
$TaskName = "Flowfolio-每日備份"
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}
Write-Host "已解除 $TaskName；既有的備份檔不受影響。" -ForegroundColor Green
