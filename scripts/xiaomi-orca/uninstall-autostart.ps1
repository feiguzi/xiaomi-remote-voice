[CmdletBinding()]
param(
    [switch]$Elevated,
    [switch]$StopBridge
)

$ErrorActionPreference = 'Stop'
$taskName = 'Xiaomi Remote Voice - Orca'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$bridgeScript = Join-Path $PSScriptRoot 'remote-to-cable.mjs'
$localAppData = [Environment]::GetFolderPath('LocalApplicationData')
$logDir = Join-Path $localAppData 'XiaomiRemoteVoice\logs'
$uninstallLog = Join-Path $logDir 'autostart-uninstall.json'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null

$principalCheck = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
$isAdmin = $principalCheck.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin -and -not $Elevated) {
    Write-Host 'Removing the logon task requires administrator approval...'
    $quotedScript = '"' + ($PSCommandPath -replace '"', '""') + '"'
    $stopArgument = if ($StopBridge) { ' -StopBridge' } else { '' }
    $arguments = "-NoProfile -ExecutionPolicy Bypass -File $quotedScript -Elevated$stopArgument"
    $powershellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $process = Start-Process -FilePath $powershellExe -ArgumentList $arguments -Verb RunAs -WindowStyle Hidden -Wait -PassThru
    exit $process.ExitCode
}

try {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task) {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }

    if ($StopBridge) {
        Start-Sleep -Milliseconds 500
        $matching = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
            Where-Object {
                $_.CommandLine -and (
                    $_.CommandLine.IndexOf($bridgeScript, [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                    $_.CommandLine.IndexOf('xiaomi-orca\cable-stream.py', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -or
                    ($_.CommandLine.IndexOf('xiaomi-orca\focus-orca-composer.ps1', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 -and
                     $_.CommandLine.IndexOf('-Server', [System.StringComparison]::OrdinalIgnoreCase) -ge 0)
                )
            })
        foreach ($process in $matching) {
            Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
        }
    }

    $result = [ordered]@{
        ok = $true
        taskName = $taskName
        removedAt = (Get-Date).ToString('o')
        stoppedBridge = [bool]$StopBridge
    }
    [IO.File]::WriteAllText($uninstallLog, ($result | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))
    Write-Output ($result | ConvertTo-Json -Compress)
    exit 0
} catch {
    Write-Error $_
    exit 1
}