#!/usr/bin/env python3
"""Stream 16 kHz mono PCM from stdin into VB-CABLE at 48 kHz stereo.

Line protocol on stdin/stdout (JSON):
  {"type":"start", "id": N}
  {"type":"audio", "pcm": "<base64 PCM16LE 16 kHz mono>"}
  {"type":"stop", "id": N}
  {"type":"cancel", "id": N}
  {"type":"key", "key": "enter|up|down|left|right|escape|home|mute", "id": N}
  {"type":"shutdown", "id": N}

Right Alt is injected through Interception so Doubao treats it as a physical
push-to-talk shortcut rather than a SendInput event.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import signal
import sys
import time
import traceback

import numpy as np
import sounddevice as sd

from interception import ffi, lib


INPUT_RATE = 16_000
OUTPUT_RATE = 48_000
CHANNELS = 2
SCANCODE_RIGHT_ALT = 0x38
KEYBOARD_DEVICE = 1
# name: (HID keyboard scancode, extended-key flag)
KEY_STROKES = {
    "enter": (0x1C, False),
    "escape": (0x01, False),
    "backspace": (0x0E, False),
    "tab": (0x0F, False),
    "alt": (0x38, False),
    "control": (0x1D, False),
    "shift": (0x2A, False),
    "k": (0x25, False),
    "2": (0x03, False),
    "up": (0x48, True),
    "down": (0x50, True),
    "left": (0x4B, True),
    "right": (0x4D, True),
    "home": (0x47, True),
    "mute": (0x20, True),
    "volume_up": (0x30, True),
    "volume_down": (0x2E, True),
}
START_HOLD_SECONDS = 0.45
END_TAIL_SECONDS = 0.30


def emit(event: str, **fields) -> None:
    payload = {"event": event, **fields}
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


class RightAltPtt:
    def __init__(self, device: int = KEYBOARD_DEVICE) -> None:
        self.device = int(device)
        self.context = lib.interception_create_context()
        if self.context == ffi.NULL:
            raise RuntimeError("Interception unavailable; install the driver and reboot")
        if not lib.interception_is_keyboard(self.device):
            raise RuntimeError(f"Interception device {self.device} is not a keyboard")
        self.down = False
        self.alt_tab_active = False

    def key_down(self) -> None:
        if self.down:
            return
        stroke = ffi.new(
            "InterceptionKeyStroke *",
            {
                "code": SCANCODE_RIGHT_ALT,
                "state": lib.INTERCEPTION_KEY_DOWN | lib.INTERCEPTION_KEY_E0,
            },
        )
        if lib.interception_send(self.context, self.device, stroke, 1) != 1:
            raise RuntimeError("Interception Right Alt down failed")
        self.down = True

    def key_up(self) -> None:
        if not self.down:
            return
        stroke = ffi.new(
            "InterceptionKeyStroke *",
            {
                "code": SCANCODE_RIGHT_ALT,
                "state": lib.INTERCEPTION_KEY_UP | lib.INTERCEPTION_KEY_E0,
            },
        )
        self.down = False
        if lib.interception_send(self.context, self.device, stroke, 1) != 1:
            raise RuntimeError("Interception Right Alt up failed")

    def send_key_state(self, name: str, key_down: bool) -> None:
        try:
            code, extended = KEY_STROKES[name]
        except KeyError as error:
            raise ValueError(f"unknown key stroke: {name}") from error
        action = "down" if key_down else "up"
        flag = lib.INTERCEPTION_KEY_DOWN if key_down else lib.INTERCEPTION_KEY_UP
        base_state = lib.INTERCEPTION_KEY_E0 if extended else 0
        stroke = ffi.new(
            "InterceptionKeyStroke *",
            {"code": code, "state": flag | base_state},
        )
        if lib.interception_send(self.context, self.device, stroke, 1) != 1:
            raise RuntimeError(f"Interception {name} {action} failed")

    def tap_key(self, name: str) -> None:
        self.send_key_state(name, True)
        time.sleep(0.025)
        self.send_key_state(name, False)

    def tap_combo(self, names: list[str]) -> None:
        if not names:
            raise ValueError("combo must contain at least one key")
        strokes = []
        for name in names:
            try:
                strokes.append(KEY_STROKES[name])
            except KeyError as error:
                raise ValueError(f"unknown key stroke: {name}") from error

        modifiers = strokes[:-1]
        main_code, main_extended = strokes[-1]
        for code, extended in modifiers:
            state = lib.INTERCEPTION_KEY_DOWN | (lib.INTERCEPTION_KEY_E0 if extended else 0)
            stroke = ffi.new("InterceptionKeyStroke *", {"code": code, "state": state})
            if lib.interception_send(self.context, self.device, stroke, 1) != 1:
                raise RuntimeError(f"Interception {names[0]} combo modifier down failed")
        time.sleep(0.020)

        main_base = lib.INTERCEPTION_KEY_E0 if main_extended else 0
        down = ffi.new(
            "InterceptionKeyStroke *",
            {"code": main_code, "state": lib.INTERCEPTION_KEY_DOWN | main_base},
        )
        up = ffi.new(
            "InterceptionKeyStroke *",
            {"code": main_code, "state": lib.INTERCEPTION_KEY_UP | main_base},
        )
        if lib.interception_send(self.context, self.device, down, 1) != 1:
            raise RuntimeError(f"Interception {names[-1]} combo key down failed")
        time.sleep(0.030)
        if lib.interception_send(self.context, self.device, up, 1) != 1:
            raise RuntimeError(f"Interception {names[-1]} combo key up failed")
        time.sleep(0.020)

        for code, extended in reversed(modifiers):
            state = lib.INTERCEPTION_KEY_UP | (lib.INTERCEPTION_KEY_E0 if extended else 0)
            stroke = ffi.new("InterceptionKeyStroke *", {"code": code, "state": state})
            if lib.interception_send(self.context, self.device, stroke, 1) != 1:
                raise RuntimeError(f"Interception {names[0]} combo modifier up failed")

    def alt_tab_start(self) -> dict:
        cycled = self.alt_tab_active
        if not cycled:
            self.send_key_state("alt", True)
            self.alt_tab_active = True
            time.sleep(0.040)
        self.tap_key("tab")
        return {"active": True, "cycled": cycled}

    def alt_tab_commit(self) -> dict:
        was_active = self.alt_tab_active
        if was_active:
            self.send_key_state("alt", False)
            self.alt_tab_active = False
        return {"active": False, "wasActive": was_active}

    def alt_tab_cancel(self) -> dict:
        was_active = self.alt_tab_active
        if was_active:
            self.tap_key("escape")
            self.send_key_state("alt", False)
            self.alt_tab_active = False
        return {"active": False, "wasActive": was_active}

    def tap_enter(self) -> None:
        self.tap_key("enter")

    def close(self) -> None:
        try:
            self.key_up()
        finally:
            if self.alt_tab_active:
                self.send_key_state("alt", False)
                self.alt_tab_active = False
            if self.context != ffi.NULL:
                lib.interception_destroy_context(self.context)
                self.context = ffi.NULL


def choose_cable_output_device() -> int:
    hostapis = sd.query_hostapis()
    devices = sd.query_devices()
    candidates = []
    for index, device in enumerate(devices):
        name = str(device["name"]).lower()
        if "cable input" not in name or int(device["max_output_channels"]) < CHANNELS:
            continue
        hostapi_name = str(hostapis[int(device["hostapi"])]["name"]).lower()
        candidates.append((0 if "wasapi" in hostapi_name else 1, index, device))
    if not candidates:
        raise RuntimeError("CABLE Input output device was not found")
    candidates.sort(key=lambda item: (item[0], item[1]))
    _, index, device = candidates[0]
    return index


def read_pcm16le_mono(pcm: bytes) -> np.ndarray:
    if len(pcm) % 2:
        raise RuntimeError(f"PCM byte count must be even, got {len(pcm)}")
    return np.frombuffer(pcm, dtype="<i2").copy()


class CableStreamer:
    def __init__(self, device: int, ptt_device: int = KEYBOARD_DEVICE) -> None:
        self.device = int(device)
        self.stream = sd.RawOutputStream(
            samplerate=OUTPUT_RATE,
            channels=CHANNELS,
            dtype="int16",
            device=self.device,
            blocksize=0,
            latency="high",
        )
        self.stream.start()
        self.ptt = RightAltPtt(ptt_device)
        self.active = False
        self.started_at = 0.0
        self.last_sample = 0.0
        self.audio_bytes = 0
        self.audio_packets = 0

    def _write_stereo(self, samples: np.ndarray) -> None:
        if samples.size == 0:
            return
        stereo = np.empty((samples.size, CHANNELS), dtype=np.int16)
        stereo[:, 0] = samples
        stereo[:, 1] = samples
        self.stream.write(np.ascontiguousarray(stereo).tobytes())

    def _write_silence(self, seconds: float) -> None:
        frames = int(OUTPUT_RATE * seconds)
        self.stream.write(b"\x00\x00\x00\x00" * frames)

    def _reset_resampler(self) -> None:
        self.last_sample = 0.0
        self.audio_bytes = 0
        self.audio_packets = 0

    def _resample(self, pcm: bytes) -> None:
        samples = read_pcm16le_mono(pcm)
        if samples.size == 0:
            return

        current = samples.astype(np.float32)
        previous = np.empty_like(current)
        previous[0] = self.last_sample
        previous[1:] = current[:-1]
        delta = current - previous

        output = np.empty((current.size, 3), dtype=np.float32)
        output[:, 0] = previous + delta / 3.0
        output[:, 1] = previous + (2.0 * delta) / 3.0
        output[:, 2] = current
        self.last_sample = float(current[-1])

        pcm48 = np.clip(np.rint(output.reshape(-1)), -32768, 32767).astype(np.int16)
        self._write_stereo(pcm48)
        self.audio_bytes += len(pcm)
        self.audio_packets += 1

    def start(self) -> None:
        self.alt_tab_commit()
        if self.active:
            self.cancel()
        self._reset_resampler()
        self.ptt.key_down()
        self.active = True
        self.started_at = time.monotonic()
        # Give Doubao enough time to recognize the long-press before speech.
        time.sleep(START_HOLD_SECONDS)
        self._write_silence(0.08)

    def audio(self, pcm_b64: str) -> None:
        if not self.active:
            return
        pcm = base64.b64decode(pcm_b64, validate=True)
        self._resample(pcm)

    def stop(self) -> dict:
        if not self.active:
            return {"wasActive": False}
        held_ms = round((time.monotonic() - self.started_at) * 1000)
        self._write_silence(END_TAIL_SECONDS)
        time.sleep(0.12)
        self.ptt.key_up()
        self.active = False
        receipt = {
            "wasActive": True,
            "heldMs": held_ms,
            "audioBytes": self.audio_bytes,
            "audioPackets": self.audio_packets,
            "audioSeconds": round(self.audio_bytes / 2.0 / INPUT_RATE, 3),
        }
        self._reset_resampler()
        return receipt

    def cancel(self) -> dict:
        was_active = self.active
        self.ptt.key_up()
        self.active = False
        self._reset_resampler()
        return {"wasActive": was_active}

    def key(self, name: str) -> None:
        names = [part.strip().lower() for part in name.split("+") if part.strip()]
        if len(names) > 1:
            self.ptt.tap_combo(names)
        elif names:
            self.ptt.tap_key(names[0])
        else:
            raise ValueError("key is required")

    def enter(self) -> None:
        self.ptt.tap_enter()

    def alt_tab_start(self) -> dict:
        return self.ptt.alt_tab_start()

    def alt_tab_commit(self) -> dict:
        return self.ptt.alt_tab_commit()

    def alt_tab_cancel(self) -> dict:
        return self.ptt.alt_tab_cancel()

    def close(self) -> None:
        try:
            self.cancel()
        finally:
            self.ptt.close()
            try:
                self.stream.stop()
            finally:
                self.stream.close()


def handle_message(message: dict, streamer: CableStreamer) -> dict:
    message_type = str(message.get("type") or "")
    if message_type == "start":
        streamer.start()
        return {"ok": True}
    if message_type == "audio":
        streamer.audio(str(message.get("pcm") or ""))
        return {"ok": True}
    if message_type == "stop":
        return {"ok": True, **streamer.stop()}
    if message_type == "cancel":
        return {"ok": True, **streamer.cancel()}
    if message_type == "enter":
        streamer.enter()
        return {"ok": True}
    if message_type == "key":
        key = str(message.get("key") or "").strip().lower()
        if not key:
            raise ValueError("key is required")
        streamer.key(key)
        return {"ok": True, "key": key}
    if message_type == "alt_tab_start":
        return {"ok": True, **streamer.alt_tab_start()}
    if message_type == "alt_tab_commit":
        return {"ok": True, **streamer.alt_tab_commit()}
    if message_type == "alt_tab_cancel":
        return {"ok": True, **streamer.alt_tab_cancel()}
    if message_type == "shutdown":
        return {"ok": True, **streamer.cancel(), "shutdown": True}
    if message_type == "ping":
        return {"ok": True}
    raise ValueError(f"unknown message type: {message_type}")


def run(device: int, ptt_device: int) -> int:
    streamer = CableStreamer(device=device, ptt_device=ptt_device)
    emit("ready", device=device, sampleRate=OUTPUT_RATE, channels=CHANNELS)

    def on_signal(_signum, _frame) -> None:
        streamer.cancel()
        raise SystemExit(0)

    signal.signal(signal.SIGINT, on_signal)
    signal.signal(signal.SIGTERM, on_signal)

    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            request_id = None
            try:
                message = json.loads(line)
                request_id = message.get("id")
                result = handle_message(message, streamer)
                emit("response", id=request_id, **result)
                if result.get("shutdown"):
                    break
            except Exception as error:
                emit(
                    "error",
                    id=request_id,
                    message=str(error),
                    detail=traceback.format_exc(),
                )
    finally:
        streamer.close()
    return 0


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--device", type=int, default=None)
    parser.add_argument("--ptt-device", type=int, default=KEYBOARD_DEVICE)
    parser.add_argument("--probe", action="store_true")
    args = parser.parse_args()

    try:
        device = args.device if args.device is not None else choose_cable_output_device()
        if args.probe:
            info = sd.query_devices(device)
            emit("probe", device=device, name=info["name"], hostapi=info["hostapi"])
            return 0
        return run(device, args.ptt_device)
    except Exception as error:
        emit("fatal", message=str(error), detail=traceback.format_exc())
        return 1


if __name__ == "__main__":
    raise SystemExit(main())