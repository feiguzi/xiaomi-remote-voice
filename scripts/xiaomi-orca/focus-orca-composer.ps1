param(
    [switch]$Activate,
    [switch]$OnlyIfForeground,
    [switch]$Server
)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
$nativeCode = @"
using System;
using System.Runtime.InteropServices;
public static class OrcaFocusNative {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int command);
}
"@
Add-Type -TypeDefinition $nativeCode

function Invoke-OrcaComposerFocus([bool]$activateWindow, [bool]$onlyIfForeground) {
    $orcaProcesses = @(Get-Process -Name orca -ErrorAction SilentlyContinue)
    $orcaPids = @{}
    foreach ($process in $orcaProcesses) {
        $orcaPids[[int]$process.Id] = $true
    }

    $foreground = [OrcaFocusNative]::GetForegroundWindow()
    [uint32]$foregroundPid = 0
    [void][OrcaFocusNative]::GetWindowThreadProcessId($foreground, [ref]$foregroundPid)

    if ($onlyIfForeground -and -not $orcaPids.ContainsKey([int]$foregroundPid)) {
        return [pscustomobject]@{
            ok = $false
            reason = 'not-orca-foreground'
            pid = $null
            hwnd = $null
            title = $null
            composer = $null
            focused = $false
        }
    }

    $windows = @($orcaProcesses | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object {
        [pscustomobject]@{
            ProcessId = [int]$_.Id
            Handle = [long]$_.MainWindowHandle
            Title = [string]$_.MainWindowTitle
        }
    })
    if (-not $windows.Count) {
        return [pscustomobject]@{
            ok = $false
            reason = 'orca-window-not-found'
            pid = $null
            hwnd = $null
            title = $null
            composer = $null
            focused = $false
        }
    }

    $window = $windows | Where-Object { $_.ProcessId -eq [int]$foregroundPid } | Select-Object -First 1
    if (-not $window) {
        $window = $windows | Where-Object { $_.Title -eq 'Orca' } | Select-Object -First 1
    }
    if (-not $window) {
        $window = $windows | Select-Object -First 1
    }

    if ($activateWindow -and $foreground -ne [IntPtr]$window.Handle) {
        [void][OrcaFocusNative]::ShowWindow([IntPtr]$window.Handle, 9)
        [void][OrcaFocusNative]::SetForegroundWindow([IntPtr]$window.Handle)
        Start-Sleep -Milliseconds 180
    }

    $root = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$window.Handle)
    if (-not $root) {
        return [pscustomobject]@{
            ok = $false
            reason = 'orca-uia-root-unavailable'
            pid = $window.ProcessId
            hwnd = $window.Handle
            title = $window.Title
            composer = $null
            focused = $false
        }
    }

    $elements = $root.FindAll(
        [System.Windows.Automation.TreeScope]::Descendants,
        [System.Windows.Automation.Condition]::TrueCondition
    )
    $candidates = @()
    for ($index = 0; $index -lt $elements.Count; $index++) {
        $element = $elements.Item($index)
        $current = $element.Current
        if ($current.ControlType -ne [System.Windows.Automation.ControlType]::Edit) { continue }
        if ($current.ClassName -notlike '*ProseMirror*') { continue }
        if (-not $current.IsEnabled -or $current.IsOffscreen) { continue }
        $rect = $current.BoundingRectangle
        $area = [double]$rect.Width * [double]$rect.Height
        if ([double]::IsInfinity($area) -or [double]::IsNaN($area) -or $area -le 0) { continue }
        $candidates += [pscustomobject]@{ Element = $element; Area = $area }
    }
    if (-not $candidates.Count) {
        return [pscustomobject]@{
            ok = $false
            reason = 'composer-not-found'
            pid = $window.ProcessId
            hwnd = $window.Handle
            title = $window.Title
            composer = $null
            focused = $false
        }
    }

    $editor = ($candidates | Sort-Object Area -Descending | Select-Object -First 1).Element
    if ($editor.Current.HasKeyboardFocus) {
        return [pscustomobject]@{
            ok = $true
            reason = 'already-focused'
            pid = $window.ProcessId
            hwnd = $window.Handle
            title = $window.Title
            composer = [string]$editor.Current.Name
            focused = $true
        }
    }

    $editor.SetFocus()
    Start-Sleep -Milliseconds 120
    if (-not $editor.Current.HasKeyboardFocus) {
        return [pscustomobject]@{
            ok = $false
            reason = 'set-focus-failed'
            pid = $window.ProcessId
            hwnd = $window.Handle
            title = $window.Title
            composer = [string]$editor.Current.Name
            focused = $false
        }
    }

    return [pscustomobject]@{
        ok = $true
        reason = 'focused'
        pid = $window.ProcessId
        hwnd = $window.Handle
        title = $window.Title
        composer = [string]$editor.Current.Name
        focused = $true
    }
}

function Send-JsonLine($payload) {
    [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
}

if ($Server) {
    Send-JsonLine ([ordered]@{ event = 'ready'; server = 'orca-focus' })
    while ($null -ne ($line = [Console]::In.ReadLine())) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        try {
            $request = $line | ConvertFrom-Json
            if ([string]$request.type -eq 'shutdown') {
                Send-JsonLine ([ordered]@{ event = 'response'; id = $request.id; ok = $true; shutdown = $true })
                break
            }
            if ([string]$request.type -ne 'focus') {
                throw "unknown focus request type: $($request.type)"
            }
            $result = Invoke-OrcaComposerFocus ([bool]$request.activate) ([bool]$request.onlyIfForeground)
            $payload = [ordered]@{
                event = 'response'
                id = $request.id
                ok = [bool]$result.ok
                reason = [string]$result.reason
                pid = $result.pid
                hwnd = $result.hwnd
                title = [string]$result.title
                composer = [string]$result.composer
                focused = [bool]$result.focused
            }
            Send-JsonLine $payload
        } catch {
            Send-JsonLine ([ordered]@{
                event = 'error'
                id = if ($request) { $request.id } else { $null }
                message = $_.Exception.Message
            })
        }
    }
    exit 0
}

try {
    $result = Invoke-OrcaComposerFocus ([bool]$Activate) ([bool]$OnlyIfForeground)
    Write-Output ($result | ConvertTo-Json -Compress)
} catch {
    Write-Output ([ordered]@{
        ok = $false
        reason = 'error'
        error = $_.Exception.Message
    } | ConvertTo-Json -Compress)
    exit 1
}
