# Keeps Remembers running on this machine: starts the bot, and restarts it
# whenever it exits (crash, no internet at startup, etc.).
# Output goes to data\logs\bot.log (rotated at 20 MB).
#
# Normally started by the "Remembers" scheduled task (install-autostart.ps1),
# not by hand.

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# Only one keeper loop per user session.
$mutex = New-Object System.Threading.Mutex($false, 'Local\Remembers-keeper')
if (-not $mutex.WaitOne(0)) { exit 0 }

$logDir = Join-Path $root 'data\logs'
New-Item -ItemType Directory -Force $logDir | Out-Null
$log = Join-Path $logDir 'bot.log'

function Write-Log([string]$line) {
  Add-Content -Path $log -Value "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $line" -Encoding UTF8
}

while ($true) {
  if ((Test-Path $log) -and (Get-Item $log).Length -gt 20MB) {
    Move-Item -Force $log (Join-Path $logDir 'bot.old.log')
  }

  Write-Log 'starting Remembers'
  # cmd keeps node's UTF-8 output as-is (PowerShell 5.1 redirection would re-encode it).
  cmd /c "node src\index.js >> `"$log`" 2>&1"
  $code = $LASTEXITCODE
  if ($code -eq 3) {
    # Another copy of the bot (e.g. a manual "npm start") holds the lock.
    Write-Log 'another copy of the bot is already running, checking again in 60s'
    Start-Sleep -Seconds 60
  } else {
    Write-Log "bot exited (code $code), restarting in 10s"
    Start-Sleep -Seconds 10
  }
}
