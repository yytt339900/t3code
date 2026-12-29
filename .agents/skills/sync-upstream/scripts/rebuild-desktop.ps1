$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..\..\..")).Path
Set-Location $repoRoot

$runningElectron = Get-Process -Name "electron" -ErrorAction SilentlyContinue | Where-Object {
  $_.Path -and $_.Path.StartsWith($repoRoot, [System.StringComparison]::OrdinalIgnoreCase)
}
if ($runningElectron) {
  Write-Error "T3 Code (Electron) from $repoRoot is still running (PID: $($runningElectron.Id -join ', ')). Please exit T3 Code completely first."
  exit 1
}

Write-Host "1/3 Ensuring Electron runtime..."
& "$repoRoot\node_modules\.bin\vp.cmd" run --filter "@t3tools/desktop" ensure:electron
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "2/3 Building desktop bundle (web + server + desktop)..."
& "$repoRoot\node_modules\.bin\vp.cmd" run build:desktop
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

Write-Host "3/3 Verifying Desktop shortcut..."
$electronExe = Join-Path $repoRoot "apps\desktop\node_modules\electron\dist\electron.exe"
$mainEntry = Join-Path $repoRoot "apps\desktop\dist-electron\main.cjs"
$iconPath = Join-Path $repoRoot "assets\prod\t3-black-windows.ico,0"

if (-not (Test-Path $electronExe)) {
  Write-Error "Electron binary not found at $electronExe"
  exit 1
}

$desktopDir = [Environment]::GetFolderPath("Desktop")
$lnkPath = Join-Path $desktopDir "T3 Code.lnk"
if (Test-Path $lnkPath) {
  $shell = New-Object -ComObject WScript.Shell
  $shortcut = $shell.CreateShortcut($lnkPath)
  $shortcut.TargetPath = $electronExe
  $shortcut.Arguments = "`"$mainEntry`""
  $shortcut.WorkingDirectory = Join-Path $repoRoot "apps\desktop"
  if (Test-Path (Join-Path $repoRoot "assets\prod\t3-black-windows.ico")) {
    $shortcut.IconLocation = $iconPath
  }
  $shortcut.Save()
  Write-Host "Updated shortcut: $lnkPath -> $electronExe"
} else {
  Write-Host "No shortcut found at $lnkPath (skipped)."
}

Write-Host "Done! You can launch T3 Code from the Desktop shortcut now."
