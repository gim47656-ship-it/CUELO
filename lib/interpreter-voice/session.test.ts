import { expect, test } from "bun:test";
import { VoiceInterpreterSession, type DirectedTranslation, type VoiceUtterance } from "./session";
import { TRANSLATOR_LANGUAGES } from "../translator-languages";
import { INTERPRETER_TEXT_MAX_CHARS } from "../translator-context";
const mine = TRANSLATOR_LANGUAGES[0], theirs = TRANSLATOR_LANGUAGES[3];
function setup(translationTimeoutMs?: number) {
  const requests: DirectedTranslation[] = [], finals: VoiceUtterance[] = [], updates: VoiceUtterance[] = [];
  const jobs: PromiseWithResolvers<string>[] = [];
  const session = new VoiceInterpreterSession({ mine, theirs, translationTimeoutMs, onUpdate: (item) => updates.push({ ...item }), onFinal: (item) => finals.push({ ...item }),
    translate: (request) => { requests.push(request); const job = Promise.withResolvers<string>(); jobs.push(job); return job.promise; } });
  return { session, requests, finals, updates, jobs };
}
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
test("source is immediate and voice assignment wins over mixed-language text", async () => {
  const { session, requests, updates, jobs } = setup();
  session.open({ id: 0, startMs: 0, endMs: 1000, side: "them" });
  session.transcript("item-a", "김치찌개 ", false);
  expect(updates.at(-1)?.text).toBe("김치찌개 ");
  expect(updates.at(-1)?.side).toBe("them");
  session.transcript("item-a", "この店の김치찌개を二つください", true);
  expect([requests[0].source, requests[0].target]).toEqual(["ja", "ko"]);
  jobs[0].resolve("김치찌개 두 개 주세요."); await session.whenIdle();
});
test("ASR finals and translations finishing out of order still commit in audio order", async () => {
  const { session, requests, finals, jobs } = setup();
  session.open({ id: 0, startMs: 0, endMs: 1000, side: "me" }); session.committed("a");
  session.open({ id: 1, startMs: 1100, endMs: 2000, side: "them" }); session.committed("b");
  session.transcript("b", "二つください", true);
  session.transcript("a", "얼마예요", true);
  expect(requests.map((r) => r.source)).toEqual(["ja", "ko"]);
  jobs[0].resolve("두 개 주세요"); await tick();
  expect(finals).toEqual([]);
  jobs[1].resolve("いくらですか"); await session.whenIdle();
  expect(finals.map((x) => [x.id, x.translation])).toEqual([[0, "いくらですか"], [1, "두 개 주세요"]]);
});
test("an empty transcript and a failed translation cannot block the following recognized turn", async () => {
  const { session, finals, jobs } = setup();
  for (let id = 0; id < 3; id++) { session.open({ id, startMs: id * 1000, endMs: (id + 1) * 1000, side: "me" }); session.committed(String(id)); }
  session.transcript("0", "", true);
  session.transcript("1", "첫 문장", true);
  session.transcript("2", "다음 문장", true);
  await tick(); jobs[0].reject(new Error("provider")); await tick();
  jobs[1].resolve("次の文"); await session.whenIdle();
  expect(finals.map((x) => [x.id, !!x.translationError])).toEqual([[0, false], [1, true], [2, false]]);
  expect(session.utterances.get(1)?.text).toBe("첫 문장");
});
test("speaker correction cancels stale translation and re-translates with the opposite direction", async () => {
  const { session, requests, finals, jobs } = setup();
  session.open({ id: 0, startMs: 0, endMs: 1000, side: "me" });
  session.transcript("a", "はい", true); session.correct(0, "them");
  expect(requests[0].signal.aborted).toBe(true);
  expect([requests[1].source, requests[1].target]).toEqual(["ja", "ko"]);
  jobs[1].resolve("네"); await tick(); expect(finals).toEqual([]);
  jobs[0].resolve("stale"); await session.whenIdle();
  expect(finals.map((x) => x.translation)).toEqual(["네"]);
});
test("context preserves both speakers' originals in capture order", async () => {
  const { session, requests, jobs } = setup();
  for (const [id, side, text] of [[0, "me", "첫 문장"], [1, "them", "違います"], [2, "me", "그 다음"]] as const) {
    session.open({ id, startMs: id * 1000, endMs: id * 1000 + 900, side }); session.committed(String(id));
    session.transcript(String(id), text, true); jobs.at(-1)!.resolve("translated"); await session.whenIdle();
  }
  expect(requests[2].previous).toEqual([{ role: "user", side: "me", text: "첫 문장" }, { role: "user", side: "them", text: "違います" }]);
});
test("chain2 R2-ADV-3: a late transcript for a closed utterance does not translate it again", async () => {
  const { session, requests, jobs } = setup();
  session.open({ id: 0, startMs: 0, endMs: 500, side: "me" }); session.committed("a");
  session.transcript("a", "얼마", false); session.failed("a");
  jobs[0].resolve("いくら"); await session.whenIdle();
  session.transcript("a", "얼마예요", true); await tick();
  expect(requests).toHaveLength(1);
});

