import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Exec } from "../../tools/ego-browser/index";
import { addClaims, claimKeys, claimPrelude, claimsPath, readClaims } from "../../tools/ego-browser/spaces";
import { createEgoSpaceCleanup } from "../ego-space-cleanup";

// 정리 스크립트를 가짜 ego 런타임에서 실제로 돌린다. 입력 판별(`:user-valid` 등)은 진짜 브라우저가 필요해 페이지 답으로 대신한다.
type Page = boolean | "hang" | "user" | "first" | "dialog";
interface Space { id: number; name: string; ownership: string; createdBy: string; pages: Page[] }
let dir: string;
let spaces: Space[];
let runs: number;
const saved = process.env.CUELO_EGO_CLAIMS_DIR;

beforeEach(() => {
  dir = process.env.CUELO_EGO_CLAIMS_DIR = mkdtempSync(join(tmpdir(), "ego-claims-"));
  spaces = [];
  runs = 0;
});
afterEach(() => {
  if (saved === undefined) delete process.env.CUELO_EGO_CLAIMS_DIR;
  else process.env.CUELO_EGO_CLAIMS_DIR = saved;
  rmSync(dir, { recursive: true, force: true });
});

const exec: Exec = async (_args, source, options) => {
  expect(options.allowLaunch).toBe(false);
  runs += 1;
  const out: string[] = [];
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  await new AsyncFunction("listTaskSpaces", "taskSpace", "console", source)(
    async () => spaces.map(({ pages, ...space }) => ({ ...space, recentTabTitles: pages.map(() => `화면 ${space.id}`) })),
    async (id: number) => {
      // 실측: 넘긴 공간에 명령을 보내면 ego가 스크립트를 통째로 멈춘다.
      expect(spaces.find((space) => space.id === id)!.ownership).toBe("agent");
      return {
      tabs: async () => spaces.find((space) => space.id === id)!.pages.map((page) => ({
        title: "문의 양식",
        targetId: `${id}-${page}`,
        openedBy: page === "user" ? "user" : page === "first" ? "unknown" : "agent",
        page: {
          // 실측: 연 창을 닫으면 true, 창이 없으면 false다. 창이 열려 있으면 evaluate가 답하지 않는다.
          dismissDialog: async () => {
            expect(page).not.toBe("user");
            const { pages } = spaces.find((space) => space.id === id)!;
            const at = pages.indexOf("dialog");
            if (page !== "dialog" || at < 0) return false;
            pages[at] = false;
            return true;
          },
          evaluate: async () => {
            if (page === "hang" || (page === "dialog" && spaces.find((space) => space.id === id)!.pages.includes("dialog"))) throw new Error("no answer");
            return page === true;
          },
          close: async () => { const space = spaces.find((item) => item.id === id)!; space.pages = space.pages.filter((item) => item !== page); },
        },
      })),
      // 실측: 에이전트 탭만 닫고, 주인을 모르는 탭이나 사용자 탭이 남으면 공간을 사용자에게 넘긴다.
      finish: async () => {
        const space = spaces.find((item) => item.id === id)!;
        space.pages = space.pages.filter((page) => page === "user" || page === "first");
        if (space.pages.length > 0) space.ownership = "user";
        else spaces = spaces.filter((item) => item !== space);
      },
      };
    },
    { log: (text: string) => out.push(text), error: (...args: unknown[]) => { throw new Error(args.join(" ")); } },
  );
  return { code: 0, stdout: "", stderr: out.join("\n"), killed: false };
};

function made(key: string, id: number, over: Partial<Space> = {}) {
  spaces.push({ id, name: `space ${id}`, ownership: "agent", createdBy: "agent", pages: [false], ...over });
  addClaims(key, [{ id, name: `space ${id}`, host: process.ppid, tab: `${id}-first` }]);
}

