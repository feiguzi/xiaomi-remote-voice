[CmdletBinding()]
param(
    [switch]$Elevated
)

$ErrorActionPreference = 'Stop'
$taskName = 'Xiaomi Remote Voice - Orca'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$startScript = Join-Path $PSScriptRoot 'start-bridge.ps1'
$bridgeScript = Join-Path $PSScriptRoot 'remote-to-cable.mjs'
$nodeExe = $env:XIAOMI_NODE
$pythonExe = $env:XIAOMI_PYTHON
$localAppData = [Environment]::GetFolderPath('LocalApplicationData')
$logDir = Join-Path $localAppData 'XiaomiRemoteVoice\logs'
$installLog = Join-Path $logDir 'autostart-install.json'
New-Item -ItemType Directory -Path $logDir -Force | Out-Null

function Write-InstallLog([string]$Message) {
    $line = '{0} {1}' -f (Get-Date).ToString('s'), $Message
    Add-Content -LiteralPath (Join-Path $logDir 'autostart-installer.log') -Value $line -Encoding UTF8
}

$principalCheck = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
$isAdmin = $principalCheck.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin -and -not $Elevated) {
    Write-Host 'Registering the logon task requires administrator approval...'
    $quotedScript = '"' + ($PSCommandPath -replace '"', '""') + '"'
    $arguments = "-NoProfile -ExecutionPolicy Bypass -File $quotedScript -Elevated"
    $powershellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $process = Start-Process -FilePath $powershellExe -ArgumentList $arguments -Verb RunAs -WindowStyle Hidden -Wait -PassThru
    exit $process.ExitCode
}

try {
    if (-not $nodeExe) {
        $nodeExe = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    }
    if (-not $pythonExe) {
        $pythonExe = (Get-Command python.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    }
    foreach ($required in @($startScript, $bridgeScript, $nodeExe, $pythonExe)) {
        if (-not (Test-Path -LiteralPath $required)) {
            throw "Required file not found: $required"
        }
    }

    $userId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $powershellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $actionArguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$startScript`""
    $action = New-ScheduledTaskAction -Execute $powershellExe -Argument $actionArguments -WorkingDirectory $repoRoot
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
    $trigger.Delay = 'PT15S'
    $principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -MultipleInstances IgnoreNew `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -RestartCount 3 `
        -RestartInterval (New-TimeSpan -Minutes 1)
    $settings.Hidden = $true

    Register-ScheduledTask `
        -TaskName $taskName `
        -Action $action `
        -Trigger $trigger `
        -Principal $principal `
        -Settings $settings `
        -Description 'Starts the Xiaomi Bluetooth remote to VB-CABLE/Orca bridge at user logon.' `
        -Force | Out-Null

    $registered = Get-ScheduledTask -TaskName $taskName
    $info = Get-ScheduledTaskInfo -TaskName $taskName
    $result = [ordered]@{
        ok = $true
        taskName = $taskName
        state = [string]$registered.State
        userId = $userId
        runLevel = 'Highest'
        startScript = $startScript
        logDirectory = $logDir
        installedAt = (Get-Date).ToString('o')
        lastTaskResult = $info.LastTaskResult
    }
    [IO.File]::WriteAllText($installLog, ($result | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))
    Write-InstallLog "Registered scheduled task '$taskName'."
    Write-Output ($result | ConvertTo-Json -Compress)
    exit 0
} catch {
    Write-InstallLog "ERROR $($_.Exception.Message)"
    Write-Error $_
    exit 1
}
