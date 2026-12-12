# Creates a "CC Projects" shortcut on the Desktop (ASCII only: Windows PowerShell 5.1 reads BOM-less files as ANSI)
$appDir = $PSScriptRoot
$exe = Join-Path $appDir 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $exe)) { Write-Error 'electron not found. Run "npm install" first.'; exit 1 }
$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'CC Projects.lnk'
$ws = New-Object -ComObject WScript.Shell
$s = $ws.CreateShortcut($lnk)
$s.TargetPath = $exe
$s.Arguments = "`"$appDir`""
$s.WorkingDirectory = $appDir
$s.Description = 'Claude Code project launcher'
$s.Save()
"created: $lnk"
