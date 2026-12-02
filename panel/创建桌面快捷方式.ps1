# SPDX-License-Identifier: GPL-3.0-or-later
# 为协作房间托盘面板创建桌面快捷方式（不自动运行，由用户按需执行）
# 使用 Shell.Application 的 GetLink（Unicode 接口），避开非简体系统代码页下 WScript.Shell 把简体中文路径写成问号的问题。
param(
  [string]$OutDir = ""
)
$ErrorActionPreference = "Stop"
$panelDir = $PSScriptRoot
$targetDir = if ($OutDir) { $OutDir } else { [Environment]::GetFolderPath("Desktop") }
$lnkName = "协作房间.lnk"
$lnkPath = Join-Path $targetDir $lnkName

if (-not (Test-Path -LiteralPath $lnkPath)) {
  [System.IO.File]::WriteAllBytes($lnkPath, [byte[]]@())
}
$shell = New-Object -ComObject Shell.Application
$folder = $shell.NameSpace($targetDir)
$item = $folder.ParseName($lnkName)
if (-not $item) { throw "无法获取快捷方式对象：$lnkPath" }
$link = $item.GetLink
$link.Path = "$env:SystemRoot\System32\wscript.exe"
$link.Arguments = '"' + (Join-Path $panelDir "启动面板.vbs") + '"'
$link.WorkingDirectory = $panelDir
$link.SetIconLocation((Join-Path $panelDir "resources\icons\app.ico"), 0)
$link.Description = "协作房间"
$link.Save()
Write-Output "已创建快捷方式：$lnkPath"