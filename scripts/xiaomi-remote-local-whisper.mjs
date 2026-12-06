import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../src/config.mjs";
import { XiaomiRemoteSessionController } from "../src/xiaomi-remote-session.mjs";
import { injectText } from "../src/text-injector.mjs";
import {
  decodeMsbcFrames,
  resolveXiaomiRemoteRuntime,
  startXiaomiRemoteCapture
} from "../src/xiaomi-remote-runtime.mjs";
import { pcm16MonoToWav } from "../src/wav.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workerScriptPath = path.join(projectRoot, "scripts", "xiaomi-whisper-worker.py");
const tempRoot = path.join(os.tmpdir(), "vibecoding-voice-xiaomi");
const saveRoot = path.join(projectRoot, "tmp", "xiaomi-local-whisper");

function log(message, details = undefined) {
  const suffix = details === undefined
    ? ""
    : ` ${typeof details === "string" ? details : JSON.stringify(details)}`;
  process.stdout.write(`[xiaomi-local] ${message}${suffix}\n`);
}

function parseArgs(argv) {
  const options = {
    model: process.env.XIAOMI_WHISPER_MODEL || "small",
    python: process.env.XIAOMI_WHISPER_PYTHON || "python",
    language: process.env.XIAOMI_WHISPER_LANGUAGE || "zh",
    initialPrompt: process.env.XIAOMI_WHISPER_INITIAL_PROMPT ||
      "以下是普通话的句子，请使用简体中文输出。",
    device: process.env.XIAOMI_WHISPER_DEVICE || "cpu",
    computeType: process.env.XIAOMI_WHISPER_COMPUTE_TYPE || "int8",
    beamSize: Number(process.env.XIAOMI_WHISPER_BEAM_SIZE || "5"),
    dryRun: false,
    noInject: false,
    enter: false,
    once: false,
    doctor: false,
    download: process.env.XIAOMI_WHISPER_DOWNLOAD === "1",
    saveWav: process.env.SAVE_DEBUG_WAV === "1",
    debugCapture: false,
    transcribeWav: "",
    help: false
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const equalsAt = argument.indexOf("=");
    const name = equalsAt >= 0 ? argument.slice(0, equalsAt) : argument;
    const inlineValue = equalsAt >= 0 ? argument.slice(equalsAt + 1) : undefined;
    const takeValue = () => {
      if (inlineValue !== undefined) return inlineValue;
      index += 1;
      if (index >= argv.length) throw new Error(`Missing value for ${name}`);
      return argv[index];
    };

    switch (name) {
      case "--model": options.model = takeValue(); break;
      case "--python": options.python = takeValue(); break;
      case "--language": options.language = takeValue(); break;
      case "--initial-prompt": options.initialPrompt = takeValue(); break;
      case "--device": options.device = takeValue(); break;
      case "--compute-type": options.computeType = takeValue(); break;
      case "--beam-size": options.beamSize = Number(takeValue()); break;
      case "--transcribe-wav": options.transcribeWav = path.resolve(takeValue()); break;
      case "--model-download": options.download = true; break;
      case "--save-wav": options.saveWav = true; break;
      case "--debug-capture": options.debugCapture = true; break;
      case "--dry-run": options.dryRun = true; break;
      case "--no-inject": options.noInject = true; break;
      case "--enter": options.enter = true; break;
      case "--once": options.once = true; break;
      case "--doctor": options.doctor = true; break;
      case "--help":
      case "-h": options.help = true; break;
      default: throw new Error(`Unknown argument: ${argument}`);
    }
  }

  if (!Number.isFinite(options.beamSize) || options.beamSize < 1) {
    throw new Error("--beam-size must be a positive number");
  }
  return options;
}

function printHelp() {
  process.stdout.write(`Usage:
  node scripts/xiaomi-remote-local-whisper.mjs [options]

Options:
  --python PATH          Python executable with faster-whisper installed
  --model NAME           faster-whisper model (default: small)
  --device cpu|cuda      Inference device (default: cpu)
  --compute-type TYPE    faster-whisper compute type (default: int8)
  --language CODE        Recognition language (default: zh)
  --initial-prompt TEXT  Prompt used to prefer Simplified Chinese output
  --model-download       Allow downloading the model if it is not cached
  --transcribe-wav PATH  Test transcription of an existing WAV, without capture
  --dry-run              Print the transcript without typing it
  --no-inject            Print the transcript without typing it
  --enter                Press Enter after inserting the transcript
  --save-wav             Save each segment under tmp/xiaomi-local-whisper
  --debug-capture        Log raw ATT notification lines and captured byte counts
  --once                 Stop after the first completed voice session
  --doctor               Load the model and resolve the capture target, then exit
  --help                 Show this help
`);
}

