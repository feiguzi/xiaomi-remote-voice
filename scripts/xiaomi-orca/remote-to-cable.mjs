import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { loadConfig } from "../../src/config.mjs";
import { MsbcDecoder } from "../../src/msbc-decoder.mjs";
import { RemoteKeyRepeater } from "../../src/remote-key-repeat.mjs";
import { XiaomiRemoteSessionController } from "../../src/xiaomi-remote-session.mjs";
import { PlaybackMuteBridge } from "../../src/playback-mute-bridge.mjs";
import {
  resolveXiaomiRemoteRuntime,
  startXiaomiRemoteCapture
} from "../../src/xiaomi-remote-runtime.mjs";

const repoRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const bridgeScript = path.join(repoRoot, "scripts", "xiaomi-orca", "cable-stream.py");
const audioPythonPath = path.join(repoRoot, "scripts", "xiaomi-orca", "vendor");
const pythonExe = process.env.XIAOMI_PYTHON || process.env.PYTHON || "python";
const focusScript = path.join(repoRoot, "scripts", "xiaomi-orca", "focus-orca-composer.ps1");
const powershellExe = process.env.XIAOMI_POWERSHELL
  || path.join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

let shuttingDown = false;

function stamp() {
  return new Date().toISOString().slice(11, 23);
}

function log(message, details = "") {
  const suffix = details ? ` ${typeof details === "string" ? details : JSON.stringify(details)}` : "";
  process.stdout.write(`${stamp()} ${message}${suffix}\n`);
}

