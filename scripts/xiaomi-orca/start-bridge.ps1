[CmdletBinding()]
param(
    [string]$NodeExe = $env:XIAOMI_NODE,
    [string]$PythonExe = $env:XIAOMI_PYTHON
)

$ErrorActionPreference = 'Stop'

function Resolve-ExecutablePath([string]$ExplicitPath, [string]$CommandName, [string[]]$Fallbacks) {
    if ($ExplicitPath) {
        if (-not (Test-Path -LiteralPath $ExplicitPath)) {
            throw "$CommandName executable not found at $ExplicitPath"
        }
        return (Resolve-Path -LiteralPath $ExplicitPath).Path
    }
    $command = Get-Command $CommandName -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($command) {
        return $command.Source
    }
    foreach ($fallback in $Fallbacks) {
        if ($fallback -and (Test-Path -LiteralPath $fallback)) {
            return (Resolve-Path -LiteralPath $fallback).Path
        }
    }
    throw "$CommandName executable was not found. Set XIAOMI_NODE or XIAOMI_PYTHON, or add it to PATH."
}

$NodeExe = Resolve-ExecutablePath $NodeExe 'node.exe' @(
    (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe')
)
$PythonExe = Resolve-ExecutablePath $PythonExe 'python.exe' @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312\python.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python311\python.exe'),
    (Join-Path $env:ProgramFiles 'Python312\python.exe'),
    (Join-Path $env:ProgramFiles 'Python311\python.exe')
)
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$bridgeScript = Join-Path $PSScriptRoot 'remote-to-cable.mjs'
$localAppData = [Environment]::GetFolderPath('LocalApplicationData')
$logDir = Join-Path $localAppData 'XiaomiRemoteVoice\logs'
$wrapperLog = Join-Path $logDir 'bridge-wrapper.log'
$stdoutLog = Join-Path $logDir 'bridge.stdout.log'
$stderrLog = Join-Path $logDir 'bridge.stderr.log'
$mutexName = 'Local\XiaomiRemoteVoiceOrcaBridge'

New-Item -ItemType Directory -Path $logDir -Force | Out-Null

function Write-WrapperLog([string]$Message) {
    try {
        $line = '{0} {1}' -f (Get-Date).ToString('s'), $Message
        Add-Content -LiteralPath $wrapperLog -Value $line -Encoding UTF8
    } catch {
        # Logging must never prevent the bridge from starting.
    }
}

if (-not (Test-Path -LiteralPath $NodeExe)) {
    Write-WrapperLog "ERROR Node executable not found: $NodeExe"
    exit 2
}
if (-not (Test-Path -LiteralPath $PythonExe)) {
    Write-WrapperLog "ERROR Python executable not found: $PythonExe"
    exit 2
}
if (-not (Test-Path -LiteralPath $bridgeScript)) {
    Write-WrapperLog "ERROR bridge script not found: $bridgeScript"
    exit 2
}

$env:XIAOMI_PYTHON = $PythonExe
$env:PYTHONIOENCODING = 'utf-8'

$mutex = [System.Threading.Mutex]::new($false, $mutexName)
$ownsMutex = $false
try {
    try {
        $ownsMutex = $mutex.WaitOne(0)
    } catch [System.Threading.AbandonedMutexException] {
        $ownsMutex = $true
        Write-WrapperLog 'Previous bridge mutex was abandoned; taking ownership.'
    }

    if (-not $ownsMutex) {
        Write-WrapperLog 'Bridge is already running in this Windows session; startup skipped.'
        exit 0
    }

    $existing = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
        Where-Object {
            $_.CommandLine -and $_.CommandLine.IndexOf($bridgeScript, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
        })
    if ($existing.Count -gt 0) {
        $ids = ($existing | ForEach-Object { $_.ProcessId }) -join ', '
        Write-WrapperLog "A matching bridge process already exists (PID: $ids); startup skipped."
        exit 0
    }

    Write-WrapperLog "Starting bridge: $bridgeScript"
    $process = Start-Process `
        -FilePath $NodeExe `
        -ArgumentList ('"' + $bridgeScript + '"') `
        -WorkingDirectory $repoRoot `
        -WindowStyle Hidden `
        -RedirectStandardOutput $stdoutLog `
        -RedirectStandardError $stderrLog `
        -PassThru
    $process.WaitForExit()
    $exitCode = $process.ExitCode
    Write-WrapperLog "Bridge exited with code $exitCode."
    exit $exitCode
} catch {
    Write-WrapperLog "ERROR $($_.Exception.Message)"
    exit 1
} finally {
    if ($ownsMutex) {
        try { $mutex.ReleaseMutex() } catch {}
    }
    $mutex.Dispose()
}
