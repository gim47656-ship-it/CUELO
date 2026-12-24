import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useAudio } from "./useAudio";

function renderAudioHook() {
  let result!: ReturnType<typeof useAudio>;
  function Harness({ capture }: { capture: (value: ReturnType<typeof useAudio>) => void }) {
    capture(useAudio());
    return null;
  }
  renderToStaticMarkup(React.createElement(Harness, { capture: (value) => { result = value; } }));
  return result;
}

/** An AudioContext double; `locked` keeps resume() pending until `unlock()`, as a browser does before a gesture. */
function installAudio(t: { after: (fn: () => void) => void }, { locked = false } = {}) {
  let started = 0;
  const pending: (() => void)[] = [];
  const context = {
    state: locked ? "suspended" : "running",
    currentTime: 0,
    destination: {},
    resume: () => new Promise<void>((resolve) => pending.push(resolve)),
    createOscillator: () => ({ type: "", frequency: { value: 0 }, connect() {}, start() { started += 1; }, stop() {} }),
    createGain: () => ({
      connect() {},
      gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
    }),
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, "AudioContext");
  Object.defineProperty(globalThis, "AudioContext", { configurable: true, writable: true, value: function AudioContext() { return context; } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "AudioContext", previous);
    else Reflect.deleteProperty(globalThis, "AudioContext");
  });
  return {
    tones: () => started / 2,
    async unlock() {
      context.state = "running";
      for (const resolve of pending.splice(0)) resolve();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

test("소리를 끄면 알림음이 나지 않고, 저장소가 막혀도 다시 켤 수 있다", (t) => {
  const audio = installAudio(t);
  const hook = renderAudioHook();
  hook.playAttention();
  assert.equal(audio.tones(), 1);
  hook.onSoundToggle();
  hook.playAttention();
  assert.equal(audio.tones(), 1);
  hook.onSoundToggle();
  hook.playAttention();
  assert.equal(audio.tones(), 2);
});

test("잠긴 동안 쌓인 알림은 첫 조작 뒤 한 번만 울린다", async (t) => {
  const audio = installAudio(t, { locked: true });
  const hook = renderAudioHook();
  hook.playAttention();
  hook.playAttention();
  assert.equal(audio.tones(), 0);
  await audio.unlock();
  assert.equal(audio.tones(), 1);
});

test("이유가 사라진 알림은 잠금이 풀려도 울리지 않고, 그 뒤 알림은 울린다", async (t) => {
  const audio = installAudio(t, { locked: true });
  const hook = renderAudioHook();
  hook.playAttention()?.();
  await audio.unlock();
  assert.equal(audio.tones(), 0);
  hook.playAttention();
  assert.equal(audio.tones(), 1);
});