function open(session: VoiceInterpreterSession, id: number) {
  session.open({ id, startMs: id * 1000, endMs: id * 1000 + 900 });
  session.committed(String(id));
}

test("expiry releases a ready successor; one late final repairs the original without playback", async () => {
  const { session, jobs, finals, updates } = setup();
  open(session, 0); open(session, 1);
  session.transcript("0", "안", false);
  session.transcript("1", "はい", true);
  jobs[0].resolve("네"); await session.whenIdle();
  expect(finals).toHaveLength(0);
  session.expireRecognition(0); session.expireRecognition(0);
  expect(finals.map(x => x.id)).toEqual([1]);
  expect(session.utterances.get(0)).toMatchObject({ text: "안", recognitionDelayed: true });
  session.transcript("0", "안녕", true); session.failed("0"); session.transcript("0", "중복", true);
  expect(jobs).toHaveLength(2);
  jobs[1].resolve("こんにちは"); await session.whenIdle();
  expect(updates.at(-1)).toMatchObject({ id: 0, text: "안녕", recognitionDelayed: false, translation: "こんにちは", final: true });
  expect(finals.map(x => x.id)).toEqual([1]);
});

test("an unbound timeout never steals the next commit or guesses an unmatched late final", async () => {
  const { session, jobs, finals, updates } = setup();
  session.open({ id: 0, startMs: 0, endMs: 800 });
  session.expireRecognition(0);
  expect(updates.at(-1)).toMatchObject({ id: 0, recognitionDelayed: true, text: "" });
  session.open({ id: 1, startMs: 900, endMs: 1800 });
  session.transcript("lost", "old", true);
  session.committed("new"); session.transcript("new", "다음", true);
  session.completeInput(); jobs[0].resolve("次"); await session.whenIdle();
  expect(finals.map(x => [x.id, x.text])).toEqual([[1, "다음"]]);
  expect(jobs).toHaveLength(1);
});

test("clean stop keeps a delayed partial; late failure or empty result cannot duplicate it", async () => {
  for (const terminal of ["stop", "failed", "empty"]) {
    const { session, requests, jobs, finals } = setup();
    open(session, 0); session.transcript("0", "はい", false); session.expireRecognition(0);
    if (terminal === "failed") session.failed("0");
    if (terminal === "empty") session.transcript("0", "", true);
    session.completeInput(); session.failed("0");
    expect(requests.map(r => r.text)).toEqual(["はい"]);
    jobs[0].resolve("네"); await session.whenIdle();
    expect(finals).toHaveLength(0);
    expect(session.utterances.get(0)?.translation).toBe("네");
  }
});