class WhisperWorker {
  constructor(options) {
    this.options = options;
    this.child = null;
    this.nextRequestId = 0;
    this.pending = new Map();
    this.stderr = "";
    this.ready = null;
    this.readyReject = null;
    this.closing = false;
  }

  start() {
    if (!fs.existsSync(workerScriptPath)) {
      throw new Error(`Whisper worker was not found: ${workerScriptPath}`);
    }

    const args = [workerScriptPath];
    if (this.options.model) args.push("--model", this.options.model);
    if (this.options.device) args.push("--device", this.options.device);
    if (this.options.computeType) args.push("--compute-type", this.options.computeType);
    if (this.options.language) args.push("--language", this.options.language);
    if (this.options.initialPrompt) args.push("--initial-prompt", this.options.initialPrompt);
    args.push("--beam-size", String(this.options.beamSize));
    if (this.options.download) args.push("--download");

    this.child = spawn(this.options.python, ["-u", ...args], {
      cwd: projectRoot,
      env: { ...process.env, HF_HUB_DISABLE_TELEMETRY: "1", PYTHONIOENCODING: "utf-8" },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });

    this.ready = new Promise((resolve, reject) => {
      this.readyReject = reject;
      const timeout = setTimeout(() => {
        reject(new Error(
          "Whisper worker did not become ready within 120 seconds. " +
          "Check the Python executable and faster-whisper installation."
        ));
      }, 120_000);

      const finish = (callback, value) => {
        clearTimeout(timeout);
        callback(value);
      };

      const lines = readline.createInterface({ input: this.child.stdout });
      lines.on("line", (line) => {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          log("whisper stdout", line);
          return;
        }
        if (message.type === "ready") {
          finish(resolve, message);
          return;
        }
        if (message.type === "error" && !message.id) {
          finish(reject, new Error(String(message.error || "Whisper worker failed to start")));
          return;
        }
        if (message.type === "result" || message.type === "error") {
          const requestId = String(message.id || "");
          const pending = this.pending.get(requestId);
          if (!pending) return;
          this.pending.delete(requestId);
          clearTimeout(pending.timer);
          if (message.type === "error") {
            pending.reject(new Error(String(message.error || "Transcription failed")));
          } else {
            pending.resolve(message);
          }
        }
      });
    });

    this.child.stderr.on("data", (chunk) => {
      const text = chunk.toString();
      this.stderr = (this.stderr + text).slice(-8_000);
      for (const line of text.split(/\r?\n/)) {
        if (line.trim()) log("whisper", line.trim());
      }
    });
    this.child.on("error", (error) => {
      log("whisper process error", error.message);
      this.readyReject?.(error);
      this.#rejectPending(error);
    });
    this.child.on("exit", (code, signal) => {
      if (!this.closing && code !== 0) {
        log("whisper process exited", { code, signal, detail: this.stderr.trim() });
      }
      const error = new Error(`Whisper worker exited (code=${code}, signal=${signal || "none"})`);
      this.readyReject?.(error);
      this.#rejectPending(error);
    });

    return this.ready;
  }

  async transcribe(wavPath) {
    if (!this.child || this.child.exitCode !== null) throw new Error("Whisper worker is not running");
    await this.ready;
    const requestId = String(++this.nextRequestId);
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error("Timed out waiting for faster-whisper transcription"));
      }, 120_000);
      this.pending.set(requestId, { resolve, reject, timer });
    });
    this.child.stdin.write(`${JSON.stringify({ type: "transcribe", id: requestId, wav: wavPath })}\n`);
    return response;
  }

  async close() {
    if (this.closing || !this.child) return;
    this.closing = true;
    try {
      if (this.child.exitCode === null) {
        this.child.stdin.write(`${JSON.stringify({ type: "shutdown" })}\n`);
      }
    } catch {
      // The worker may already be gone.
    }
    await Promise.race([
      new Promise((resolve) => this.child.once("exit", resolve)),
      new Promise((resolve) => setTimeout(resolve, 2_000))
    ]);
    if (this.child.exitCode === null) this.child.kill();
  }

  #rejectPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

async function writeCaptureWav(pcm, options) {
  await fsPromises.mkdir(tempRoot, { recursive: true });
  const stem = `capture-${new Date().toISOString().replaceAll(/[:.]/g, "-")}`;
  const tempPath = path.join(tempRoot, `${stem}.wav`);
  await fsPromises.writeFile(tempPath, pcm16MonoToWav(pcm, 16_000));
  if (!options.saveWav) return { path: tempPath, savedPath: "" };

  await fsPromises.mkdir(saveRoot, { recursive: true });
  const savedPath = path.join(saveRoot, `${stem}.wav`);
  await fsPromises.copyFile(tempPath, savedPath);
  return { path: tempPath, savedPath };
}

