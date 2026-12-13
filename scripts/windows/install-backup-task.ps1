[CmdletBinding()]
param(
    # 每天幾點備份（24 小時制）；當時電腦沒開，開機後會補做。
    [ValidatePattern('^([01]\d|2[0-3]):[0-5]\d$')]
    [string]$At = "03:00"
)

$ErrorActionPreference = "Stop"

$TaskName = "Flowfolio-每日備份"
$BackupScript = Join-Path $PSScriptRoot "backup.ps1"
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$BackupScript`""
$trigger = New-ScheduledTaskTrigger -Daily -At $At
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 30)
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Write-Host "已安裝 $TaskName，每天 $At 執行；結果記在 reports\backup.log。" -ForegroundColor Green
