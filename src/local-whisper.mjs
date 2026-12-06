import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

import { projectRoot } from "./paths.mjs";
import { pcm16MonoToWav } from "./wav.mjs";

const DEFAULT_INITIAL_PROMPT =
  "\u4ee5\u4e0b\u662f\u666e\u901a\u8bdd\u7684\u53e5\u5b50\uff0c\u8bf7\u4f7f\u7528\u7b80\u4f53\u4e2d\u6587\u8f93\u51fa\u3002";

function resolveWorkerScriptPath() {
  const scriptPath = path.join(projectRoot, "scripts", "xiaomi-whisper-worker.py");
  return scriptPath.replace(
    /([\\/])app\.asar\1/,
    (_match, separator) => `${separator}app.asar.unpacked${separator}`
  );
}

export function localWhisperOptionsFromConfig(config = {}) {
  return {
    python: String(config.xiaomiWhisperPython || "python").trim() || "python",
    model: String(config.xiaomiWhisperModel || "small").trim() || "small",
    device: String(config.xiaomiWhisperDevice || "cpu").trim() || "cpu",
    computeType:
      String(config.xiaomiWhisperComputeType || "int8").trim() || "int8",
    language: String(config.xiaomiWhisperLanguage || "zh").trim(),
    initialPrompt: String(config.xiaomiWhisperInitialPrompt ?? DEFAULT_INITIAL_PROMPT),
    beamSize: Math.max(1, Number(config.xiaomiWhisperBeamSize) || 5),
    download: config.xiaomiWhisperDownload === true
  };
}

export class LocalWhisperWorker {
  constructor(options = {}) {
    this.options = options;
    this.child = null;
    this.nextRequestId = 0;
    this.pending = new Map();
    this.stderr = "";
    this.ready = null;
    this.readyReject = null;
    this.closing = false;
    this.lastReady = null;
  }

  start() {
    if (this.closing) {
      return Promise.reject(new Error("Whisper worker is closing"));
    }
    if (this.ready && this.child?.exitCode === null) {
      return this.ready;
    }

    const workerScriptPath = resolveWorkerScriptPath();
    if (!fs.existsSync(workerScriptPath)) {
      return Promise.reject(new Error(`Whisper worker was not found: ${workerScriptPath}`));
    }

    const args = [workerScriptPath];
    if (this.options.model) args.push("--model", this.options.model);
    if (this.options.device) args.push("--device", this.options.device);
    if (this.options.computeType) args.push("--compute-type", this.options.computeType);
    if (this.options.language) args.push("--language", this.options.language);
    if (this.options.initialPrompt) args.push("--initial-prompt", this.options.initialPrompt);
    args.push("--beam-size", String(this.options.beamSize || 5));
    if (this.options.download) args.push("--download");

    this.child = spawn(this.options.python || "python", ["-u", ...args], {
      cwd: projectRoot,
      env: {
        ...process.env,
        HF_HUB_DISABLE_TELEMETRY: "1",
        PYTHONIOENCODING: "utf-8"
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });

    this.ready = new Promise((resolve, reject) => {
      this.readyReject = reject;
      const timeout = setTimeout(() => {
        const error = new Error(
          "Whisper worker did not become ready within 120 seconds. " +
            "Check XIAOMI_WHISPER_PYTHON and the faster-whisper installation."
        );
        this.readyReject?.(error);
        reject(error);
      }, 120_000);
      timeout.unref?.();

      const finishReady = (callback, value) => {
        clearTimeout(timeout);
        this.readyReject = null;
        callback(value);
      };

      const lines = readline.createInterface({ input: this.child.stdout });
      lines.on("line", (line) => {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          process.stderr.write(`[local-whisper] ${line}\n`);
          return;
        }

        if (message.type === "ready") {
          this.lastReady = message;
          finishReady(resolve, message);
          return;
        }
        if (message.type === "error" && !message.id) {
          finishReady(reject, new Error(String(message.error || "Whisper worker failed to start")));
          return;
        }
        if (message.type === "result" || message.type === "error") {
          const requestId = String(message.id || "");
          const pending = this.pending.get(requestId);
          if (!pending) return;
          this.pending.delete(requestId);
          clearTimeout(pending.timer);
          pending.cleanup?.();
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
        if (line.trim()) process.stderr.write(`[local-whisper] ${line.trim()}\n`);
      }
    });
    this.child.on("error", (error) => {
      this.readyReject?.(error);
      this.#rejectPending(error);
    });
    this.child.on("exit", (code, signal) => {
      const error = new Error(
        `Whisper worker exited (code=${code}, signal=${signal || "none"})` +
          (this.stderr.trim() ? `: ${this.stderr.trim()}` : "")
      );
      this.readyReject?.(error);
      this.#rejectPending(error);
    });

    return this.ready;
  }

  async transcribe(wavPath, { signal } = {}) {
    if (!this.child || this.child.exitCode !== null) {
      throw new Error("Whisper worker is not running");
    }
    await this.start();
    if (signal?.aborted) {
      throw signal.reason || new Error("Transcription was cancelled");
    }

    const requestId = String(++this.nextRequestId);
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        cleanup();
        reject(new Error("Timed out waiting for faster-whisper transcription"));
      }, 120_000);
      const onAbort = () => {
        this.pending.delete(requestId);
        clearTimeout(timer);
        cleanup();
        reject(signal?.reason || new Error("Transcription was cancelled"));
      };
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(requestId, { resolve, reject, timer, cleanup });
    });

    try {
      this.child.stdin.write(
        `${JSON.stringify({ type: "transcribe", id: requestId, wav: wavPath })}\n`
      );
    } catch (error) {
      const pending = this.pending.get(requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pending.cleanup?.();
        this.pending.delete(requestId);
      }
      throw error;
    }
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
      new Promise((resolve) => {
        const timer = setTimeout(resolve, 2_000);
        timer.unref?.();
      })
    ]);
    if (this.child.exitCode === null) this.child.kill();
    this.#rejectPending(new Error("Whisper worker was closed"));
  }

  #rejectPending(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.cleanup?.();
      pending.reject(error);
    }
    this.pending.clear();
  }
}

let sharedWorker = null;

function getSharedWorker(config) {
  if (!sharedWorker) {
    sharedWorker = new LocalWhisperWorker(localWhisperOptionsFromConfig(config));
  }
  return sharedWorker;
}

export async function warmLocalWhisper(config) {
  const worker = getSharedWorker(config);
  try {
    return await worker.start();
  } catch (error) {
    if (sharedWorker === worker) sharedWorker = null;
    await worker.close().catch(() => {});
    throw error;
  }
}

export async function transcribeLocalWhisperPcm(pcmBuffer, config, { signal } = {}) {
  if (!pcmBuffer || pcmBuffer.length === 0) return "";
  const worker = getSharedWorker(config);
  await worker.start();

  const tempDir = await fsPromises.mkdtemp(
    path.join(os.tmpdir(), "vibecoding-voice-whisper-")
  );
  const wavPath = path.join(tempDir, `segment-${randomUUID()}.wav`);
  try {
    await fsPromises.writeFile(wavPath, pcm16MonoToWav(pcmBuffer));
    const result = await worker.transcribe(wavPath, { signal });
    return String(result.text || "").trim();
  } finally {
    await fsPromises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function closeLocalWhisper() {
  const worker = sharedWorker;
  sharedWorker = null;
  if (worker) await worker.close().catch(() => {});
}