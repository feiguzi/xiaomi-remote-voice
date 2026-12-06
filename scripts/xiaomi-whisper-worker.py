#!/usr/bin/env python3
"""Persistent faster-whisper worker for the Xiaomi remote input bridge."""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from typing import Any


def emit(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", default="small")
    parser.add_argument("--device", default="cpu")
    parser.add_argument("--compute-type", default="int8")
    parser.add_argument("--language", default="zh")
    parser.add_argument("--beam-size", type=int, default=5)
    parser.add_argument(
        "--initial-prompt",
        default="以下是普通话的句子，请使用简体中文输出。",
    )
    parser.add_argument("--download", action="store_true")
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8")
    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")

    try:
        from faster_whisper import WhisperModel
    except Exception as error:
        emit({
            "type": "error",
            "error": "faster-whisper is not installed: " + str(error),
        })
        return 1

    load_started = time.perf_counter()
    try:
        model = WhisperModel(
            args.model,
            device=args.device,
            compute_type=args.compute_type,
            local_files_only=not args.download,
        )
    except Exception as error:
        emit({
            "type": "error",
            "error": (
                f"Could not load faster-whisper model {args.model!r}: {error}. "
                "Run once with --model-download if the model is not cached."
            ),
        })
        return 1

    emit({
        "type": "ready",
        "model": args.model,
        "device": args.device,
        "computeType": args.compute_type,
        "loadSeconds": round(time.perf_counter() - load_started, 3),
    })

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue

        try:
            request = json.loads(line)
        except json.JSONDecodeError as error:
            emit({"type": "error", "error": "invalid worker request: " + str(error)})
            continue

        request_id = str(request.get("id") or "")
        if request.get("type") == "shutdown":
            break
        if request.get("type") != "transcribe":
            emit({
                "type": "error",
                "id": request_id,
                "error": f"unsupported worker request type: {request.get('type')}",
            })
            continue

        wav_path = str(request.get("wav") or "")
        if not wav_path:
            emit({"type": "error", "id": request_id, "error": "missing wav path"})
            continue

        started = time.perf_counter()
        try:
            segments, info = model.transcribe(
                wav_path,
                language=args.language or None,
                beam_size=max(1, args.beam_size),
                initial_prompt=args.initial_prompt or None,
                vad_filter=False,
                condition_on_previous_text=False,
                word_timestamps=False,
            )
            text = "".join(segment.text for segment in segments).strip()
            emit({
                "type": "result",
                "id": request_id,
                "text": text,
                "language": getattr(info, "language", args.language),
                "languageProbability": round(
                    float(getattr(info, "language_probability", 0.0) or 0.0), 6
                ),
                "audioSeconds": round(float(getattr(info, "duration", 0.0) or 0.0), 3),
                "elapsedSeconds": round(time.perf_counter() - started, 3),
            })
        except Exception as error:
            emit({
                "type": "error",
                "id": request_id,
                "error": f"transcription failed: {error}",
            })

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
