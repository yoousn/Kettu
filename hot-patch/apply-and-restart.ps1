param(
  [switch]$Build,
  [switch]$SkipPack,
  [switch]$Worker,
  [switch]$NoDetach,
  [int]$DelaySeconds = 0
)

$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$scriptPath = $MyInvocation.MyCommand.Path
$patchDir = Split-Path -Parent $scriptPath
$repoDir = Split-Path -Parent $patchDir
$kettuDir = if ($env:KETTU_INSTALL_DIR) { $env:KETTU_INSTALL_DIR } else { "G:\AI\kettu" }
$kettuExe = Join-Path $kettuDir "Kettu.exe"
$liveAsar = Join-Path $kettuDir "resources\app.asar"
$liveUnpackedRoot = Join-Path $kettuDir "resources\app.asar.unpacked"
$liveUnpackedChunks = Join-Path $liveUnpackedRoot "out\main\chunks"
$liveUnpackedNdc = Join-Path $liveUnpackedRoot "node_modules\@node-datachannel"
$liveTrayDir = Join-Path $kettuDir "resources\tray"
$liveAppIconsDir = Join-Path $kettuDir "resources\app-icons"
$patchedAsar = Join-Path $patchDir "app.asar.patched"
$stagedUnpacked = Join-Path $patchDir "unpacked-patched"
$stagedUnpackedTree = Join-Path $patchDir "unpacked-tree"
$repoTrayDir = Join-Path $repoDir "resources\tray"
$repoAppIconsDir = Join-Path $repoDir "resources\app-icons"
$backupTrayDir = Join-Path $patchDir "tray-orig"
$backupAppIconsDir = Join-Path $patchDir "app-icons-orig"
$logFile = Join-Path $patchDir "apply.log"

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

  if ($Build) {
    Log "[0/4] Running pnpm build in $repoDir..."
    Push-Location $repoDir
    try {
      & pnpm build
      if ($LASTEXITCODE -ne 0) { throw "pnpm build failed ($LASTEXITCODE)" }
    } finally {
      Pop-Location
    }
  }

  if (-not $SkipPack) {
    Log "[1/4] Packing app.asar.patched..."
    & node (Join-Path $patchDir "pack-app-asar.mjs")
    if ($LASTEXITCODE -ne 0) { throw "pack-app-asar.mjs failed ($LASTEXITCODE)" }
  }

  if (-not (Test-Path $patchedAsar)) {
    throw "Patched ASAR not found: $patchedAsar"
  }

  if (-not $NoDetach) {
    $delay = if ($DelaySeconds -gt 0) { $DelaySeconds } else { 2 }
    $workerArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$scriptPath`" -SkipPack -Worker -DelaySeconds $delay"
    Log "[1.5/4] Launching detached updater via explorer.exe (delay=${delay}s)..."
    $ok = Launch-DetachedViaExplorer "powershell.exe" $workerArgs
    if ($ok) {
      Log "[OK] Detached updater started. Kettu will stop, patch, and relaunch in ${delay}s. Log: $logFile"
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

  Log "[2/4] Stopping Kettu (worker PID=$PID)..."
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

  # Also terminate any leftover child node/helper processes pointing into G:\AI\kettu
  $escapedDir = [regex]::Escape($kettuDir)
  $leftovers = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    $_.ProcessId -ne $PID -and (
      ($_.ExecutablePath -and $_.ExecutablePath -match $escapedDir) -or
      ($_.CommandLine -and $_.CommandLine -match $escapedDir)
    )
  }
  foreach ($lp in $leftovers) {
    Log "Stopping leftover process $($lp.Name) (PID=$($lp.ProcessId))..."
    Stop-Process -Id $lp.ProcessId -Force -ErrorAction SilentlyContinue
  }
  if ($leftovers) { Start-Sleep -Milliseconds 500 }

  Log "[3/4] Writing patched app.asar and unpacked chunks..."
  $copied = $false
  $lastErr = ""
  for ($i = 1; $i -le 30; $i++) {
    try {
      Copy-Item -Path $patchedAsar -Destination $liveAsar -Force -ErrorAction Stop
      $copied = $true
      break
    } catch {
      $lastErr = $_.Exception.Message
      Start-Sleep -Milliseconds 500
    }
  }
  if (-not $copied) {
    throw "Failed to overwrite $liveAsar (last error: $lastErr)"
  }

  $srcHash = (Get-FileHash -Path $patchedAsar -Algorithm SHA256).Hash
  $dstHash = (Get-FileHash -Path $liveAsar -Algorithm SHA256).Hash
  if ($srcHash -ne $dstHash) {
    throw "SHA-256 mismatch after copy: expected $srcHash, got $dstHash"
  }
  Log "Verified live app.asar SHA-256: $dstHash"

  if (Test-Path $stagedUnpackedTree) {
    if (-not (Test-Path $liveUnpackedChunks)) {
      New-Item -ItemType Directory -Path $liveUnpackedChunks -Force | Out-Null
    }
    for ($i = 1; $i -le 15; $i++) {
      try {
        Get-ChildItem -Path $liveUnpackedChunks -File -ErrorAction SilentlyContinue |
          Where-Object { $_.Name -like "router-*.js" -or $_.Name -like "router-*.cjs" } |
          Remove-Item -Force -ErrorAction Stop
        if (Test-Path (Join-Path $stagedUnpackedTree "node_modules\@node-datachannel")) {
          if (Test-Path $liveUnpackedNdc) {
            Remove-Item -Path $liveUnpackedNdc -Recurse -Force -ErrorAction Stop
          }
        }
        $stagedFiles = Get-ChildItem -Path $stagedUnpackedTree -Recurse -File
        foreach ($sf in $stagedFiles) {
          $rel = $sf.FullName.Substring($stagedUnpackedTree.Length).TrimStart('\', '/')
          $dst = Join-Path $liveUnpackedRoot $rel
          $dstParent = Split-Path -Parent $dst
          if (-not (Test-Path $dstParent)) {
            New-Item -ItemType Directory -Path $dstParent -Force | Out-Null
          }
          Copy-Item -Path $sf.FullName -Destination $dst -Force -ErrorAction Stop
        }
        Log "Synced $($stagedFiles.Count) unpacked file(s) into $liveUnpackedRoot"
        break
      } catch {
        if ($i -eq 15) { throw }
        Start-Sleep -Milliseconds 400
      }
    }
  } elseif (Test-Path $stagedUnpacked) {
    if (-not (Test-Path $liveUnpackedChunks)) {
      New-Item -ItemType Directory -Path $liveUnpackedChunks -Force | Out-Null
    }
    for ($i = 1; $i -le 15; $i++) {
      try {
        Get-ChildItem -Path $liveUnpackedChunks -File -ErrorAction SilentlyContinue |
          Where-Object { $_.Name -like "router-*.js" -or $_.Name -like "router-*.cjs" } |
          Remove-Item -Force -ErrorAction Stop
        Copy-Item -Path (Join-Path $stagedUnpacked "*") -Destination $liveUnpackedChunks -Force -ErrorAction Stop
        break
      } catch {
        if ($i -eq 15) { throw }
        Start-Sleep -Milliseconds 400
      }
    }
  }

  # Sync updated extraResources (tray icons and selectable app icons) with one-time backup of originals.
  if (Test-Path $repoTrayDir) {
    if ((Test-Path $liveTrayDir) -and -not (Test-Path $backupTrayDir)) {
      Copy-Item -Path $liveTrayDir -Destination $backupTrayDir -Recurse -Force
    }
    if (-not (Test-Path $liveTrayDir)) {
      New-Item -ItemType Directory -Path $liveTrayDir -Force | Out-Null
    }
    Copy-Item -Path (Join-Path $repoTrayDir "*") -Destination $liveTrayDir -Recurse -Force
    Log "Synced tray resources -> $liveTrayDir"
  }
  if (Test-Path $repoAppIconsDir) {
    if ((Test-Path $liveAppIconsDir) -and -not (Test-Path $backupAppIconsDir)) {
      Copy-Item -Path $liveAppIconsDir -Destination $backupAppIconsDir -Recurse -Force
    }
    if (-not (Test-Path $liveAppIconsDir)) {
      New-Item -ItemType Directory -Path $liveAppIconsDir -Force | Out-Null
    }
    Copy-Item -Path (Join-Path $repoAppIconsDir "*") -Destination $liveAppIconsDir -Recurse -Force
    Log "Synced app-icons resources -> $liveAppIconsDir"
  }

  Log "[4/4] Relaunching Kettu..."
  Start-Process -FilePath $kettuExe
  Log "[OK] Patched Kettu launched successfully."
} catch {
  Log "[ERROR] $($_.Exception.Message)"
  throw
}