test("a stalled translation frees capacity and order; retry preserves side and rejects stale work", async () => {
  const { session, jobs, requests, finals } = setup(25);
  for (let id = 0; id < 3; id++) {
    open(session, id); session.transcript(String(id), id ? "다음" : "はい", true);
  }
  expect(requests).toHaveLength(2);
  jobs[1].resolve("次"); await jobs[1].promise; await tick();
  expect(requests).toHaveLength(3);
  jobs[2].resolve("次"); await session.whenIdle();
  expect(finals.map(x => [x.id, x.translationError])).toEqual([[0, true], [1, false], [2, false]]);
  expect(requests[0].signal.aborted).toBe(true);
  session.completeInput(); session.retryTranslation(0); session.retryTranslation(0); session.retryTranslation(1);
  expect(requests).toHaveLength(4);
  expect(requests[3]).toMatchObject({ text: "はい", source: "ja", target: "ko", previous: [] });
  jobs[3].resolve("네"); await session.whenIdle();
  requests[0].onDelta("stale"); jobs[0].resolve("late"); await tick();
  expect(session.utterances.get(0)).toMatchObject({ translation: "네", side: "them", translationError: false });
});

test("clear discards a buffered result, active and queued jobs, bindings and context even on id reuse", async () => {
  const { session, requests, jobs, finals, updates } = setup();
  for (let id = 0; id < 5; id++) {
    open(session, id); session.transcript(String(id), "はい", true);
  }
  jobs[1].resolve("네"); await jobs[1].promise; await tick();
  expect(requests).toHaveLength(3);
  session.clear();
  expect(requests[0].signal.aborted && requests[2].signal.aborted).toBe(true);
  const count = updates.length;
  session.open({ id: 0, startMs: 0, endMs: 500 });
  session.transcript("0", "old", true); requests[0].onDelta("old");
  jobs[0].resolve("old"); jobs[2].resolve("old"); await tick();
  expect(updates).toHaveLength(count);
  session.transcript("fresh", "123", true);
  expect(requests[3]).toMatchObject({ text: "123", source: "ko", previous: [] });
  jobs[3].resolve("一二三"); await session.whenIdle();
  expect(finals.map(x => x.translation)).toEqual(["一二三"]);
});

test("transport reset completes partial once and preserves translation jobs and history, not old bindings", async () => {
  const { session, requests, jobs, finals } = setup();
  open(session, 0); session.transcript("0", "네", true);
  open(session, 1); session.transcript("1", "はい", false);
  session.resetTransport();
  session.open({ id: 2, startMs: 2000, endMs: 2300 });
  session.transcript("1", "old", true); session.transcript("next", "123", true);
  jobs[0].resolve("はい"); jobs[1].resolve("네"); await jobs[1].promise; await tick();
  expect(requests[2]).toMatchObject({ text: "123", source: "ja", previous: [
    { role: "user", text: "네", side: "me" }, { role: "user", text: "はい", side: "them" },
  ] });
  jobs[2].resolve("123"); await session.whenIdle();
  expect(finals.map(x => x.id)).toEqual([0, 1, 2]);
});

test("a new socket can explicitly rebind a retired server id without touching its old turn", async () => {
  const { session, jobs, finals } = setup();
  open(session, 0); session.transcript("0", "네", true);
  session.resetTransport();
  session.open({ id: 1, startMs: 1000, endMs: 1900 });
  session.committed("0"); session.transcript("0", "はい", true);
  jobs[1].resolve("네"); jobs[0].resolve("はい"); await session.whenIdle();
  expect(finals.map(x => [x.id, x.text])).toEqual([[0, "네"], [1, "はい"]]);
});

test("context takes four recent valid originals without drafts, later turns or oversized text", async () => {
  const { session, requests, jobs } = setup();
  const lines = ["가", "나", "다", "라", "마", " ", "가".repeat(INTERPRETER_TEXT_MAX_CHARS + 1)];
  for (const [id, text] of lines.entries()) {
    open(session, id); session.transcript(String(id), text, true);
    jobs.at(-1)?.resolve("translated"); await session.whenIdle();
  }
  open(session, 7); session.transcript("7", "draft", false);
  open(session, 8); open(session, 9);
  session.transcript("9", "later", true); session.transcript("8", "123", true);
  expect(requests.at(-1)?.previous.map(x => x.text)).toEqual(["나", "다", "라", "마"]);
  jobs.at(-2)!.resolve("later"); jobs.at(-1)!.resolve("123"); await session.whenIdle();
});
