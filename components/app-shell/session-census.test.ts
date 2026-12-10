import { expect, test } from "bun:test";
import { censusFor, settleCensus, type CensusState } from "./session-census";

const sessionsA = [{ id: "a", modified: "2026-12-10T00:00:00.000Z" }];
const sessionsB = [{ id: "b", modified: "2026-12-10T00:00:01.000Z" }];

test("returning to an earlier session keeps its census incomplete until that request answers", () => {
  let state: CensusState = { forKey: "0:a", sessions: [], complete: false };
  state = settleCensus(state, "0:a", sessionsA);
  expect(state.complete).toBe(true);

  state = censusFor(state, "0:b");
  expect(state).toEqual({ forKey: "0:b", sessions: sessionsA, complete: false });

  state = censusFor(state, "0:a");
  expect(state.complete).toBe(false);
  // B answers late while A is shown: nothing changes. A's own request then fails: nothing settles it.
  expect(settleCensus(state, "0:b", sessionsB)).toBe(state);
  expect(state.complete).toBe(false);

  state = settleCensus(state, "0:a", sessionsB);
  expect(state).toEqual({ forKey: "0:a", sessions: sessionsB, complete: true });
  expect(censusFor(state, "0:a")).toBe(state);
});
