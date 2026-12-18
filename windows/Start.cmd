@echo off
setlocal
cd /d "%~dp0"
set "RELAY_DIR=%LOCALAPPDATA%\HomeCodexRelay"
set "TASK_DIR=%USERPROFILE%\HomeCodexTasks"
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)"
if errorlevel 1 (
 echo Please install Node.js 24 or newer.
 goto done
)
if not exist "%RELAY_DIR%\home.json" (
 powershell.exe -NoProfile -Command "$p=Read-Host 'Pairing code' -AsSecureString; [System.Net.NetworkCredential]::new('', $p).Password | node .\pair.mjs; exit $LASTEXITCODE"
 if errorlevel 1 goto done
)
if not exist "%TASK_DIR%" mkdir "%TASK_DIR%"
echo Pairing complete. Use the signed desktop launcher from the trusted Mac.
:done
pause
