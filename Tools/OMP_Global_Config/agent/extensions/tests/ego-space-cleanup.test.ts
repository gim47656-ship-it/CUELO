import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Exec } from "../../tools/ego-browser/index";
import { addClaims, claimKeys, claimsPath, readClaims } from "../../tools/ego-browser/spaces";
import { createEgoSpaceCleanup } from "../ego-space-cleanup";

// 정리 스크립트를 가짜 ego 런타임에서 실제로 돌린다. 입력 판별(`:user-valid` 등)은 진짜 브라우저가 필요해 페이지 답으로 대신한다.
type Page = boolean | "hang" | "user" | "first";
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
    async () => spaces.map(({ pages: _pages, ...space }) => space),
    async (id: number) => ({
      tabs: async () => spaces.find((space) => space.id === id)!.pages.map((page) => ({
        title: "문의 양식",
        targetId: `${id}-${page}`,
        openedBy: page === "user" ? "user" : page === "first" ? "unknown" : "agent",
        page: {
          evaluate: async () => { if (page === "hang") throw new Error("no answer"); return page === true; },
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
    }),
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
  return { sent, end };
}
const open = () => spaces.map((space) => space.id);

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

test("handed-off and kept spaces stay, and close once the agent holds them again", async () => {
  made("a", 1, { ownership: "agentDelegatedToUser" });
  made("a", 2, { ownership: "user" });
  const a = session("a");
  await a.end();
  expect(open()).toEqual([1, 2]);
  expect(a.sent).toEqual([]);
  spaces[0].ownership = "agent";
  await a.end();
  expect(open()).toEqual([2]);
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
