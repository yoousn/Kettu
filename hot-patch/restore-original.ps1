param(
  [switch]$Worker,
  [switch]$NoDetach,
  [int]$DelaySeconds = 0
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$scriptPath = $MyInvocation.MyCommand.Path
$patchDir = Split-Path -Parent $scriptPath
$kettuDir = if ($env:KETTU_INSTALL_DIR) { $env:KETTU_INSTALL_DIR } else { "G:\AI\kettu" }
$kettuExe = Join-Path $kettuDir "Kettu.exe"
$liveAsar = Join-Path $kettuDir "resources\app.asar"
$liveUnpackedRoot = Join-Path $kettuDir "resources\app.asar.unpacked"
$liveUnpackedChunks = Join-Path $liveUnpackedRoot "out\main\chunks"
$liveUnpackedNdc = Join-Path $liveUnpackedRoot "node_modules\@node-datachannel"
$liveTrayDir = Join-Path $kettuDir "resources\tray"
$liveAppIconsDir = Join-Path $kettuDir "resources\app-icons"
$origAsar = Join-Path $patchDir "app.asar.orig"
$origUnpacked = Join-Path $patchDir "unpacked-orig"
$origTrayDir = Join-Path $patchDir "tray-orig"
$origAppIconsDir = Join-Path $patchDir "app-icons-orig"
$logFile = Join-Path $patchDir "restore.log"

function Log([string]$msg) {
  $line = "[$(Get-Date -Format 'HH:mm:ss')] $msg"
  Write-Host $line
  Add-Content -Path $logFile -Value $line -Encoding UTF8
}

function Launch-DetachedViaExplorer([string]$exe, [string]$arguments) {
  $shell = New-Object -ComObject Shell.Application
  $hwnd = 0
  $desktop = $shell.Windows().FindWindowSW(0, $null, 8, [ref]$hwnd, 1)
  if (-not $desktop) {
    $desktop = $shell.Windows().Item()
  }
  if ($desktop) {
    $desktop.Document.Application.ShellExecute($exe, $arguments, "", "open", 0)
    return $true
  }
  return $false
}

if (-not $Worker) {
  Set-Content -Path $logFile -Value "" -Encoding UTF8
  if (-not (Test-Path $origAsar)) {
    throw "Original backup not found: $origAsar"
  }
  if (-not $NoDetach) {
    $delay = if ($DelaySeconds -gt 0) { $DelaySeconds } else { 2 }
    $workerArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$scriptPath`" -Worker -DelaySeconds $delay"
    Log "Launching detached restorer via explorer.exe (delay=${delay}s)..."
    $ok = Launch-DetachedViaExplorer "powershell.exe" $workerArgs
    if ($ok) {
      Log "[OK] Detached restorer started. Kettu will restore and relaunch in ${delay}s. Log: $logFile"
      exit 0
    }
    Log "[WARN] Explorer COM unavailable; continuing inline..."
  }
}

try {
  if ($DelaySeconds -gt 0) {
    Log "Waiting ${DelaySeconds}s before stopping Kettu..."
    Start-Sleep -Seconds $DelaySeconds
  }

  Log "[1/3] Stopping Kettu (worker PID=$PID)..."
  $procs = Get-Process -Name "Kettu" -ErrorAction SilentlyContinue
  if ($procs) {
    foreach ($p in $procs) {
      try { $null = $p.CloseMainWindow() } catch {}
    }
    $deadline = (Get-Date).AddSeconds(8)
    while ((Get-Process -Name "Kettu" -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) {
      Start-Sleep -Milliseconds 250
    }
    Get-Process -Name "Kettu" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 1000
  }

  $escapedDir = [regex]::Escape($kettuDir)
  $leftovers = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $_.ProcessId -ne $PID -and (
      ($_.ExecutablePath -and $_.ExecutablePath -match $escapedDir) -or
      ($_.CommandLine -and $_.CommandLine -match $escapedDir)
    )
  }
  foreach ($lp in $leftovers) {
    Stop-Process -Id $lp.ProcessId -Force -ErrorAction SilentlyContinue
  }
  if ($leftovers) { Start-Sleep -Milliseconds 500 }

  Log "[2/3] Restoring original app.asar..."
  $restored = $false
  $lastErr = ""
  for ($i = 1; $i -le 30; $i++) {
    try {
      Copy-Item -Path $origAsar -Destination $liveAsar -Force -ErrorAction Stop
      $restored = $true
      break
    } catch {
      $lastErr = $_.Exception.Message
      Start-Sleep -Milliseconds 500
    }
  }
  if (-not $restored) {
    throw "Failed to restore $liveAsar (last error: $lastErr)"
  }

  $srcHash = (Get-FileHash -Path $origAsar -Algorithm SHA256).Hash
  $dstHash = (Get-FileHash -Path $liveAsar -Algorithm SHA256).Hash
  if ($srcHash -ne $dstHash) {
    throw "SHA-256 mismatch after restore: expected $srcHash, got $dstHash"
  }
  Log "Verified restored app.asar SHA-256: $dstHash"

  if (Test-Path $origUnpacked) {
    Get-ChildItem -Path $liveUnpackedChunks -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -like "router-*.js" -or $_.Name -like "router-*.cjs" } |
      Remove-Item -Force -ErrorAction SilentlyContinue
    Copy-Item -Path (Join-Path $origUnpacked "*") -Destination $liveUnpackedChunks -Force
  }
  if (Test-Path $liveUnpackedNdc) {
    Remove-Item -Path $liveUnpackedNdc -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (Test-Path $origTrayDir) {
    Remove-Item -Path $liveTrayDir -Recurse -Force -ErrorAction SilentlyContinue
    Copy-Item -Path $origTrayDir -Destination $liveTrayDir -Recurse -Force
  }
  if (Test-Path $origAppIconsDir) {
    Remove-Item -Path $liveAppIconsDir -Recurse -Force -ErrorAction SilentlyContinue
    Copy-Item -Path $origAppIconsDir -Destination $liveAppIconsDir -Recurse -Force
  }

  Log "[3/3] Relaunching original Kettu..."
  Start-Process -FilePath $kettuExe
  Log "[OK] Restored original Kettu."
} catch {
  Log "[ERROR] $($_.Exception.Message)"
  throw
}
