import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createMcpSelection } from "../mcp-selection";
import { VERIFIED_CATALOG } from "../lib/mcp-selection";

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;
type Server = { name: string; level: string; provider: string; transport: string; tools: Array<{ name: string; description?: string }>; selected?: boolean };
type Outcome = { connected: string[]; failed: Array<{ name: string; error: string }> };

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function harness(options: { userMcp?: unknown; /** 다른 세션의 기록을 이어 쓰는 경우. 없으면 새로 만든다. */ agentDir?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "mcp-selection-"));
  roots.push(root);
  const agentDir = options.agentDir ?? join(root, "agent");
  const cwd = join(root, "project");
  if (!options.agentDir) mkdirSync(agentDir);
  mkdirSync(join(cwd, ".omp"), { recursive: true });
  if (options.userMcp) writeFileSync(join(agentDir, "mcp.json"), JSON.stringify(options.userMcp));
  const handlers: Record<string, Handler[]> = {};
  createMcpSelection({ agentDir })({
    on: (name: string, handler: Handler) => { (handlers[name] ??= []).push(handler); },
    logger: { warn: () => undefined },
  } as unknown as ExtensionAPI);
  // 선택은 모델을 부르지 않는다: cwd·sessionManager 밖의 ctx 속성(모델·registry 등)을 건드리면 던진다.
  const ctx = new Proxy({ cwd }, { get: (target, key) => { if (key === "cwd") return target.cwd; if (key === "sessionManager") return { getSessionId: () => "session-1" }; throw new Error(`mcp-selection touched ctx.${String(key)}`); } }) as unknown as ExtensionContext;
  const select = (prompt: string, deferred: Server[], connected: Server[] = [], outcome: Outcome = { connected: [], failed: [] }, signal?: AbortSignal) =>
    handlers.mcp_select![0]!({ type: "mcp_select", prompt, deferred, connected, signal, outcome: Promise.resolve(outcome) }, ctx) as Promise<
      { connect: string[]; expose: string[] } | undefined
    >;
  const notice = async () =>
    ((await handlers.before_agent_start![0]!({ type: "before_agent_start", prompt: "", systemPrompt: [] }, ctx)) as
      | { message: { customType: string; content: string; display: boolean } }
      | undefined)?.message;
  const emit = async (name: string, event: Record<string, unknown> = {}) => {
    for (const handler of handlers[name] ?? []) await handler({ type: name, ...event }, ctx);
  };
  return { select, notice, emit, agentDir };
}

const server = (name: string, tools: Server["tools"] = [], selected?: boolean): Server => ({ name, level: "project", provider: "native", transport: "stdio", tools, selected });
const figma = server("figma-stub", [{ name: "get_design", description: "Read a Figma design node." }]);
const docs = server("docs-stub", [{ name: "search_docs", description: "Search internal docs." }]);
const noCatalog = { mcpServers: Object.fromEntries(VERIFIED_CATALOG.map((entry) => [entry.name, { enabled: false }])) };

