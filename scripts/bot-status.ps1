# Is the bot running? Shows the task, the bot process and the last log lines.
#
#   powershell -ExecutionPolicy Bypass -File scripts\bot-status.ps1

$root = Split-Path -Parent $PSScriptRoot
$task = Get-ScheduledTask -TaskName 'Remembers' -ErrorAction SilentlyContinue
if ($task) { Write-Host "autostart task: $($task.State)" } else { Write-Host 'autostart task: not installed' }

$lockFile = Join-Path $root 'data\bot.lock'
$running = $false
if (Test-Path $lockFile) {
  $botPid = [int](Get-Content $lockFile -Raw)
  $proc = Get-Process -Id $botPid -ErrorAction SilentlyContinue
  $running = [bool]($proc -and $proc.ProcessName -eq 'node')
}
if ($running) { Write-Host "bot: running (pid $botPid)" } else { Write-Host 'bot: NOT running' }

$log = Join-Path $root 'data\logs\bot.log'
if (Test-Path $log) {
  Write-Host "`nlast log lines:"
  Get-Content $log -Tail 8 -Encoding UTF8
}