function session(id: string, { file = `/s/2026_${id}.jsonl`, kind = "main", busy = () => false, run = exec }: { file?: string; kind?: string; busy?: () => boolean; run?: Exec } = {}) {
  const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
  const sent: string[] = [];
  createEgoSpaceCleanup(run, busy)({
    on: (event: string, handler: never) => { handlers[event] = handler; },
    sendMessage: (message: { content: string; display: boolean }) => { expect(message.display).toBe(true); sent.push(message.content); },
  } as never);
  const ctx = { sessionManager: { getSessionId: () => id, getSessionFile: () => file }, agent: { kind }, isIdle: () => true };
  const end = async (event = {}) => {
    handlers.agent_end(event, ctx);
    await handlers.tool_call({ toolName: "bash" }, ctx);
  };
  const shutdown = async () => { await handlers.session_shutdown({}, ctx); };
  const begin = () => (handlers.before_agent_start({}, ctx) as { message: { content: string } } | undefined)?.message.content;
  return { sent, end, shutdown, begin };
}
/** `claim-prelude.js`가 넘기는 순간 남기는 줄. */
const handed = (key: string, id: number) => addClaims(key, [{ id, host: process.ppid, handed: 1 }]);
const failing: Exec = async () => ({ code: 1, stdout: "", stderr: "", killed: false });
const open = () => spaces.map((space) => space.id);

test("an open dialog is cancelled so its space closes", async () => {
  made("a", 1, { pages: ["dialog", false] });
  const a = session("a");
  await a.end();
  expect([open(), a.sent]).toEqual([[], []]);
});

test("the agent is reminded of a handed-over space only in the reply that follows", async () => {
  made("a", 1, { ownership: "user" });
  handed("a", 1);
  const a = session("a");
  expect(a.begin()).toBeUndefined();
  await a.end();
  expect(a.begin()).toContain("「space 1」(id 1)");
  expect(session("a", { kind: "sub" }).begin()).toBeUndefined();
  await a.end();
  expect(a.begin()).toBeUndefined();
});

test("a finished reply closes the session's own spaces and nothing else", async () => {
  made("a", 1);
  made("s/2026_a", 2); // eval Python이 만든 공간
  made("b", 3);
  made("s/other/Maker", 5); // 다른 대화의 같은 이름 하위 에이전트
  spaces.push({ id: 4, name: "unrecorded", ownership: "agent", createdBy: "agent", pages: [false] });
  await session("a").end();
  await session("sub", { kind: "sub", file: "/s/2026_a/Maker.jsonl" }).end();
  expect(open()).toEqual([3, 5, 4]);
  expect([readClaims("a").length, readClaims("s/2026_a").length, readClaims("b").length]).toEqual([0, 0, 1]);
});

test("the first tab of a low-level space closes with it, while a tab the user opened goes to the user", async () => {
  made("a", 1, { pages: ["first"] });
  made("a", 2, { pages: ["first", "user", false] });
  await session("a").end();
  expect(spaces.map(({ id, ownership, pages }) => ({ id, ownership, pages }))).toEqual([{ id: 2, ownership: "user", pages: ["user"] }]);
});

test("transcripts whose paths differ only by a separator never share a record", async () => {
  made(claimKeys("a", "/s/2026_a+Maker.jsonl")[1], 1);
  made(claimKeys("b", "/s/2026_a/Maker.jsonl")[1], 2);
  await session("b", { kind: "sub", file: "/s/2026_a/Maker.jsonl" }).end();
  expect(open()).toEqual([1]);
});

test("a transcript path never leads a record out of its folder", () => {
  for (const file of ["../a.jsonl", "/s/../../a.jsonl"]) expect(claimsPath(claimKeys("a", file)[1]).startsWith(`${dir}/`)).toBe(true);
});