class CableBridge {
  constructor() {
    this.nextId = 1;
    this.pending = new Map();
    this.exited = false;
    this.stderr = "";
    this.proc = spawn(pythonExe, [bridgeScript], {
      cwd: repoRoot,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
        PYTHONPATH: [audioPythonPath, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter)
      }
    });

    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });

    const lines = createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => this.handleLine(line));
    this.proc.stderr.on("data", (chunk) => {
      this.stderr += String(chunk);
    });
    this.proc.once("error", (error) => {
      this.exited = true;
      this.rejectReady?.(error);
      this.rejectAll(error);
    });
    this.proc.once("exit", (code, signal) => {
      this.exited = true;
      const error = new Error(
        `CABLE bridge exited code=${code} signal=${signal}${this.stderr.trim() ? `: ${this.stderr.trim()}` : ""}`
      );
      this.rejectReady?.(error);
      this.rejectAll(error);
    });

    this.readyTimer = setTimeout(() => {
      this.rejectReady?.(new Error("Timed out waiting for CABLE bridge readiness"));
    }, 60_000);
    this.readyTimer.unref?.();
  }

  handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log("cable-bridge non-json", line);
      return;
    }

    if (message.event === "ready") {
      clearTimeout(this.readyTimer);
      log("cable-bridge ready", message);
      this.resolveReady?.(message);
      this.resolveReady = null;
      this.rejectReady = null;
      return;
    }
    if (message.event === "response") {
      const pending = this.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        pending.resolve(message);
      }
      return;
    }
    if (message.event === "error") {
      log("cable-bridge error", message.message || message.detail || "unknown");
      const pending = this.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        pending.reject(new Error(String(message.message || "CABLE bridge error")));
      }
      return;
    }
    if (message.event === "fatal") {
      const error = new Error(String(message.message || "CABLE bridge fatal error"));
      this.rejectReady?.(error);
      this.rejectAll(error);
      log("cable-bridge fatal", message.detail || message.message || "unknown");
      return;
    }
    log(`cable-bridge ${message.event || "event"}`, message);
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request(type, fields = {}, timeoutMs = 12_000) {
    if (this.exited) {
      return Promise.reject(new Error("CABLE bridge process is not running"));
    }
    const id = ++this.nextId;
    const line = `${JSON.stringify({ id, type, ...fields })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CABLE bridge request ${type} timed out`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(line, (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  sendAudio(pcm) {
    if (this.exited || !pcm?.length) {
      return Promise.resolve();
    }
    const line = `${JSON.stringify({ type: "audio", pcm: Buffer.from(pcm).toString("base64") })}\n`;
    if (this.proc.stdin.write(line)) {
      return Promise.resolve();
    }
    return once(this.proc.stdin, "drain").then(() => undefined);
  }

  async close() {
    if (this.exited) return;
    try {
      await this.request("shutdown", {}, 5_000);
    } catch (error) {
      log("cable-bridge shutdown failed", error.message);
    }
    this.proc.stdin.end();
    if (!this.exited) {
      const timer = setTimeout(() => {
        if (!this.exited) this.proc.kill();
      }, 1_500);
      timer.unref?.();
    }
  }
}

class FocusBridge {
  constructor() {
    this.nextId = 1;
    this.pending = new Map();
    this.exited = false;
    this.stderr = "";
    this.proc = spawn(
      powershellExe,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", focusScript, "-Server"],
      {
        cwd: repoRoot,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      }
    );

    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });

    this.readyTimer = setTimeout(() => {
      this.rejectReady?.(new Error("Timed out waiting for Orca focus service readiness"));
    }, 15_000);
    this.readyTimer.unref?.();

    const lines = createInterface({ input: this.proc.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => this.handleLine(line));
    this.proc.stderr.on("data", (chunk) => {
      this.stderr += String(chunk);
    });
    this.proc.once("error", (error) => {
      this.exited = true;
      clearTimeout(this.readyTimer);
      this.rejectReady?.(error);
      this.rejectAll(error);
    });
    this.proc.once("exit", (code, signal) => {
      this.exited = true;
      clearTimeout(this.readyTimer);
      const error = new Error(
        `Orca focus service exited code=${code} signal=${signal}${this.stderr.trim() ? `: ${this.stderr.trim()}` : ""}`
      );
      this.rejectReady?.(error);
      this.rejectAll(error);
    });
  }

  handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      log("orca-focus non-json", line);
      return;
    }

    if (message.event === "ready") {
      clearTimeout(this.readyTimer);
      this.resolveReady?.(message);
      this.resolveReady = null;
      this.rejectReady = null;
      return;
    }
    if (message.event === "response") {
      const pending = this.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        pending.resolve(message);
      }
      return;
    }
    if (message.event === "error") {
      const pending = this.pending.get(message.id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        pending.reject(new Error(String(message.message || "Orca focus error")));
      } else {
        log("orca-focus error", message.message || "unknown");
      }
      return;
    }
    log(`orca-focus ${message.event || "event"}`, message);
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request(type, fields = {}, timeoutMs = 5_000) {
    if (this.exited) {
      return Promise.reject(new Error("Orca focus service is not running"));
    }
    const id = ++this.nextId;
    const line = `${JSON.stringify({ id, type, ...fields })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Orca focus request ${type} timed out`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(line, (error) => {
        if (!error) return;
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  async close() {
    if (this.exited) return;
    try {
      await this.request("shutdown", {}, 3_000);
    } catch (error) {
      log("orca focus shutdown failed", error.message);
    }
    this.proc.stdin.end();
    if (!this.exited) {
      const timer = setTimeout(() => {
        if (!this.exited) this.proc.kill();
      }, 1_500);
      timer.unref?.();
    }
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
const REMOTE_KEY_TAPS = Object.freeze({
  ok: { key: "enter", debounceMs: 600 },
  up: { key: "up", debounceMs: 120 },
  down: { key: "down", debounceMs: 120 },
  left: { key: "left", debounceMs: 120 },
  right: { key: "right", debounceMs: 120 },
  back: { key: "backspace", debounceMs: 80 },
  menu: { key: "shift+2", debounceMs: 500 },
  power: { key: "mute", debounceMs: 250 },
  volume_up: { key: "volume_up", debounceMs: 100 },
  volume_down: { key: "volume_down", debounceMs: 100 }
});

const REMOTE_KEY_REPEATS = Object.freeze({
  back: { delayMs: 320, repeatMs: 65 },
  up: { delayMs: 380, repeatMs: 90 },
  down: { delayMs: 380, repeatMs: 90 },
  left: { delayMs: 380, repeatMs: 90 },
  right: { delayMs: 380, repeatMs: 90 }
});

const ALT_TAB_TIMEOUT_MS = 15_000;
const ALT_TAB_DIRECTION_REPEAT_INTERVAL_MS = 180;
const ALT_TAB_DIRECTIONS = new Set(["up", "down", "left", "right"]);

async function main() {
  const config = loadConfig({ quietMissing: true });
  const runtime = await resolveXiaomiRemoteRuntime(config);
  log("capture runtime", runtime);

  const bridge = new CableBridge();
  await bridge.ready;

  let focusBridge = null;
  let focusBridgeReady = false;
  try {
    focusBridge = new FocusBridge();
    const focusInfo = await focusBridge.ready;
    focusBridgeReady = true;
    log("orca focus service ready", focusInfo);
  } catch (error) {
    log("orca focus service unavailable", error.message);
    await focusBridge?.close();
    focusBridge = null;
  }

  let playbackMute = null;
  let playbackMuteReady = false;
  try {
    playbackMute = new PlaybackMuteBridge({ powershellExe, cwd: repoRoot, log });
    const playbackInfo = await playbackMute.ready;
    playbackMuteReady = true;
    log("playback mute service ready", playbackInfo);
  } catch (error) {
    log("playback mute service unavailable", error.message);
    await playbackMute?.close();
    playbackMute = null;
  }

  log("listening for Xiaomi remote; hold the remote voice key and speak");

  let streamDecoder = null;
  let capture = null;
  let audioFrames = 0;
  let focusQueue = Promise.resolve();
  const lastKeyTapAt = new Map();
  let altTabActive = false;
  let altTabTimer = null;
  let mentionPickerActive = false;
  let playbackMuteSession = false;

  async function mutePlayback(reason) {
    if (!playbackMuteReady || !playbackMute) {
      return { ok: false, reason: "playback-mute-unavailable" };
    }
    // Keep this true until restore is attempted even if the request response is
    // lost. The helper is then asked to restore on stop/cancel or shutdown.
    playbackMuteSession = true;
    try {
      const receipt = await playbackMute.mute(reason);
      log("playback muted for voice input", {
        reason,
        endpoint: receipt?.endpoint,
        wasMuted: receipt?.wasMuted,
        changed: receipt?.changed
      });
      return receipt;
    } catch (error) {
      log("playback mute failed", { reason, error: error.message });
      return { ok: false, reason: "request-failed", error: error.message };
    }
  }

  async function restorePlayback(reason) {
    if (!playbackMuteSession) return;
    playbackMuteSession = false;
    if (!playbackMuteReady || !playbackMute) return;
    try {
      const receipt = await playbackMute.restore(reason);
      log("playback audio restored", {
        reason,
        endpoint: receipt?.endpoint,
        muted: receipt?.muted,
        restored: receipt?.restored
      });
    } catch (error) {
      log("playback restore failed", { reason, error: error.message });
    }
  }

  const keyRepeater = new RemoteKeyRepeater({
    async repeat(button, action) {
      const receipt = await bridge.request("key", { key: action.key }, 5_000);
      log("remote key repeated", { button, key: action.key, receipt });
    },
    getIntervalMs(button, action) {
      if (altTabActive && ALT_TAB_DIRECTIONS.has(button)) {
        return ALT_TAB_DIRECTION_REPEAT_INTERVAL_MS;
      }
      return action.repeatMs;
    },
    log(message, details) {
      log(message, details);
    }
  });

  function focusOrcaComposer({ activate = false, onlyIfForeground = !activate } = {}) {
    const run = async () => {
      if (!focusBridgeReady || !focusBridge) {
        return { ok: false, reason: "focus-service-unavailable" };
      }
      try {
        const receipt = await focusBridge.request("focus", { activate, onlyIfForeground }, 5_000);
        if (receipt.ok) {
          log("Orca composer focused", { reason: receipt.reason, activate, pid: receipt.pid });
        } else {
          log("Orca composer focus skipped", { reason: receipt.reason, activate });
        }
        return receipt;
      } catch (error) {
        log("Orca composer focus failed", { error: error.message, activate });
        return { ok: false, reason: "focus-request-failed", error: error.message };
      }
    };
    const queued = focusQueue.then(run, run);
    focusQueue = queued.then(() => undefined, () => undefined);
    return queued;
  }

  async function tapMentionKeyAndRefocus(button, key) {
    const receipt = await bridge.request("key", { key }, 5_000);
    log("remote key injected", { button, key, receipt });
    await delay(220);
    await focusOrcaComposer({ activate: true, onlyIfForeground: false });
  }

  function clearAltTabTimer() {
    if (altTabTimer) {
      clearTimeout(altTabTimer);
      altTabTimer = null;
    }
  }

  function scheduleAltTabTimeout() {
    clearAltTabTimer();
    altTabTimer = setTimeout(() => {
      if (altTabActive) {
        void commitAltTab("timeout");
      }
    }, ALT_TAB_TIMEOUT_MS);
    altTabTimer.unref?.();
  }

  async function startAltTab() {
    keyRepeater.stopAll("alt_tab_start");
    const cycled = altTabActive;
    altTabActive = true;
    scheduleAltTabTimeout();
    try {
      const receipt = await bridge.request("alt_tab_start", {}, 5_000);
      log("alt-tab window switcher opened", { cycled, receipt });
    } catch (error) {
      altTabActive = false;
      clearAltTabTimer();
      log("alt-tab open failed", error.message);
    }
  }

  async function commitAltTab(reason = "ok") {
    if (!altTabActive) return;
    keyRepeater.stopAll("alt_tab_commit");
    altTabActive = false;
    clearAltTabTimer();
    try {
      const receipt = await bridge.request("alt_tab_commit", {}, 5_000);
      log("alt-tab window selected", { reason, receipt });
      if (reason === "ok" || reason === "timeout") {
        await delay(180);
        await focusOrcaComposer({ onlyIfForeground: true });
      }
    } catch (error) {
      log("alt-tab commit failed", error.message);
    }
  }

  async function cancelAltTab(reason = "back") {
    if (!altTabActive) return;
    keyRepeater.stopAll("alt_tab_cancel");
    altTabActive = false;
    clearAltTabTimer();
    try {
      const receipt = await bridge.request("alt_tab_cancel", {}, 5_000);
      log("alt-tab cancelled", { reason, receipt });
    } catch (error) {
      log("alt-tab cancel failed", error.message);
    }
  }

  const controller = new XiaomiRemoteSessionController({
    sendJson(message) {
      if (message.type === "ptt_start") log("PTT start");
      if (message.type === "ptt_stop") log("PTT stop");
      if (message.type === "ptt_cancel") log("PTT cancel");
    },
    streamAudio: {
      async start() {
        await commitAltTab("voice_start");
        keyRepeater.stopAll("voice_start");
        mentionPickerActive = false;
        streamDecoder = new MsbcDecoder();
        audioFrames = 0;
        await mutePlayback("voice_start");
        try {
          await Promise.all([
            focusOrcaComposer({ onlyIfForeground: true }),
            bridge.request("start", {}, 5_000)
          ]);
        } catch (error) {
          await restorePlayback("voice_start_failed");
          throw error;
        }
      },
      decodeFrame(frame) {
        if (!streamDecoder) throw new Error("mSBC decoder is not ready");
        const pcm = streamDecoder.decodeFrame(frame);
        return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      },
      async write(pcm) {
        audioFrames += 1;
        if (audioFrames === 1 || audioFrames % 80 === 0) {
          log("streaming audio", { frames: audioFrames });
        }
        await bridge.sendAudio(pcm);
      },
      async stop() {
        try {
          const receipt = await bridge.request("stop");
          log("CABLE stream stopped", receipt);
          streamDecoder = null;
        } finally {
          await restorePlayback("voice_stop");
        }
      },
      async cancel(reason) {
        try {
          streamDecoder = null;
          const receipt = await bridge.request("cancel");
          log("CABLE stream cancelled", { reason, ...receipt });
        } finally {
          await restorePlayback(`voice_cancel:${reason}`);
        }
      }
    },
    log(message, details) {
      log(`remote ${message}`, details || "");
    },
    onButtonEvent(event) {
      log("remote button", event);
      if (!event.pressed) {
        keyRepeater.stop(event.button, "release");
        return;
      }

      const action = REMOTE_KEY_TAPS[event.button];
      const debounceMs = event.button === "home" ? 400 : (action?.debounceMs || 0);
      const now = Date.now();
      const lastTapAt = lastKeyTapAt.get(event.button) || 0;
      if (now - lastTapAt < debounceMs) {
        log("remote key debounce", {
          button: event.button,
          key: event.button === "home" ? "alt_tab_start" : action?.key
        });
        return;
      }
      lastKeyTapAt.set(event.button, now);

      if (event.button === "home") {
        keyRepeater.stopAll("alt_tab_start");
        mentionPickerActive = false;
        void startAltTab();
        return;
      }
      if (altTabActive && event.button === "ok") {
        void commitAltTab("ok");
        return;
      }
      if (altTabActive && event.button === "back") {
        void cancelAltTab("back");
        return;
      }
      if (altTabActive && ALT_TAB_DIRECTIONS.has(event.button)) {
        scheduleAltTabTimeout();
      }
      if (!action) {
        return;
      }

      if (event.button === "menu") {
        keyRepeater.stopAll("menu");
        void focusOrcaComposer({ activate: true, onlyIfForeground: false })
          .then(async (focusResult) => {
            if (!focusResult?.ok) {
              throw new Error(`composer focus failed: ${focusResult?.reason || "unknown"}`);
            }
            mentionPickerActive = true;
            const receipt = await bridge.request("key", { key: action.key }, 5_000);
            log("remote key injected", { button: event.button, key: action.key, receipt });
          })
          .catch((error) => {
            mentionPickerActive = false;
            log("remote key injection failed", {
              button: event.button,
              key: action.key,
              error: error.message
            });
          });
        return;
      }

      if (mentionPickerActive && event.button === "ok") {
        keyRepeater.stopAll("mention_selection");
        mentionPickerActive = false;
        void tapMentionKeyAndRefocus(event.button, action.key)
          .catch((error) => log("mention selection failed", { error: error.message }));
        return;
      }

      if (mentionPickerActive && event.button === "back") {
        keyRepeater.stopAll("mention_selection");
        mentionPickerActive = false;
        void tapMentionKeyAndRefocus(event.button, action.key)
          .catch((error) => log("mention cancel failed", { error: error.message }));
        return;
      }

      void bridge.request("key", { key: action.key }, 5_000)
        .then(() => log("remote key injected", { button: event.button, key: action.key }))
        .catch((error) => log("remote key injection failed", {
          button: event.button,
          key: action.key,
          error: error.message
        }));

      const repeatAction = REMOTE_KEY_REPEATS[event.button];
      if (repeatAction) {
        keyRepeater.start(event.button, { key: action.key, ...repeatAction });
      }
    }
  });

  capture = await startXiaomiRemoteCapture(runtime, {
    onLine(line) {
      controller.pushLine(line);
    },
    onCaptureStart(metadata) {
      log("capture started", metadata);
    },
    onCaptureEnd(metadata) {
      log("capture ended", metadata);
      keyRepeater.stopAll("capture_restart");
      void commitAltTab("capture_restart");
      void controller.reset(metadata?.reason || "capture_restart");
    },
    onLog(source, message) {
      if (message) log(`${source} log`, message);
    },
    onError(source, error) {
      log(`${source} error`, error?.stack || error?.message || String(error));
    },
    onExit(source, code, signal) {
      if (!shuttingDown) {
        log(`${source} exited`, { code, signal });
        void shutdown(1);
      }
    }
  });

  log("ready", {
    capturePid: capture.capturePid,
    transport: capture.transport
  });

  async function shutdown(exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    keyRepeater.dispose();
    log("shutting down");
    try {
      capture?.stop();
      await controller.dispose();
      await restorePlayback("shutdown");
      await bridge.close();
      await focusBridge?.close();
      await playbackMute?.close();
    } finally {
      process.exitCode = exitCode;
    }
  }

  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
}

main().catch((error) => {
  log("fatal", error?.stack || error?.message || String(error));
  process.exitCode = 1;
});