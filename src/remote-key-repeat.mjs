// Repeats a remote key while its physical button remains held. The first key
// tap is injected by the caller immediately; this helper only schedules the
// follow-up taps after a hold threshold, so short presses keep their normal
// latency.

const DEFAULT_HOLD_MS = 380;
const DEFAULT_REPEAT_MS = 100;

function delayValue(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

export class RemoteKeyRepeater {
  #states = new Map();

  constructor({ repeat, getIntervalMs, log = () => {} } = {}) {
    if (typeof repeat !== "function") {
      throw new Error("repeat callback is required");
    }
    this.repeat = repeat;
    this.getIntervalMs = typeof getIntervalMs === "function"
      ? getIntervalMs
      : (_button, action) => action.repeatMs;
    this.log = typeof log === "function" ? log : () => {};
    this.disposed = false;
  }

  start(button, action = {}) {
    if (this.disposed) return;
    const name = String(button || "");
    if (!name || typeof action.key !== "string" || !action.key) return;

    this.stop(name, "restart");
    const state = {
      action: { ...action },
      timer: null,
      repeats: 0,
      stopped: false
    };
    this.#states.set(name, state);
    this.#schedule(name, state, delayValue(action.delayMs, DEFAULT_HOLD_MS));
  }

  stop(button, reason = "stop") {
    const name = String(button || "");
    const state = this.#states.get(name);
    if (!state) return false;

    this.#states.delete(name);
    state.stopped = true;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    this.log("remote key repeat stopped", {
      button: name,
      reason,
      repeats: state.repeats
    });
    return true;
  }

  stopAll(reason = "stop_all") {
    for (const button of [...this.#states.keys()]) {
      this.stop(button, reason);
    }
  }

  dispose() {
    if (this.disposed) return;
    this.stopAll("dispose");
    this.disposed = true;
  }

  #isCurrent(button, state) {
    return !this.disposed && !state.stopped && this.#states.get(button) === state;
  }

  #schedule(button, state, delayMs) {
    if (!this.#isCurrent(button, state)) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      void this.#fire(button, state);
    }, delayMs);
    state.timer.unref?.();
  }

  async #fire(button, state) {
    if (!this.#isCurrent(button, state)) return;
    try {
      await this.repeat(button, state.action);
    } catch (error) {
      if (this.#isCurrent(button, state)) {
        this.stop(button, "repeat_failed");
        this.log("remote key repeat failed", {
          button,
          key: state.action.key,
          error: error?.message || String(error)
        });
      }
      return;
    }
    if (!this.#isCurrent(button, state)) return;

    state.repeats += 1;
    const repeatMs = delayValue(
      this.getIntervalMs(button, state.action),
      delayValue(state.action.repeatMs, DEFAULT_REPEAT_MS)
    );
    this.#schedule(button, state, repeatMs);
  }
}
