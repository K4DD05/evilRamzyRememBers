# Stops the running bot (and its keeper loop). It starts again at your next
# login unless you also run uninstall-autostart.ps1.
#
#   powershell -ExecutionPolicy Bypass -File scripts\stop-bot.ps1

$root = Split-Path -Parent $PSScriptRoot
$runner = Join-Path $PSScriptRoot 'run-bot.ps1'
$lockFile = Join-Path $root 'data\bot.lock'
Stop-ScheduledTask -TaskName 'Remembers' -ErrorAction SilentlyContinue

$stopped = 0
# The keeper loop for THIS folder (its command line contains the full script path).
Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -and $_.CommandLine.Contains($runner) } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $stopped++ }

# The bot itself: the process that holds this folder's lock file.
if (Test-Path $lockFile) {
  $botPid = [int](Get-Content $lockFile -Raw)
  $proc = Get-Process -Id $botPid -ErrorAction SilentlyContinue
  if ($proc -and $proc.ProcessName -eq 'node') {
    Stop-Process -Id $botPid -Force
    $stopped++
  }
  Remove-Item $lockFile -Force -ErrorAction SilentlyContinue
}
Write-Host "stopped $stopped process(es)"
