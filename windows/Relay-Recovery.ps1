# Run only from a paired Windows v5 full-access upgrade directory.

$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1"
Import-Module "$PSHOME\Modules\CimCmdlets\CimCmdlets.psd1"
$env:RELAY_DIR = (Split-Path -LiteralPath $PSScriptRoot)
$node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
foreach ($file in @($node, "$env:RELAY_DIR\home.json", 'check.mjs', 'relay.mjs', 'Start-Full.cmd')) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing $file" }
}
# Keep the existing trusted Mac. Never execute the batch file or its pause.
$line = @(Get-Content -LiteralPath 'Start-Full.cmd' | Where-Object { $_ -match '^set "SENDER=' })
if ($line.Count -ne 1 -or $line[0] -cnotmatch '^set "SENDER=([A-Za-z0-9_-]{43})"$') {
    throw 'Expected a provisioned Start-Full.cmd'
}
$senderKey = $Matches[1]

function Write-RelayEvent([string]$Event) {
    $log = Join-Path $env:RELAY_DIR 'recovery.log'
    if ((Test-Path $log) -and (Get-Item $log).Length -gt 1MB) {
        Move-Item -LiteralPath $log -Destination "$log.1" -Force
    }
    Add-Content -LiteralPath $log -Value "$(Get-Date -Format o) $Event" -Encoding UTF8
}
function Test-ExistingRelay {
    $session = [Diagnostics.Process]::GetCurrentProcess().SessionId
    return [bool](Get-CimInstance Win32_Process -Filter "Name='node.exe' AND SessionId=$session" |
        Where-Object { $_.CommandLine -match 'relay\.mjs"?\s+worker\b' })
}
function Start-RelayDisplay([int]$SupervisorId) {
    if ($env:HOME_AGENT_SHOW -eq 'off') { return }
    try {
        if (!(Test-Path -LiteralPath "$PSScriptRoot\relay-display.mjs")) { return }
        $display = Start-Process -FilePath $node -WorkingDirectory $PSScriptRoot -ArgumentList "relay-display.mjs $SupervisorId" -WindowStyle Hidden -PassThru
        Write-RelayEvent "display started pid=$($display.Id) supervisor=$SupervisorId"
        return $display
    } catch {
        Write-RelayEvent "display start failed: $($_.Exception.GetType().Name)"
        return $null
    }
}
function Start-RelayAttempt {
    if (Test-ExistingRelay) { return }
    $binRoot = Join-Path $env:LOCALAPPDATA 'OpenAI\Codex\bin'
    $codex = Get-ChildItem -Path "$binRoot\*\codex.exe" -File -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTimeUtc -Descending | Where-Object {
            $sig = Get-AuthenticodeSignature -LiteralPath $_.FullName
            $sig.Status -eq 'Valid' -and $sig.SignerCertificate.GetNameInfo('SimpleName',$false) -like 'OpenAI*'
        } | Select-Object -First 1
    if ($codex) { $env:CODEX_BIN = $codex.FullName }
    Write-RelayEvent 'checking'
    $check = Start-Process -FilePath $node -ArgumentList 'check.mjs' -WindowStyle Hidden -PassThru
    if (!$check.WaitForExit(45000)) {
        $check.Kill()
        Write-RelayEvent 'check timeout'
        return
    }
    if ($check.ExitCode -ne 0) { Write-RelayEvent 'check failed'; return }
    if (Test-ExistingRelay) { return }
    $argsLine = 'relay.mjs worker "' + $env:USERPROFILE + '\HomeCodexTasks" --trust-full ' + $senderKey
    $child = Start-Process -FilePath $node -ArgumentList $argsLine -WindowStyle Hidden -PassThru
    Write-RelayEvent "supervisor started pid=$($child.Id)"
    $display = Start-RelayDisplay $child.Id
    while (!$child.WaitForExit(60000)) {
        if (Test-Path -LiteralPath $pauseFile) { return }
        if ($display -and $display.HasExited) {
            $display = Start-RelayDisplay $child.Id
        }
        Write-RelayEvent "supervisor running pid=$($child.Id)"
    }
    Write-RelayEvent "supervisor exited code=$($child.ExitCode)"
}

$env:Path = (Split-Path $node) + ';' + $env:Path
$env:HOME_AGENT_UPDATES = '1'
$pauseFile = Join-Path $env:RELAY_DIR 'recovery.pause'
$mutex = New-Object System.Threading.Mutex($false, 'Local\HomeAgentRelayRecoveryV5')
try {
    try { $owned = $mutex.WaitOne(0) }
    catch [System.Threading.AbandonedMutexException] { $owned = $true }
    if (!$owned) { return }
    Write-RelayEvent "monitor started pid=$PID"
    while (!(Test-Path -LiteralPath $pauseFile)) {
        try { Start-RelayAttempt }
        catch { Write-RelayEvent "attempt failed at line $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.GetType().Name)" }
        Start-Sleep -Seconds 15
    }
    Write-RelayEvent 'monitor paused'
} finally {
    if ($owned) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
