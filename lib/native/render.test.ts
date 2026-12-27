import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { TAIL_WINDOW, getVisibleRenderWindow, loadEarlier, loadLater, windowAround } from "../chat-lazy-load";
import { moveWindow, scrollFollow, visibleWindow } from "./render";
import { load } from "./render.wasm";

test("native pages keep the same mounted range, including a jump followed by compaction", () => {
  assert.ok(load());
  for (const total of [0, 1, 12, 13, 100, 1010]) {
    for (const state of [TAIL_WINDOW, { count: 24, end: 49 }, { count: 70, end: 40 }, { count: 0, end: 0 }]) {
      assert.deepEqual(visibleWindow(total, state), getVisibleRenderWindow(total, state));
      assert.deepEqual(moveWindow(state, total, "earlier"), loadEarlier(state));
      assert.deepEqual(moveWindow(state, total, "later"), loadLater(total, state));
      for (const item of [0, 3, 4, 11, 30, total - 1]) {
        const expected = windowAround(total, item, state);
        const next = moveWindow(state, total, item);
        assert.deepEqual(next, expected);
        assert.equal(next === state, expected === state);
      }
    }
  }
  const jumped = moveWindow(TAIL_WINDOW, 200, 10);
  const grown = moveWindow(jumped, 200, "later");
  assert.deepEqual(visibleWindow(20, grown), { startIndex: 0, endIndex: 20, hasMore: false, hasLater: false });
  assert.ok(load());
});

test("an explicit scroll during a stream overrides the programmatic-scroll guard", () => {
  assert.equal(scrollFollow(50.25, 50, true, true), -1);
  assert.equal(scrollFollow(50, 50, true, true), 1);
  assert.equal(scrollFollow(0, 50, false, true), 0);
  assert.equal(scrollFollow(0, 50, false, false), 1);
  assert.equal(scrollFollow(90, 50, false, false), 0);
});

test("without WebAssembly a failed reply, paging and keyboard shortcuts still work", () => {
  // A rejected module is cached. Isolate this host capability from other tests.
  const result = spawnSync(process.execPath, ["-e", `
    import assert from 'node:assert/strict';
    globalThis.WebAssembly = undefined;
    const {buildTranscriptRenderPlan, partitionTranscriptPlan, renderTranscript} = await import('./lib/transcript-plan');
    const {moveWindow, scrollFollow} = await import('./lib/native/render');
    const {handleGlobalKeyboardShortcut} = await import('./hooks/useKeyboardShortcuts');
    for (const turns of [1, 10, 24]) {
      const messages = Array.from({length:turns}, () => [{role: 'user'}, {role: 'assistant', content: [], stopReason: 'error'}]).flat();
      const result = partitionTranscriptPlan(messages, buildTranscriptRenderPlan(messages));
      assert.deepEqual(result.main.map(x => x.kind), Array.from({length:turns}, () => ['message', 'answer']).flat());
      assert.deepEqual(renderTranscript(messages), result);
    }
    assert.equal(scrollFollow(225, 50, true, true), -1);
    assert.deepEqual(moveWindow({count: 12, end: null}, 80, 5), {count: 12, end: 13});
    let picked = 0;
    assert.ok(handleGlobalKeyboardShortcut({key:'k',ctrlKey:true, preventDefault() {}}, {onToggleCommandPalette(){picked++}}));
    assert.equal(picked, 1);
    assert.equal((await import('./lib/native/render.wasm')).load(), null);
    assert.equal((await import('./lib/native/navigation.rules')).palette_target(1,-1,4,0), null);
  `], { cwd: join(import.meta.dir, "../.."), encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});