describe("mcp-selection", () => {
  test("명시하지 않은 요청은 서버 이름·설명이 겹쳐도 새 연결 0, 안내 없음", async () => {
    const h = harness({ userMcp: noCatalog });
    expect(await h.select("README 오타만 고쳐줘", [figma, docs])).toEqual({ connect: [], expose: [] });
    expect(await h.select("design 시안 읽어줘", [figma, docs])).toEqual({ connect: [], expose: [] });
    expect(await h.notice()).toBeUndefined();
  });

  test("기능 설명이 겹치는 요청도 모델 호출 없이 끝난다(ctx의 모델·registry 접근 시 던진다)", async () => {
    const h = harness({ userMcp: noCatalog });
    expect(await h.select("design 시안 읽어줘", [figma], [{ ...docs, selected: true }])).toEqual({ connect: [], expose: [] });
    expect(await h.notice()).toBeUndefined();
  });

  test("서버 이름과 별칭이 요청에 나오면 그 서버만 연결한다", async () => {
    const h = harness({ userMcp: noCatalog });
    expect((await h.select("docs-stub 써서 요약해줘", [figma, docs]))!.connect).toEqual(["docs-stub"]);
    expect((await h.select("피그마 시안 읽어줘", [server("figma", [{ name: "get_design" }]), docs]))!.connect).toEqual(["figma"]);
  });

  test("explicit tool names select directly", async () => {
    const h = harness({ userMcp: noCatalog });
    expect(await h.select("get_design please", [figma, docs])).toEqual({ connect: ["figma-stub"], expose: [] });
  });

  test("R4-ANT-1 camelCase tool identifiers select directly", async () => {
    const h = harness({ userMcp: noCatalog });
    expect((await h.select("use getDesign", [server("figma-stub", [{ name: "getDesign" }])]))?.connect).toEqual(["figma-stub"]);
  });

  test("R5-ANT-1 camelCase prose collisions require exact identifier casing", async () => {
    const h = harness({ userMcp: noCatalog });
    const tools = [server("account-stub", [{ name: "logIn" }])];
    expect((await h.select("login is broken", tools))!.connect).toEqual([]);
    expect((await h.select("use logIn", tools))!.connect).toEqual(["account-stub"]);
  });

  test("R4-ANT-2 smart quotes explicitly name single-word tools", async () => {
    const h = harness({ userMcp: noCatalog });
    for (const prompt of ["use “find”", "use ‘find’"]) {
      expect((await h.select(prompt, [server("docs-stub", [{ name: "find" }])]))?.connect).toEqual(["docs-stub"]);
    }
  });

  test("R1-ANT-1 generic verbs are not explicit tool requests", async () => {
    const h = harness({ userMcp: noCatalog });
    const generic = server("docs-stub", [{ name: "search", description: "Search internal docs." }]);
    expect(await h.select("search the logs for the crash", [generic])).toEqual({ connect: [], expose: [] });
    expect((await h.select("use `search`", [generic]))!.connect).toEqual(["docs-stub"]);
  });

  test("R3-ANT-2 ordinary single-word tool names require explicit quoting", async () => {
    const h = harness({ userMcp: noCatalog });
    const generic = server("docs-stub", [{ name: "find", description: "Locate indexed documents." }]);
    expect((await h.select("find the bug", [generic]))!.connect).toEqual([]);
    expect((await h.select("use `find`", [generic]))!.connect).toEqual(["docs-stub"]);
  });

  test("별칭은 정확한 이름이 우선이고 접두 이름은 하나뿐일 때만 따른다", async () => {
    const h = harness({ userMcp: noCatalog });
    const three = [server("github", [{ name: "x" }]), server("github-work", [{ name: "x" }]), server("github-personal", [{ name: "x" }])];
    expect((await h.select("깃허브 이슈 봐줘", three))!.connect).toEqual(["github"]);
    expect((await h.select("깃허브 이슈 봐줘", three.slice(1)))!.connect).toEqual([]);
    const single = harness({ userMcp: { mcpServers: { "microsoft-learn": { enabled: false }, "cloudflare-docs": { enabled: false } } } });
    expect((await single.select("깃허브 이슈 봐줘", three.slice(1, 2)))!.connect).toEqual(["github-work"]);
  });

  test("꺼진 정확한 이름 서버가 있으면 접두 이름 서버로 별칭을 넘기지 않는다", async () => {
    const h = harness({ userMcp: { ...noCatalog, mcpServers: { ...noCatalog.mcpServers, github: { enabled: false } } } });
    expect((await h.select("깃허브 이슈 봐줘", [server("github-work", [{ name: "x" }])]))!.connect).toEqual([]);
  });

  test("명시한 서버만 연결하고 이름이 없는 수동 연결은 노출을 유지한다", async () => {
    const h = harness({ userMcp: noCatalog });
    expect(await h.select("docs-stub 써서 design 수정해줘", [docs], [{ ...figma, selected: false }])).toEqual({ connect: ["docs-stub"], expose: ["figma-stub"] });
  });

  test("R1-ANT-3 pasted code and paths do not request MCP connections", async () => {
    const h = harness({ userMcp: noCatalog });
    for (const prompt of ["fix this ```ts\\nget_design()\\n```", "inspect D:\\src\\figma-stub\\repo\\x.cs", "read https://figma-stub.example/a"]) {
      expect((await h.select(prompt, [figma]))!.connect).toEqual([]);
    }
  });

  test("R1-ANT-4 cancelled selection connects nothing and leaves no notice", async () => {
    const h = harness({ userMcp: noCatalog });
    expect(await h.select("figma-stub 읽어줘", [figma], [], undefined, AbortSignal.abort())).toBeUndefined();
    expect(await h.notice()).toBeUndefined();
  });

  test("연결 문구는 core의 실제 결과로만 만든다: 성공은 연결됨, 실패는 연결 실패와 수동 경로", async () => {
    const h = harness({ userMcp: noCatalog });
    const broken = server("broken-stub");
    expect((await h.select("피그마 시안과 broken-stub 도구", [server("figma", [{ name: "get_design" }]), broken, docs], [], {
      connected: ["figma"],
      failed: [{ name: "broken-stub", error: "spawn failed token=abc123" }],
    }))!.connect).toEqual(["figma", "broken-stub"]);
    const content = (await h.notice())!.content;
    expect(content).toContain("연결됨: `figma`");
    expect(content).toContain("연결 실패: `broken-stub`");
    expect(content).toContain("자동 재시도하지 않음");
    expect(content).toContain("/mcp reconnect broken-stub");
    expect(content).not.toContain("연결됨: `broken-stub`");
    expect(content).not.toContain("abc123");
    expect(await h.notice()).toBeUndefined();
  });

  test("explicit disabled/catalog servers only show manual instructions", async () => {
    const h = harness({ userMcp: { disabledServers: ["db-stub"] } });
    expect((await h.select("db-stub and microsoft-learn", [figma]))!.connect).toEqual([]);
    const content = (await h.notice())!.content;
    expect(content).toContain("/mcp enable db-stub");
    expect(content).toContain("설치 제안(아직 실행 안 함): `microsoft-learn`");
    expect(content).toContain(VERIFIED_CATALOG.find(item => item.name === "microsoft-learn")!.source);
  });

  test("한 번 보여 준 설치 제안은 다음 세션에서 반복하지 않고, 요청에 이름이 있으면 다시 안내한다", async () => {
    const first = harness();
    await first.select("microsoft-learn 공식 문서 확인해줘", []);
    expect((await first.notice())!.content).toContain("설치 제안(아직 실행 안 함): `microsoft-learn`");

    const next = harness({ agentDir: first.agentDir });
    await next.select("WinForms 공식 문서 확인해줘", []);
    expect((await next.notice())?.content ?? "").not.toContain("microsoft-learn");

    await next.select("microsoft-learn 으로 WinForms 문서 찾아줘", []);
    expect((await next.notice())!.content).toContain("설치 제안(아직 실행 안 함): `microsoft-learn`");
  });

  test("선택이 연결한 서버만 이름이 없을 때 숨기고, 사용자가 수동 재연결한 서버는 유지한다", async () => {
    const h = harness({ userMcp: noCatalog });
    const manual = server("manual-stub", [], false);
    expect(await h.select("테스트만 돌려줘", [], [server("figma-stub", [], true), manual])).toEqual({ connect: [], expose: ["manual-stub"] });
    expect((await h.select("figma-stub 계속", [], [{ ...figma, selected: true }, manual]))!.expose).toEqual(["figma-stub", "manual-stub"]);
    // /mcp reconnect(manual) 뒤 core는 selected: false로 보고한다 → 이름이 없어도 노출 유지.
    expect((await h.select("다시 테스트만", [], [server("figma-stub", [], false), manual]))!.expose).toEqual(["figma-stub", "manual-stub"]);
  });

  test("before_agent_start 뒤 늦게 끝난 선택은 연결·안내를 바꾸지 못한다", async () => {
    const h = harness({ userMcp: noCatalog });
    const late = h.select("figma-stub 읽어줘", [figma]);
    expect(await h.notice()).toBeUndefined();
    expect(await late).toBeUndefined();
    expect(await h.notice()).toBeUndefined();
  });

  test("같은 run 안의 steering 재요청은 처리하지 않고 노출을 유지하며, run이 끝난 뒤 새 요청은 다시 처리한다", async () => {
    const h = harness({ userMcp: noCatalog });
    expect((await h.select("figma-stub 시안 읽어줘", [figma, docs]))!.connect).toEqual(["figma-stub"]);
    await h.notice();
    await h.emit("agent_start");
    expect(await h.select("docs-stub도 같이 봐줘", [docs], [figma])).toBeUndefined();
    expect(await h.notice()).toBeUndefined();
    await h.emit("agent_end", { messages: [], willContinue: true });
    expect((await h.select("docs-stub 써서 요약해줘", [docs], [figma]))!.connect).toEqual(["docs-stub"]);
    await h.emit("agent_start");
    await h.emit("session_start");
    expect((await h.select("docs-stub 써서 요약해줘", [docs], [figma]))!.connect).toEqual(["docs-stub"]);
  });
});
