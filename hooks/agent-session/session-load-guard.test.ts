import assert from "node:assert/strict";
import test from "node:test";
import { beginSessionLoad } from "./session-load-guard";

test("a load stays current while the same session remains open", () => {
  const sid = { current: "A" as string | null };
  const gen = { current: 0 };
  assert.equal(beginSessionLoad(sid, gen, "A").isCurrent(), true);
});

test("a load from another session is stale after switching", () => {
  const sid = { current: "A" as string | null };
  const gen = { current: 0 };
  const load = beginSessionLoad(sid, gen, "A");
  sid.current = "B"; gen.current += 1;
  assert.equal(load.isCurrent(), false);
});

test("returning to the same ID (A to B to A) still discards the earlier load", () => {
  const sid = { current: "A" as string | null };
  const gen = { current: 0 };
  const load = beginSessionLoad(sid, gen, "A");
  sid.current = "B"; gen.current += 1;
  sid.current = "A"; gen.current += 1;
  assert.equal(load.isCurrent(), false);
  assert.equal(beginSessionLoad(sid, gen, "A").isCurrent(), true);
});

test("an ID created for a new session does not invalidate loads of that ID", () => {
  const sid = { current: null as string | null };
  const gen = { current: 3 };
  sid.current = "new-1";
  assert.equal(beginSessionLoad(sid, gen, "new-1").isCurrent(), true);
});

test("overlapping loads of one session: only the last invocation is latest", () => {
  const sid = { current: "A" as string | null };
  const gen = { current: 0 };
  const seq = { current: 0 };
  const first = beginSessionLoad(sid, gen, "A", seq);
  const second = beginSessionLoad(sid, gen, "A", seq);
  assert.equal(first.isCurrent(), true);
  assert.equal(first.isLatest(), false);
  assert.equal(second.isLatest(), true);
  sid.current = "B"; gen.current += 1;
  assert.equal(second.isLatest(), false);
});
