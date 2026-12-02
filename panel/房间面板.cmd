@echo off
rem SPDX-License-Identifier: GPL-3.0-or-later
chcp 65001 >nul
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$d=(Get-Location).Path; $b=Split-Path $d -Parent; $cfg=Get-Content (Join-Path $d 'neutralino.config.json') -Raw -Encoding UTF8 | ConvertFrom-Json; $p=if($cfg.port){[int]$cfg.port}else{47812}; $c=New-Object System.Net.Sockets.TcpClient; try{$c.Connect('127.0.0.1',$p);$c.Close();exit 10}catch{}; $n=$null; $pj=Join-Path $d 'panel.json'; if(Test-Path $pj){try{$o=Get-Content $pj -Raw -Encoding UTF8|ConvertFrom-Json; if($o.nodeExe -and (Test-Path $o.nodeExe)){$n=$o.nodeExe}}catch{}}; if(-not $n){$nj=Join-Path $b 'room\notify.json'; if(Test-Path $nj){try{$o=Get-Content $nj -Raw -Encoding UTF8|ConvertFrom-Json; if($o.nodeExe -and (Test-Path $o.nodeExe)){$n=$o.nodeExe}}catch{}}}; if(-not $n){$g=Get-Command node.exe -ErrorAction SilentlyContinue; if($g){$n=$g.Source}}; if(-not $n){foreach($x in @('C:\Program Files\nodejs\node.exe',(Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),(Join-Path $env:USERPROFILE 'dev-tools\node\node.exe'))){if(Test-Path $x){$n=$x;break}}}; if(-not $n){$n='node'}; $json=[ordered]@{baseDir=$b;panelDir=$d;nodeExe=$n}|ConvertTo-Json; [System.IO.File]::WriteAllText($pj,$json,[System.Text.UTF8Encoding]::new($false)); exit 0"
if %errorlevel%==10 (
  echo 协作房间面板已在运行，请从右下角托盘打开。
  exit /b 0
)
start "" /D "%~dp0" "%~dp0bin\neutralino-win_x64.exe" --path=. --load-dir-res %*
