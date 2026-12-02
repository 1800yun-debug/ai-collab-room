# SPDX-License-Identifier: GPL-3.0-or-later
param([ValidateSet("on", "off", "status")][string]$Action = "status")
$key = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
$val = "CollabRoomPanel"
$vbs = Join-Path $PSScriptRoot "启动面板.vbs"
if ($Action -eq "on") {
  Set-ItemProperty -Path $key -Name $val -Value "wscript.exe `"$vbs`""
  Write-Output "ON"
} elseif ($Action -eq "off") {
  Remove-ItemProperty -Path $key -Name $val -ErrorAction SilentlyContinue
  Write-Output "OFF"
} else {
  $cur = (Get-ItemProperty -Path $key -Name $val -ErrorAction SilentlyContinue).$val
  if ($cur) { Write-Output "ON" } else { Write-Output "OFF" }
}
