[CmdletBinding()]
param(
    [string]$CaptureEndpointName = 'CABLE Output (VB-Audio Virtual Cable)',
    [string]$InputMethodTip = '0804:{9D2B2E2B-3C93-4D2F-9D35-6EEB85F0D2B0}{2B4D4B3A-4D4F-4C0A-8E66-7F771A2B9C10}'
)

$ErrorActionPreference = 'Stop'

$routingSource = Join-Path $PSScriptRoot 'audio-routing.cs'
if (-not (Test-Path -LiteralPath $routingSource)) {
    throw "Audio routing source was not found: $routingSource"
}
if (-not ('XiaomiVoiceAudioRouting' -as [type])) {
    Add-Type -Path $routingSource
}

$deadline = (Get-Date).AddSeconds(60)
$target = $null
$activeDefault = $null
$lastCaptureError = $null
do {
    try {
        $target = [XiaomiVoiceAudioRouting]::FindCaptureEndpoint($CaptureEndpointName)
        if (-not $target) {
            throw "Required capture endpoint was not found: $CaptureEndpointName"
        }

        $activeDefault = [XiaomiVoiceAudioRouting]::SetDefaultCaptureEndpoint($target.Id)
        Start-Sleep -Milliseconds 250

        $defaults = @(
            [XiaomiVoiceAudioRouting]::GetDefaultCaptureEndpoint(0),
            [XiaomiVoiceAudioRouting]::GetDefaultCaptureEndpoint(1),
            [XiaomiVoiceAudioRouting]::GetDefaultCaptureEndpoint(2)
        )
        $mismatch = @($defaults | Where-Object { $_.Id -ne $target.Id })
        if ($mismatch.Count -gt 0) {
            throw "Default capture endpoint verification failed: $($mismatch.Name -join '; ')"
        }
        $lastCaptureError = $null
        break
    } catch {
        $lastCaptureError = $_
        Start-Sleep -Seconds 1
    }
} while ((Get-Date) -lt $deadline)

if ($lastCaptureError) {
    throw "Could not prepare the default capture endpoint: $($lastCaptureError.Exception.Message)"
}

$languageList = Get-WinUserLanguageList
$language = $languageList | Where-Object { $_.LanguageTag -eq 'zh-Hans-CN' } | Select-Object -First 1
if (-not $language) {
    throw 'Chinese (Simplified, China) is not installed.'
}
$tips = @($language.InputMethodTips)
if ($tips -notcontains $InputMethodTip) {
    throw "Required input method is not installed: $InputMethodTip"
}

Set-WinDefaultInputMethodOverride -InputTip $InputMethodTip

$inputOverride = Get-WinDefaultInputMethodOverride
if ($inputOverride.InputMethodTip -ne $InputMethodTip) {
    throw "Default input method verification failed: $($inputOverride.InputMethodTip)"
}

[ordered]@{
    ok = $true
    activeCaptureDefault = $activeDefault
    inputMethodDescription = $inputOverride.Description
    inputMethodTip = $inputOverride.InputMethodTip
} | ConvertTo-Json -Compress