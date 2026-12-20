# Registers a Windows scheduled task that starts Remembers (hidden, via
# run-bot.ps1) whenever you log in, and starts it right now.
# Link WhatsApp first (npm start, scan the QR, Ctrl+C), then run this once.
#
#   powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$runner = Join-Path $PSScriptRoot 'run-bot.ps1'

if (-not (Test-Path (Join-Path $root 'data\baileys_auth\creds.json'))) {
  Write-Host 'WhatsApp is not linked yet. Run "npm start", scan the QR with the bot phone, then Ctrl+C and run this again.' -ForegroundColor Yellow
  exit 1
}

$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runner`"" `
  -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -StartWhenAvailable -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName 'Remembers' -Action $action -Trigger $trigger -Settings $settings `
  -Description 'Keeps the Remembers WhatsApp bot running' -Force | Out-Null
Start-ScheduledTask -TaskName 'Remembers'

Write-Host 'Remembers will now start by itself whenever you log in, and is starting now.' -ForegroundColor Green
Write-Host "Logs: $root\data\logs\bot.log"
