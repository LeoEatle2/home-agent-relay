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
call codex login status
if errorlevel 1 (
 echo Install Codex CLI and run codex login before starting the relay.
 goto done
)
if not exist "%RELAY_DIR%\home.json" (
 powershell.exe -NoProfile -Command "$p=Read-Host 'Pairing code' -AsSecureString; [System.Net.NetworkCredential]::new('', $p).Password | node .\pair.mjs; exit $LASTEXITCODE"
 if errorlevel 1 goto done
)
if not exist "%TASK_DIR%" mkdir "%TASK_DIR%"
echo Mode 1: approve every read-only turn locally.
echo Mode 2: allow unattended read-only turns until you close this window.
echo Read-only access can still reveal files readable by this user.
choice /C 12 /M "Select mode"
if errorlevel 3 goto done
if errorlevel 2 (
 node relay.mjs worker "%TASK_DIR%" --auto-read
) else if errorlevel 1 (
 node relay.mjs worker "%TASK_DIR%"
)
:done
pause
