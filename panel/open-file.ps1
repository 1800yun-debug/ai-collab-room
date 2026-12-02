# SPDX-License-Identifier: GPL-3.0-or-later
param(
  [ValidateSet("reveal", "open")][string]$Action = "reveal",
  [Parameter(Mandatory=$true)][string]$PathB64,
  [switch]$DryRun
)
$p = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($PathB64))
if ([string]::IsNullOrWhiteSpace($p) -or $p -match '["''\r\n\0]' -or $p -notmatch '^[A-Za-z]:\\') {
  Write-Error "Invalid path"
  exit 2
}
if (-not (Test-Path -LiteralPath $p)) {
  Write-Error "Path not found: $p"
  exit 3
}
if ($Action -eq "open") {
  $ext = [System.IO.Path]::GetExtension($p).ToLowerInvariant()
  if ($ext -notin @(".md", ".txt", ".log")) {
    Write-Error "Extension not allowed for default open: $ext"
    exit 4
  }
  if ($DryRun) { Write-Output "DRYRUN_OPEN:$p"; exit 0 }
  Start-Process -FilePath "explorer.exe" -ArgumentList "`"$p`""
} else {
  if ($DryRun) { Write-Output "DRYRUN_REVEAL:$p"; exit 0 }
  Start-Process -FilePath "explorer.exe" -ArgumentList "/select,`"$p`""
}
