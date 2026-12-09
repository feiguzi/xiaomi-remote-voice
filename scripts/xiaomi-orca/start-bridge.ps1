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
        # The wrapper can exit independently of Node (for example after an
        # interrupted logon task) and release the mutex while the old bridge
        # keeps its stale USBPcap address. Recover that orphan instead of
        # silently preserving the dead capture for the rest of the session.
        $ids = ($existing | ForEach-Object { $_.ProcessId }) -join ', '
        Write-WrapperLog "Detected stale matching bridge process (PID: $ids); restarting it."
        foreach ($processInfo in $existing) {
            try {
                Stop-Process -Id $processInfo.ProcessId -Force -ErrorAction Stop
            } catch {
                Write-WrapperLog "ERROR could not stop stale bridge PID $($processInfo.ProcessId): $($_.Exception.Message)"
            }
        }

        $deadline = (Get-Date).AddSeconds(20)
        do {
            Start-Sleep -Milliseconds 500
            $remaining = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
                Where-Object {
                    $_.CommandLine -and $_.CommandLine.IndexOf($bridgeScript, [System.StringComparison]::OrdinalIgnoreCase) -ge 0
                })
        } while ($remaining.Count -gt 0 -and (Get-Date) -lt $deadline)

        if ($remaining.Count -gt 0) {
            $remainingIds = ($remaining | ForEach-Object { $_.ProcessId }) -join ', '
            Write-WrapperLog "ERROR stale bridge process did not exit (PID: $remainingIds)."
            exit 1
        }
        Write-WrapperLog 'Stale bridge process stopped; continuing startup.'
    }

    function Invoke-XiaomiHidStartupRefresh {
        # Windows can report the BLE HID child as healthy after reboot while its
        # notification subscription is stale (battery notifications still arrive,
        # but button/voice reports do not). Restart only the HID child before the
        # capture process starts; pairing and the Bluetooth device remain intact.
        try {
            $stampPath = Join-Path $logDir 'ble-hid-refresh.stamp'
            $bootTimeUtc = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime()
            if ((Test-Path -LiteralPath $stampPath) -and
                (Get-Item -LiteralPath $stampPath).LastWriteTimeUtc -ge $bootTimeUtc) {
                Write-WrapperLog 'HID startup refresh skipped: already refreshed this boot.'
                return
            }

            $deadline = (Get-Date).AddSeconds(20)
            do {
                $hidDevice = Get-PnpDevice -PresentOnly -Class HIDClass -ErrorAction SilentlyContinue |
                    Where-Object { $_.InstanceId -like 'BTHLEDEVICE*{00001812-*' } |
                    Select-Object -First 1
                if (-not $hidDevice) {
                    Start-Sleep -Milliseconds 500
                }
            } while (-not $hidDevice -and (Get-Date) -lt $deadline)

            if (-not $hidDevice) {
                Write-WrapperLog 'WARN HID startup refresh skipped: BLE HID child not found.'
                return
            }

            Write-WrapperLog 'Refreshing BLE HID child before capture startup.'
            $refreshOutput = & pnputil.exe /restart-device $hidDevice.InstanceId 2>&1
            $refreshExit = $LASTEXITCODE
            if ($refreshExit -ne 0 -and $refreshExit -ne 3010) {
                throw "pnputil exited with code $refreshExit`: $($refreshOutput -join ' ')"
            }

            $deadline = (Get-Date).AddSeconds(20)
            do {
                Start-Sleep -Milliseconds 500
                $restarted = Get-PnpDevice -PresentOnly -Class HIDClass -ErrorAction SilentlyContinue |
                    Where-Object { $_.InstanceId -eq $hidDevice.InstanceId } |
                    Select-Object -First 1
            } while ((-not $restarted -or $restarted.Status -ne 'OK') -and (Get-Date) -lt $deadline)

            if (-not $restarted -or $restarted.Status -ne 'OK') {
                throw 'BLE HID child did not return to OK after restart.'
            }
            Start-Sleep -Seconds 2
            [IO.File]::WriteAllText($stampPath, (Get-Date).ToString('o'))
            Write-WrapperLog 'BLE HID child refreshed and ready.'
        } catch {
            Write-WrapperLog "WARN could not refresh BLE HID child: $($_.Exception.Message)"
        }
    }
    Invoke-XiaomiHidStartupRefresh

    $voiceIoScript = Join-Path $PSScriptRoot 'ensure-default-voice-io.ps1'
    if (Test-Path -LiteralPath $voiceIoScript) {
        try {
            $voiceIoResult = & $voiceIoScript | ConvertFrom-Json
            Write-WrapperLog ("Default voice I/O ready: capture={0}; inputMethodConfigured={1}" -f $voiceIoResult.activeCaptureDefault, [bool]$voiceIoResult.inputMethodDescription)
        } catch {
            Write-WrapperLog "WARN could not prepare default voice I/O: $($_.Exception.Message)"
        }
    } else {
        Write-WrapperLog "WARN default voice I/O helper not found: $voiceIoScript"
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
