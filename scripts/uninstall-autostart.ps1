# Stops the bot and removes the start-at-login task.
#
#   powershell -ExecutionPolicy Bypass -File scripts\uninstall-autostart.ps1

& (Join-Path $PSScriptRoot 'stop-bot.ps1')
Unregister-ScheduledTask -TaskName 'Remembers' -Confirm:$false -ErrorAction SilentlyContinue
Write-Host 'autostart removed'
