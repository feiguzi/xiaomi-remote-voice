[CmdletBinding()]
param(
    [switch]$Server,
    [ValidateSet('status', 'mute', 'restore', 'test-cycle')]
    [string]$Action = 'status'
)

$ErrorActionPreference = 'Stop'

$routingSource = Join-Path $PSScriptRoot 'audio-routing.cs'
if (-not (Test-Path -LiteralPath $routingSource)) {
    throw "Audio routing source was not found: $routingSource"
}
if (-not ('XiaomiVoiceAudioRouting' -as [type])) {
    Add-Type -Path $routingSource
}

$script:active = $null

function Write-JsonLine([hashtable]$Message) {
    $json = $Message | ConvertTo-Json -Compress -Depth 6
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
}

function Get-PublicPlaybackState($State) {
    if ($null -eq $State) { return $null }
    return [ordered]@{
        endpoint = [string]$State.Name
        muted = [bool]$State.Muted
    }
}

function Invoke-MutePlayback {
    if ($null -ne $script:active) {
        $current = [XiaomiVoiceAudioRouting]::GetRenderState($script:active.DeviceId)
        return [ordered]@{
            ok = $true
            active = $true
            endpoint = [string]$script:active.EndpointName
            wasMuted = [bool]$script:active.OriginallyMuted
            muted = if ($null -eq $current) { $true } else { [bool]$current.Muted }
            changed = [bool]$script:active.MutedByBridge
            alreadyActive = $true
        }
    }

    $state = [XiaomiVoiceAudioRouting]::GetDefaultRenderState()
    if ($null -eq $state) {
        throw 'No default playback endpoint is available.'
    }

    $wasMuted = [bool]$state.Muted
    $changed = $false
    if (-not $wasMuted) {
        $state = [XiaomiVoiceAudioRouting]::SetRenderMute($state.Id, $true)
        $changed = $true
    }

    $script:active = [pscustomobject]@{
        DeviceId = [string]$state.Id
        EndpointName = [string]$state.Name
        OriginallyMuted = $wasMuted
        MutedByBridge = $changed
    }

    return [ordered]@{
        ok = $true
        active = $true
        endpoint = [string]$state.Name
        wasMuted = $wasMuted
        muted = [bool]$state.Muted
        changed = $changed
        alreadyActive = $false
    }
}

function Invoke-RestorePlayback {
    if ($null -eq $script:active) {
        return [ordered]@{
            ok = $true
            active = $false
            endpoint = $null
            muted = $null
            changed = $false
            restored = $false
        }
    }

    $snapshot = $script:active
    try {
        $restored = $false
        $current = [XiaomiVoiceAudioRouting]::GetRenderState($snapshot.DeviceId)
        if ($null -eq $current) {
            throw "The playback endpoint used for this voice session is no longer available: $($snapshot.EndpointName)"
        }

        if ($snapshot.MutedByBridge -and [bool]$current.Muted) {
            $current = [XiaomiVoiceAudioRouting]::SetRenderMute($snapshot.DeviceId, $false)
            $restored = $true
        }

        $script:active = $null
        return [ordered]@{
            ok = $true
            active = $false
            endpoint = [string]$current.Name
            muted = [bool]$current.Muted
            changed = $restored
            restored = $restored
            originallyMuted = [bool]$snapshot.OriginallyMuted
        }
    } catch {
        $script:active = $snapshot
        throw
    }
}

function Invoke-TestCycle {
    $before = [XiaomiVoiceAudioRouting]::GetDefaultRenderState()
    if ($null -eq $before) {
        throw 'No default playback endpoint is available.'
    }

    $during = $null
    $after = $null
    try {
        $muted = Invoke-MutePlayback
        $during = [XiaomiVoiceAudioRouting]::GetDefaultRenderState()
        if ($null -eq $during -or -not [bool]$during.Muted) {
            throw 'Playback mute verification failed.'
        }
    } finally {
        $restored = Invoke-RestorePlayback
        $after = [XiaomiVoiceAudioRouting]::GetDefaultRenderState()
    }

    if ($null -eq $after -or [bool]$after.Muted -ne [bool]$before.Muted) {
        throw 'Playback mute state was not restored after the test.'
    }

    return [ordered]@{
        ok = $true
        endpoint = [string]$before.Name
        beforeMuted = [bool]$before.Muted
        duringMuted = [bool]$during.Muted
        afterMuted = [bool]$after.Muted
        restored = [bool]$restored.restored
    }
}

if (-not $Server) {
    try {
        $result = switch ($Action) {
            'status' { Get-PublicPlaybackState ([XiaomiVoiceAudioRouting]::GetDefaultRenderState()) }
            'mute' { Invoke-MutePlayback }
            'restore' { Invoke-RestorePlayback }
            'test-cycle' { Invoke-TestCycle }
        }
        Write-JsonLine @{ event = 'result'; ok = $true; result = $result }
        exit 0
    } catch {
        Write-JsonLine @{ event = 'error'; ok = $false; message = $_.Exception.Message }
        exit 1
    }
}

Write-JsonLine @{ event = 'ready'; pid = $PID }
try {
    while ($true) {
        $line = [Console]::In.ReadLine()
        if ($null -eq $line) { break }
        if ([string]::IsNullOrWhiteSpace($line)) { continue }

        $requestId = $null
        try {
            $request = $line | ConvertFrom-Json
            $requestId = $request.id
            $type = [string]$request.type
            $reason = [string]$request.reason

            if ($type -eq 'shutdown') {
                $result = Invoke-RestorePlayback
                Write-JsonLine @{ event = 'response'; id = $requestId; ok = $true; result = $result }
                break
            }

            if ($type -eq 'mute') {
                $result = Invoke-MutePlayback
            } elseif ($type -eq 'restore') {
                $result = Invoke-RestorePlayback
            } elseif ($type -eq 'status') {
                $result = Get-PublicPlaybackState ([XiaomiVoiceAudioRouting]::GetDefaultRenderState())
            } else {
                throw "Unknown playback mute request: $type"
            }

            Write-JsonLine @{ event = 'response'; id = $requestId; ok = $true; reason = $reason; result = $result }
        } catch {
            Write-JsonLine @{ event = 'error'; id = $requestId; ok = $false; message = $_.Exception.Message }
        }
    }
} finally {
    if ($null -ne $script:active) {
        try { [void](Invoke-RestorePlayback) } catch {}
    }
}