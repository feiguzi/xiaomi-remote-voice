# Xiaomi Bluetooth remote -> Orca voice input

This directory contains the persistent runtime for the Xiaomi Bluetooth remote bridge.

## Prerequisites

Windows x64, USBPcap, the Interception driver, VB-CABLE, and Python 3.10+ are required. The bridge uses the runtime packages in `vendor/` plus a local NumPy installation. If you prefer installing dependencies yourself, use:

```powershell
python -m pip install -r .\scripts\xiaomi-orca\requirements.txt
```

Node and Python are detected from `XIAOMI_NODE`, `XIAOMI_PYTHON`, `PATH`, or common install locations.

## Files

- `remote-to-cable.mjs` - captures the Xiaomi remote over USBPcap and maps buttons/voice to Orca and VB-CABLE.
- `cable-stream.py` - sends remote microphone PCM to VB-CABLE and injects physical PTT/keyboard events through Interception.
- `focus-orca-composer.ps1` - UI Automation service that focuses the Orca ProseMirror composer.
- `audio-routing.cs` - Core Audio helpers for endpoint selection and temporary playback mute.
- `playback-mute.ps1` - persistent helper that mutes the default playback endpoint during push-to-talk and restores it afterward.
- `vendor/` - Python packages needed by the audio bridge.
- `start-bridge.ps1` - hidden, single-instance bridge launcher.
- `install-autostart.ps1` - registers the current user's highest-privilege logon task.
- `uninstall-autostart.ps1` - removes the logon task without deleting source or logs.

## Autostart

Run once from any PowerShell window:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\xiaomi-orca\install-autostart.ps1
```

The task is named `Xiaomi Remote Voice - Orca`. It starts 15 seconds after the current user logs on,
with highest privileges so USBPcap does not ask for UAC on every login.

## Playback mute during voice input

While the remote voice key is held, the bridge mutes the current default Windows playback endpoint. On voice-key release, cancellation, capture restart, shutdown, or helper stdin EOF, the helper restores the endpoint only if the bridge changed it. An endpoint that was already muted stays muted. The capture side (`CABLE Output`) is not muted, so the input method continues to receive the remote microphone audio.

If playback muting is unavailable, voice input still starts; the failure is written to the bridge log.

## Logs

```text
%LOCALAPPDATA%\XiaomiRemoteVoice\logs\bridge.stdout.log
%LOCALAPPDATA%\XiaomiRemoteVoice\logs\bridge.stderr.log
%LOCALAPPDATA%\XiaomiRemoteVoice\logs\bridge-wrapper.log
%LOCALAPPDATA%\XiaomiRemoteVoice\logs\autostart-install.json
```

## Manual start / stop

```powershell
Start-ScheduledTask -TaskName "Xiaomi Remote Voice - Orca"
Stop-ScheduledTask -TaskName "Xiaomi Remote Voice - Orca"
```

Remove autostart and stop the bridge:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\xiaomi-orca\uninstall-autostart.ps1 -StopBridge
```