test("handed-off and kept spaces stay open and are reported once, after the reply that follows", async () => {
  made("a", 1, { ownership: "agentDelegatedToUser" });
  made("s/2026_a", 2, { ownership: "user", pages: [false, "user"] });
  made("a", 3, { ownership: "user" });
  spaces.push({ id: 4, name: "user's own", ownership: "user", createdBy: "user", pages: ["user"] });
  await session("a").end();
  spaces = spaces.filter((space) => space.id !== 3); // 사용자가 닫았다.
  // 유휴 종료 뒤 다시 열린 대화도 이어서 센다.
  const a = session("a");
  await a.shutdown();
  expect(a.sent).toEqual([]);
  await a.end();
  expect(a.sent).toHaveLength(1);
  expect(a.sent[0].split("\n").slice(1)).toEqual([
    "- 화면 1 (공간 「space 1」): 앞선 답변에서 사용자에게 넘긴 뒤 아직 열려 있습니다.",
    "- 화면 2, 화면 2 (공간 「space 2」): 앞선 답변에서 사용자에게 넘긴 뒤 아직 열려 있습니다.",
  ]);
  const later = session("a");
  await later.end();
  expect(later.sent).toEqual([]);
  expect(spaces.map((space) => space.pages.length)).toEqual([1, 2, 1]);
  spaces[0].ownership = "agent";
  await later.end();
  expect(open()).toEqual([2, 4]);
});

test("closing the conversation does not count as the reply that follows", async () => {
  made("a", 1, { ownership: "user" });
  const a = session("a");
  await a.end();
  await a.shutdown();
  expect(a.sent).toEqual([]);
});

test("a space handed over again in this reply waits for the next one, whichever file recorded it", async () => {
  made("a", 1, { ownership: "agentDelegatedToUser" });
  const a = session("a");
  await a.end();
  handed("s/2026_a", 1); // 되찾았다가 eval Python으로 다시 넘겼다.
  await a.end();
  expect(a.sent).toEqual([]);
  await a.end();
  expect(a.sent).toHaveLength(1);
  expect(a.sent[0]).toContain("「space 1」");
});

test("the reply that follows counts even when the earlier check was put off, failed or is still running", async () => {
  for (const id of [1, 2, 3]) {
    made(`s${id}`, id, { ownership: "user" });
    handed(`s${id}`, id);
  }
  let running = true;
  const busy = session("s1", { busy: () => running });
  await busy.end();
  running = false;
  await busy.end();
  await session("s2", { run: failing }).end();
  const recovered = session("s2");
  await recovered.end();
  const gate = Promise.withResolvers<void>();
  const slow = session("s3", { run: async (...args) => { await gate.promise; return exec(...args); } });
  const replies = [slow.end(), slow.end()];
  gate.resolve();
  await Promise.all(replies);
  expect([busy.sent.length, recovered.sent.length, slow.sent.length]).toEqual([1, 1, 1]);
});

test("a subagent's space that reaches the parent after its reply ended still counts that reply", async () => {
  made("sub", 1, { ownership: "user" });
  handed("sub", 1);
  let running = true;
  const main = session("main", { busy: () => running });
  await main.end();
  await session("sub", { kind: "sub", file: "/s/2026_main/Maker.jsonl" }).end();
  running = false;
  await main.shutdown(); // 미뤄 둔 정리가 도는 것과 같은 경로다.
  expect(main.sent).toEqual([]);
  await main.end();
  expect(main.sent).toHaveLength(1);
});

test.skipIf(process.getuid?.() === 0)("a record that cannot be written neither repeats a notice nor stops other spaces from closing", async () => {
  made("a", 1, { ownership: "user" });
  handed("a", 1);
  const lock = () => chmodSync(claimsPath("a"), 0o444);
  const a = session("a", { run: async (...args) => { const result = await exec(...args); if (runs === 2) lock(); return result; } });
  for (let reply = 0; reply < 3; reply++) await a.end();
  expect(a.sent).toHaveLength(1);
  chmodSync(claimsPath("a"), 0o644);
  made("a", 2);
  handed("a", 1);
  lock();
  await a.end();
  expect(open()).toEqual([1]);
});