async function transcribeWav(worker, wavPath) {
  const result = await worker.transcribe(wavPath);
  return {
    text: String(result.text || "").trim(),
    language: result.language,
    audioSeconds: result.audioSeconds,
    elapsedSeconds: result.elapsedSeconds
  };
}

async function deliverTranscript(result, options) {
  log("transcript", result.text);
  log("recognition timing", {
    audioSeconds: result.audioSeconds,
    inferenceSeconds: result.elapsedSeconds
  });
  if (!result.text) {
    log("recognition produced no text");
    return false;
  }
  if (options.noInject) return true;

  const mode = options.enter ? "type_and_enter" : "type_only";
  if (options.dryRun) {
    await injectText(result.text, mode, { dryRun: true });
    return true;
  }

  log("inserting transcript into the active window", { mode });
  await injectText(result.text, mode);
  log("transcript inserted");
  return true;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    log("argument error", error.message);
    printHelp();
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    printHelp();
    return;
  }

  const worker = new WhisperWorker(options);
  log("loading faster-whisper once", {
    python: options.python,
    model: options.model,
    device: options.device,
    computeType: options.computeType
  });
  const ready = await worker.start();
  log("whisper ready", ready);

  if (options.transcribeWav) {
    if (!fs.existsSync(options.transcribeWav)) {
      throw new Error(`WAV file not found: ${options.transcribeWav}`);
    }
    try {
      const result = await transcribeWav(worker, options.transcribeWav);
      await deliverTranscript(result, options);
    } finally {
      await worker.close();
    }
    return;
  }

  const config = loadConfig();
  const runtime = await resolveXiaomiRemoteRuntime(config);
  log("capture target", {
    interface: runtime.interfaceName,
    usbDevice: runtime.deviceAddress
  });
  if (options.doctor) {
    log("doctor passed: model loaded and capture target resolved");
    await worker.close();
    return;
  }

  let capture = null;
  let debugTimer = null;
  let shuttingDown = false;
  let transcriptQueue = Promise.resolve();
  let processError = false;

  const controller = new XiaomiRemoteSessionController({
    inactivityMs: config.xiaomiRemoteInactivityMs,
    log,
    sendJson(message) {
      if (message.type === "ptt_stop") log("voice key released");
      if (message.type === "ptt_cancel") log("voice session cancelled");
    },
    decodeFrames: (frames) => decodeMsbcFrames(frames),
    sendAudio(pcm) {
      transcriptQueue = transcriptQueue.then(async () => {
        let tempPath = "";
        try {
          const wav = await writeCaptureWav(pcm, options);
          tempPath = wav.path;
          if (wav.savedPath) log("capture saved", wav.savedPath);
          const result = await transcribeWav(worker, wav.path);
          await deliverTranscript(result, options);
        } catch (error) {
          processError = true;
          log("voice transcription failed", error?.stack || error?.message || String(error));
        } finally {
          if (tempPath) {
            await fsPromises.rm(tempPath, { force: true }).catch(() => {});
          }
          if (options.once) setImmediate(() => void shutdown(processError ? 1 : 0));
        }
      }).catch((error) => {
        processError = true;
        log("voice transcript queue failed", error?.message || String(error));
      });
    }
  });

  async function shutdown(exitCode) {
    if (shuttingDown) return;
    shuttingDown = true;
    log("stopping");
    if (debugTimer) clearInterval(debugTimer);
    capture?.stop();
    await controller.dispose().catch(() => {});
    await transcriptQueue.catch(() => {});
    await worker.close();
    process.exitCode = exitCode;
  }

  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));

  capture = await startXiaomiRemoteCapture(runtime, {
    onLine(line) {
      if (options.debugCapture) log("ATT notification", line);
      controller.pushLine(line);
    },
    onCaptureStart(metadata) {
      log("capture generation started", metadata);
    },
    onCaptureEnd(metadata) {
      controller.reset(metadata?.reason || "capture_restart");
      log("capture generation ended", metadata);
    },
    onLog(source, message) {
      if (message) log(source, message);
    },
    onError(source, error) {
      processError = true;
      log(`${source} error`, error.message);
    },
    onExit(source, code, signal) {
      if (!shuttingDown) {
        log(`${source} exited`, { code, signal });
        void shutdown(1);
      }
    }
  });
  if (options.debugCapture) {
    debugTimer = setInterval(() => {
      log("capture bytes", { bytes: capture.capturedBytes() });
    }, 3000);
    debugTimer.unref?.();
  }
  log("listening; focus the target input box and hold the voice key", {
    capturePid: capture.capturePid,
    transport: capture.transport,
    mode: options.enter ? "type_and_enter" : "type_only",
    injection: options.noInject ? "disabled" : options.dryRun ? "dry-run" : "enabled"
  });
}

main().catch((error) => {
  log("fatal", error?.stack || error?.message || String(error));
  process.exitCode = 1;
});
