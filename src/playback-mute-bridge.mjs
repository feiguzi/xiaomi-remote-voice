import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const playbackMuteScript = fileURLToPath(
  new URL("../scripts/xiaomi-orca/playback-mute.ps1", import.meta.url)
);

function defaultPowerShellPath() {
  return process.env.XIAOMI_POWERSHELL
    || path.join(
      process.env.SystemRoot || process.env.WINDIR || "C:\\Windows",
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe"
    );
}

/**
 * Persistent Windows Core Audio helper for temporarily muting the default
 * playback endpoint while the remote voice key is held.
 */
export class PlaybackMuteBridge {
  constructor({
    powershellExe = defaultPowerShellPath(),
    cwd = path.resolve(fileURLToPath(new URL("..", import.meta.url))),
    log = () => {}
  } = {}) {
    this.log = log;
    this.nextId = 1;
    this.pending = new Map();
    this.exited = false;
    this.stderr = "";
    this.proc = spawn(
      powershellExe,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", playbackMuteScript, "-Server"],
      {
        cwd,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      }
    );

    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });

    this.readyTimer = setTimeout(() => {
      this.rejectReady?.(new Error("Timed out waiting for playback mute service readiness"));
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
        `Playback mute service exited code=${code} signal=${signal}${this.stderr.trim() ? `: ${this.stderr.trim()}` : ""}`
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
      this.log("playback-mute non-json", line);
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
        pending.resolve(message.result);
      }
      return;
    }
    if (message.event === "error") {
      const pending = this.pending.get(message.id);
      const error = new Error(String(message.message || "Playback mute error"));
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        pending.reject(error);
      } else {
        this.log("playback-mute error", error.message);
      }
      return;
    }
    this.log(`playback-mute ${message.event || "event"}`, message);
  }

  rejectAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  request(type, fields = {}, timeoutMs = 3_000) {
    if (this.exited) {
      return Promise.reject(new Error("Playback mute service is not running"));
    }
    const id = ++this.nextId;
    const line = `${JSON.stringify({ id, type, ...fields })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Playback mute request ${type} timed out`));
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

  mute(reason = "voice_start") {
    return this.request("mute", { reason });
  }

  restore(reason = "voice_stop") {
    return this.request("restore", { reason });
  }

  status() {
    return this.request("status", {}, 2_000);
  }

  async close() {
    if (this.exited) return;
    try {
      await this.request("shutdown", {}, 3_000);
    } catch (error) {
      this.log("playback-mute shutdown failed", error.message);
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