test("the hook records a hand-off and never fails the ego call, even when the script shadows a global", async () => {
  const root = globalThis as { ego?: unknown };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  try {
    root.ego = { createTaskSpace: async () => ({}), handOffTaskSpace: async () => "7 has been handed off to the user.", completeTaskSpace: async () => ({ error: "inactive" }) };
    const script = "const answers = [await ego.handOffTaskSpace(), await ego.completeTaskSpace()]; const { parseInt } = Number; return answers;";
    expect(await new AsyncFunction(claimPrelude("a") + script)()).toEqual(["7 has been handed off to the user.", { error: "inactive" }]);
  } finally {
    delete root.ego;
  }
  expect(readClaims("a")).toEqual([{ id: 7, host: process.ppid, handed: 1 }]);
});

test("unsaved input or a page that does not answer keeps the space and tells the user once", async () => {
  made("a", 1, { pages: [false, true] });
  made("a", 2, { pages: ["hang"] });
  made("a", 3, { pages: ["user", false] });
  const a = session("a");
  await a.end();
  await a.end();
  expect(spaces.map((space) => `${space.id} ${space.ownership}`)).toEqual(["1 agent", "2 agent", "3 user"]);
  expect(a.sent).toHaveLength(1);
  expect(a.sent[0]).toContain("「space 1」): 저장하지 않은 입력이 있어");
  expect(a.sent[0]).toContain("「space 2」): 페이지가 답하지 않아");
});

test("nothing closes while the reply continues, background work is pending or an ego command still runs", async () => {
  made("a", 1);
  let running = true;
  const a = session("a", { busy: () => running });
  await a.end({ willContinue: true });
  await a.end({ awaitingAsyncWork: true });
  await a.end();
  expect([open().length, runs]).toEqual([1, 0]);
  running = false;
  await a.end();
  expect(open()).toEqual([]);
});

test("a command still running when the reply ended has its first space closed after it exits", async () => {
  jest.useFakeTimers();
  try {
    let running = true;
    await session("a", { busy: () => running }).end();
    made("a", 1);
    running = false;
    jest.advanceTimersByTime(30_000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(open()).toEqual([]);
  } finally {
    jest.useRealTimers();
  }
});

test("a number reused by a restarted ego is not closed, and a session without spaces never calls ego", async () => {
  spaces.push({ id: 1, name: "space 1", ownership: "agent", createdBy: "agent", pages: [false] });
  addClaims("a", [{ id: 1, name: "space 1", host: process.ppid + 1 }]);
  await session("a").end();
  expect([open().length, readClaims("a").length]).toEqual([1, 0]);
  await session("b").end();
  expect(runs).toBe(1);
});

test("the record survives while ego is off", async () => {
  made("a", 1);
  await session("a", { run: async () => ({ code: 127, stdout: "", stderr: "off", killed: false }) }).end();
  expect(readClaims("a")).toHaveLength(1);
});

test("a subagent passes an unsaved space to its parent, whose reply reports it", async () => {
  made("sub", 1, { pages: [true] });
  const sub = session("sub", { kind: "sub", file: "/s/2026_main/Maker.jsonl" });
  await sub.end();
  expect(sub.sent).toEqual([]);
  const main = session("main");
  await main.end();
  expect(main.sent[0]).toContain("「space 1」");
});

test("a space a subagent left is reported by its parent, one reply after it was last handed over", async () => {
  made("sub", 1, { ownership: "user" });
  const sub = session("sub", { kind: "sub", file: "/s/2026_main/Maker.jsonl" });
  const main = session("main");
  await sub.end();
  await main.end();
  expect(main.sent).toEqual([]);
  handed("sub", 1); // 다음 답변에서 하위 에이전트가 되찾았다가 다시 넘겼다.
  await sub.end();
  await main.end();
  expect(main.sent).toEqual([]);
  await main.end();
  expect(sub.sent).toEqual([]);
  expect(main.sent).toHaveLength(1);
  expect(main.sent[0]).toContain("「space 1」");
});

test("a subagent that could not check its space leaves it to the parent", async () => {
  made("sub", 1, { ownership: "user" });
  handed("sub", 1);
  await session("sub", { kind: "sub", file: "/s/2026_main/Maker.jsonl", run: failing }).end();
  const main = session("main");
  await main.end();
  expect(main.sent).toEqual([]);
  await main.end();
  expect(main.sent).toHaveLength(1);
});
