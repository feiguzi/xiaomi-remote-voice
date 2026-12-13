import assert from "node:assert/strict";
import test from "node:test";

import { RemoteKeyRepeater } from "../src/remote-key-repeat.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  assert.ok(predicate(), "condition was not met before timeout");
}

test("held key repeats after the delay and stops on release", async (t) => {
  const keys = [];
  const repeater = new RemoteKeyRepeater({
    repeat: async (_button, action) => {
      keys.push(action.key);
    },
    getIntervalMs: () => 10
  });
  t.after(() => repeater.dispose());

  repeater.start("back", { key: "backspace", delayMs: 20, repeatMs: 10 });
  await waitFor(() => keys.length >= 3);
  repeater.stop("back", "release");

  const countAtRelease = keys.length;
  await sleep(60);
  assert.equal(keys.length, countAtRelease, "release must cancel future repeats");
  assert.ok(keys.every((key) => key === "backspace"));
});

test("a short press does not start repeating", async (t) => {
  let calls = 0;
  const repeater = new RemoteKeyRepeater({
    repeat: async () => {
      calls += 1;
    },
    getIntervalMs: () => 10
  });
  t.after(() => repeater.dispose());

  repeater.start("up", { key: "up", delayMs: 50, repeatMs: 10 });
  await sleep(10);
  repeater.stop("up", "release");
  await sleep(100);

  assert.equal(calls, 0);
});

test("release during an in-flight repeat prevents the next one", async (t) => {
  let releaseRepeat;
  let calls = 0;
  const gate = new Promise((resolve) => {
    releaseRepeat = resolve;
  });
  const repeater = new RemoteKeyRepeater({
    repeat: async () => {
      calls += 1;
      await gate;
    },
    getIntervalMs: () => 10
  });
  t.after(() => {
    releaseRepeat();
    repeater.dispose();
  });

  repeater.start("left", { key: "left", delayMs: 10, repeatMs: 10 });
  await waitFor(() => calls === 1);
  repeater.stop("left", "release");
  releaseRepeat();
  await sleep(60);

  assert.equal(calls, 1);
});

test("a failed repeat stops instead of flooding requests", async (t) => {
  let calls = 0;
  const repeater = new RemoteKeyRepeater({
    repeat: async () => {
      calls += 1;
      throw new Error("bridge unavailable");
    },
    getIntervalMs: () => 10
  });
  t.after(() => repeater.dispose());

  repeater.start("right", { key: "right", delayMs: 10, repeatMs: 10 });
  await waitFor(() => calls === 1);
  await sleep(60);

  assert.equal(calls, 1);
});
