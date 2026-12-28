import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createAssistantMessageEventStream, type AssistantMessage, type Message } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager, Settings } from "@oh-my-pi/pi-coding-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import promptCompact, {
  BLANKET_RAISE_BAN,
  DESIGNATED_WINDOW_RAISE_RULE,
  FIND_FIRST,
  RECALL_USAGE,
  SEARCH_FIRST,
  SKILL_CATALOG_POINTER,
  applyComputerWindowRule,
  applyMainOnly,
  compactSkills,
  isFrontierMakerModel,
  resolveMakerPromptMode,
  loadSwaps,
} from "../prompt-compact";
import { freshCopy, sourceFingerprint, TARGETS } from "../lib/prompt-copies";

type Agent = { kind: "main" | "sub"; name: string; id?: string; parentId?: string };
type Handler = (event: { systemPrompt: string[] }, ctx?: {
  agent: Agent; cwd?: string; model?: { id: string; provider: string }; sessionManager?: Partial<SessionManager>;
}) => { systemPrompt: string[] } | undefined;
const NEW_SESSION: Partial<SessionManager> = { getBranch: () => [] };

// config.yml is private and absent from the public mirror, so catalog tests load the module from a fixture agent dir.
const CATALOG_FIXTURE = "skills:\n  promptCatalog:\n    global:\n      hwpx: Korean HWPX documents.\n    default:\n      web-perf: Web performance audits.\n    projects:\n      cuelo:\n        cuelo-release-deploy: Releasing CUELO.\n";
let fixtureRoot = "";
let registerFixture: typeof promptCompact = promptCompact;

/** Installs the extension into an agent directory of its own, since it reads the files next to itself. */
function installExtension(agentDir: string): string {
  mkdirSync(join(agentDir, "extensions/lib"), { recursive: true });
  for (const file of ["prompt-compact.ts", "lib/prompt-copies.ts", "lib/sent-text.ts", "lib/resumed-head.ts"]) writeFileSync(join(agentDir, "extensions", file), readFileSync(join(import.meta.dir, "..", file)));
  symlinkSync(join(import.meta.dir, "../../../../../node_modules"), join(agentDir, "node_modules"));
  return join(agentDir, "extensions/prompt-compact.ts");
}

beforeAll(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "prompt-catalog-fixture-"));
  const agentRoot = join(import.meta.dir, "../..");
  const extension = installExtension(fixtureRoot);
  mkdirSync(join(fixtureRoot, "prompt-copies"));
  for (const target of TARGETS) for (const file of [target.source, target.copy]) writeFileSync(join(fixtureRoot, file), readFileSync(join(agentRoot, file)));
  writeFileSync(join(fixtureRoot, "config.yml"), CATALOG_FIXTURE);
  mkdirSync(join(fixtureRoot, "cuelo-project"));
  writeFileSync(join(fixtureRoot, "cuelo-project/package.json"), JSON.stringify({ name: "cuelo" }));
  registerFixture = (await import(extension)).default;
});

afterAll(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

function register(load: typeof promptCompact = registerFixture, appendEntry: (name: string, data: unknown) => void = () => {}): Handler {
  let handler!: Handler;
  load({ appendEntry, on: (name: string, fn: Handler) => { if (name === "before_agent_start") handler = fn; } } as never);
  return (event, ctx) => handler(event, ctx && { sessionManager: NEW_SESSION, ...ctx });
}

const SKILLS = "# Skills & Rules\n<skills>\n- adaptive: Android UI adapting\n- hwpx: Reading Korean HWP: 한글, 공문\n- web-perf: Long web performance description\n- cuelo-release-deploy: Long CUELO release description\n</skills>\n";
const SHIPPED_GENERIC = `${SKILLS}<generic-rules>\n# 한국어 전역 규칙\n</generic-rules>`;

describe("prompt-compact", () => {
  test("Maker tier is conservative and explicit switches override auto", () => {
    for (const id of ["claude-opus-5-5", "anthropic/claude-fable-5-2:high", "claude-mythos-preview", "gpt-6-astra", "gpt-6.3-astra"]) {
      expect(isFrontierMakerModel(id)).toBe(true);
      expect(resolveMakerPromptMode(undefined, undefined, id)).toBe("frontier-lean");
      expect(resolveMakerPromptMode("full", "frontier", id)).toBe("full");
      expect(resolveMakerPromptMode(undefined, "full", id)).toBe("full");
    }
    for (const id of [undefined, "claude-sonnet-5", "claude-haiku-4-5", "deepseek-opus-5", "gpt-6.3-terra", "unknown"]) {
      expect(resolveMakerPromptMode("auto", "frontier", id)).toBe("full");
      expect(resolveMakerPromptMode(undefined, "frontier", id)).toBe("frontier-lean");
    }
  });

  test("ab gives about half of the Opus Makers the full contract, fixed per session, and leaves other models on auto", () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `01a29b46-94ba-7727-8b46-${i.toString(16).padStart(12, "0")}`);
    const modes = (id: string, env?: string) => ids.map((session) => resolveMakerPromptMode(env, "ab", id, session));
    const opus = modes("claude-opus-5-6");
    const full = opus.filter((mode) => mode === "full").length;
    expect(full).toBeGreaterThan(400);
    expect(full).toBeLessThan(600);
    expect(modes("anthropic/claude-opus-5-6:high")).toEqual(opus);
    for (const id of ["gpt-6.3-astra", "claude-fable-5-2"]) expect(new Set(modes(id))).toEqual(new Set(["frontier-lean"]));
    expect(new Set(modes("claude-sonnet-5-6"))).toEqual(new Set(["full"]));
    expect(new Set(modes("claude-opus-5-6", "auto"))).toEqual(new Set(["frontier-lean"]));
    expect(resolveMakerPromptMode(undefined, "ab", "claude-opus-5-6")).toBe("frontier-lean");
  });

  test("a running Opus Maker under ab keeps its session's contract on every turn", () => {
    const root = join(import.meta.dir, "../..");
    const source = readFileSync(join(root, "agents/maker.md"), "utf8");
    const role = source.slice(source.indexOf("<!-- omp-global")).trim().replaceAll("\r\n", "\n");
    const event = { systemPrompt: [`⁂ Role\n${role}`] };
    const prior = process.env.CUELO_MAKER_PROMPT_MODE;
    process.env.CUELO_MAKER_PROMPT_MODE = "ab";
    try {
      const seen = new Set<string>();
      for (let i = 0; i < 20; i++) {
        const session = `session-${i}`;
        const expected = resolveMakerPromptMode("ab", undefined, "claude-opus-5-6", session);
        const entries: unknown[] = [];
        const run = register(promptCompact, (_name, data) => entries.push(data))!;
        const ctx = { agent: { kind: "sub" as const, name: "maker", id: "One", parentId: "Main" },
          model: { id: "claude-opus-5-6", provider: "anthropic" }, sessionManager: { getSessionId: () => session } };
        for (let turn = 0; turn < 3; turn++) expect(run(event, ctx)!.systemPrompt[0]!.includes(role)).toBe(expected === "full");
        expect(entries).toEqual([expect.objectContaining({ mode: expected, modelId: "claude-opus-5-6" })]);
        seen.add(expected);
      }
      expect(seen).toEqual(new Set(["full", "frontier-lean"]));
    } finally {
      if (prior === undefined) delete process.env.CUELO_MAKER_PROMPT_MODE;
      else process.env.CUELO_MAKER_PROMPT_MODE = prior;
    }
  });

  test("shipped Maker copy matches the generator and replaces only the exact SDK role, recording actual mode", () => {
    const root = join(import.meta.dir, "../..");
    const source = readFileSync(join(root, "agents/maker.md"), "utf8");
    const copy = readFileSync(join(root, "prompt-copies/maker-frontier.md"), "utf8");
    const lean = freshCopy(source, copy)!;
    expect(lean).toBeTruthy();
    expect(Buffer.byteLength(copy)).toBeLessThan(Buffer.byteLength(source) * 0.3);
    const role = source.slice(source.indexOf("<!-- omp-global")).trim().replaceAll("\r\n", "\n");
    const suffix = "\n\n⁂ Context\nKeep this\n⁂ Coop\nKeep that";
    const event = { systemPrompt: ["other", `⁂ Role\n${role}${suffix}`] };
    const agent = { kind: "sub" as const, name: "maker", id: "One", parentId: "Main" };
    const ctx = { agent, model: { id: "claude-opus-5-5", provider: "anthropic" }, sessionManager: { ...NEW_SESSION, getSessionId: () => "child" } };
    const entries: unknown[] = [];
    const observe = (name: string, data: unknown) => { if (name === "maker-prompt-mode") entries.push([name, data]); };
    const run = register(promptCompact, observe)!;
    const prior = process.env.CUELO_MAKER_PROMPT_MODE;
    try {
      process.env.CUELO_MAKER_PROMPT_MODE = "auto";
      for (const other of [{ kind: "main", name: "maker" }, { kind: "sub", name: "phone-operator" }] as const) {
        expect(run(event, { ...ctx, agent: other })).toEqual(event);
      }
      expect(entries).toEqual([]);
      for (let i = 0; i < 2; i++) expect(run(event, ctx)?.systemPrompt).toEqual(["other", `⁂ Role\n${lean}${suffix}`]);
      expect(entries).toEqual([["maker-prompt-mode", { mode: "frontier-lean", modelId: ctx.model.id, provider: "anthropic", agentId: "One", parentAgentId: "Main" }]]);
      const changed = { systemPrompt: [event.systemPrompt[1]!.replace("Maker Contract", "Updated Contract")] };
      expect(run(changed, ctx)).toEqual(changed);
      expect(entries.at(-1)).toEqual(["maker-prompt-mode", expect.objectContaining({ mode: "full" })]);
      const extended = { systemPrompt: [`⁂ Role\n${role} Additional role requirement.${suffix}`] };
      expect(run(extended, ctx)).toEqual(extended);
      expect(run(event, { ...ctx, model: { ...ctx.model, id: "claude-sonnet-5" } })).toEqual(event);
      process.env.CUELO_MAKER_PROMPT_MODE = "frontier";
      expect(register(registerFixture, observe)!(event, ctx)).toEqual(event);
      expect(entries.at(-1)).toEqual(["maker-prompt-mode", expect.objectContaining({ mode: "full" })]);
      expect(freshCopy(source + "drift", copy)).toBeUndefined();
    } finally {
      if (prior === undefined) delete process.env.CUELO_MAKER_PROMPT_MODE;
      else process.env.CUELO_MAKER_PROMPT_MODE = prior;
    }
  });

  test("both shipped English copies have current source fingerprints", () => {
    const root = join(import.meta.dir, "../..");
    for (const target of TARGETS) {
      expect(freshCopy(readFileSync(join(root, target.source), "utf8"), readFileSync(join(root, target.copy), "utf8"))).toBeDefined();
    }
  });

  test("the copy targets load where no package is installed, as the publish workflow loads them", async () => {
    const bare = mkdtempSync(join(tmpdir(), "prompt-copies-"));
    try {
      const file = join(bare, "prompt-copies.ts");
      writeFileSync(file, readFileSync(join(import.meta.dir, "../lib/prompt-copies.ts")));
      const copies = await import(file) as typeof import("../lib/prompt-copies");
      expect(copies.TARGETS.map((target) => target.copy)).toEqual(TARGETS.map((target) => target.copy));
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });

  test("shipped English copies replace the Korean rule bodies and leave other blocks untouched", () => {
    const handler = register(promptCompact);
    // A stale copy must not replace the canonical Korean source.
    expect(handler).toBeDefined();
    const agents = TARGETS[0]!;
    const rules = TARGETS[1]!;
    const system = [
      `<repo-rules>\n${agents.open}\n# 한국어 원문\n</file>\n<file path="C:\\repo\\AGENTS.md">\n프로젝트 규칙\n</file>\n</repo-rules>`,
      `<generic-rules>\n# 한국어 전역 규칙\n</generic-rules>\n<domain-rules>유지</domain-rules>`,
      "<other-block>음성</other-block>",
    ];
    const out = handler!({ systemPrompt: system })!.systemPrompt;
    expect(out[0]).toContain("# Global Agent Instructions");
    expect(out[0]).not.toContain("# 한국어 원문");
    expect(out[0]).toContain("프로젝트 규칙");
    expect(out[1]).toContain("# Global Rules");
    expect(out[1]).not.toContain("# 한국어 전역 규칙");
    expect(out[1]).toContain("<domain-rules>유지</domain-rules>");
    expect(out[1]).toContain(rules.close);
    expect(out[2]).toBe(system[2]);
  });

  test("rendered rules ask only for the kept safety lines and let installs and local settings proceed", () => {
    const handler = register(promptCompact);
    const out = handler!({ systemPrompt: ["<generic-rules>\n# 한국어 전역 규칙\n</generic-rules>"] })!.systemPrompt[0]!;
    expect(out).toContain("Never send secrets, API keys or personal data to a public repository or outside.");
    for (const kept of ["real charges or payment", "irreversible bulk deletion of the user's original data or repositories", "restarting `cuelo-30141` while other sessions run"]) {
      expect(out).toContain(kept);
    }
    expect(out).toContain("silence is not approval");
    expect(out).toContain("without asking (tool and package installs, MCP/skill/plugin setup, local permissions, services, network settings)");
  });

  test("the installed core's find-first line becomes local search first", () => {
    const template = readFileSync(join(import.meta.dir, "../../../../../node_modules/@oh-my-pi/pi-coding-agent/src/prompts/system/system-prompt.md"), "utf8");
    const line = template.split("\n").find((text) => text.includes("Unknown behavior/location"))!.replaceAll("{{toolRefs.find}}", "find");
    expect(register(promptCompact)!({ systemPrompt: [`before\n${line}\nafter`] })!.systemPrompt).toEqual([`before\n${SEARCH_FIRST}\nafter`]);
  });

  test("the global local-search rule replaces rather than duplicates the core instruction", () => {
    const prompt = register(promptCompact)!({ systemPrompt: [FIND_FIRST, SHIPPED_GENERIC] })!.systemPrompt.join("\n");
    expect(prompt).toContain("Locate code with local search first");
    expect(prompt).not.toContain(FIND_FIRST);
    expect(prompt).not.toContain(SEARCH_FIRST);
  });

  test("the installed core's memory line shows how to run recall, only where recall is a bash command", () => {
    const memory = readFileSync(join(import.meta.dir, "../../../../../node_modules/@oh-my-pi/pi-coding-agent/src/prompts/system/mnemopi-instructions.md"), "utf8");
    const commands = "## More commands (help on demand)\n- `retain`\n- `recall`\n- `reflect`\n";
    expect(register(promptCompact)!({ systemPrompt: [commands, memory] })!.systemPrompt[1]).toContain(RECALL_USAGE);
    for (const other of ["no commands", "## Disabled tools\n- `recall`\n", "## More commands (help on demand)\n- `retain`\n\nOther\n- `recall`\n"]) {
      expect(register(promptCompact)!({ systemPrompt: [other, memory] })!.systemPrompt[1]).toBe(memory);
    }
  });

  test("rendered fork computer-use block replaces only the blanket raise ban", async () => {
    const candidates = [
      process.env.OMP_CORE_PATCH_TARGET,
      join(import.meta.dir, "../../../../../node_modules/@oh-my-pi/pi-coding-agent"),
    ].filter((root): root is string => Boolean(root));
    const coreRoot = candidates.find(root => existsSync(join(root, "src/prompts/system/computer-use.md")));
    if (!coreRoot) throw new Error("fork pi-coding-agent computer-use.md is required for the rendered prompt test");
    const template = readFileSync(join(coreRoot, "src/prompts/system/computer-use.md"), "utf8");
    expect(template).toContain(BLANKET_RAISE_BAN);
    const prompt = await import(join(dirname(coreRoot), "pi-utils/src/prompt.ts"));
    const handler = register(promptCompact)!;
    for (const ompTakeover of [false, true]) {
      const block = prompt.render(template, { ompTakeover, act: true });
      const out = handler({ systemPrompt: [block] })!.systemPrompt[0]!;
      expect(out).toBe(block.replace(BLANKET_RAISE_BAN, () => DESIGNATED_WINDOW_RAISE_RULE));
      expect(out).not.toContain(BLANKET_RAISE_BAN);
      expect(out).toContain("except a user-designated task window in a session where the user requested the work");
      expect(out).toContain("xdotool windowactivate");
      expect(out).toContain("restore the previous window and pointer");
      expect(out).toContain("Explicit `refuse` still forbids takeover/raise/acquire");
      expect(out).toContain("`UserIntervened` and hard safety gates are never overridden");
      // Unrelated prompt text and every existing refusal/intervention/safety gate stay byte for byte.
      expect(out).toContain("After `UserIntervened`, keep the user's edits and re-read the window.");
      expect(out).toContain("refuse sent NOTHING, forbids takeover/raise/acquire: use relay/AX or hand off");
      expect(out).toContain("Confirm immediately before external side effects unless user explicitly authorized exact action.");
      expect(out).toContain("Provider safety checks MUST receive explicit interactive approval; fail closed otherwise.");
      // Re-running the transform is idempotent.
      expect(handler({ systemPrompt: [out] })!.systemPrompt[0]).toBe(out);
    }
    const unrelated = `# Other section\n${BLANKET_RAISE_BAN}\n`;
    expect(applyComputerWindowRule(unrelated)).toBe(unrelated);
    expect(handler({ systemPrompt: [unrelated] })!.systemPrompt[0]).toBe(unrelated);
    const headingSubstring = `# Computer Use Examples\n${BLANKET_RAISE_BAN}\n`;
    expect(applyComputerWindowRule(headingSubstring)).toBe(headingSubstring);
    expect(handler({ systemPrompt: [headingSubstring] })!.systemPrompt[0]).toBe(headingSubstring);
  });

  test("a copy made from an older source is not used", () => {
    const dir = mkdtempSync(join(tmpdir(), "prompt-compact-"));
    try {
      mkdirSync(join(dir, "prompt-copies"));
      const target = { source: "RULES.md", copy: "prompt-copies/RULES.en.md", open: "<generic-rules>", close: "</generic-rules>" };
      writeFileSync(join(dir, "RULES.md"), "원문 v1");
      writeFileSync(join(dir, target.copy), `<!-- source-fingerprint: ${sourceFingerprint("원문 v1")} -->\nEnglish v1\n`);
      expect(loadSwaps(dir, [target]).map((swap) => swap.body)).toEqual(["English v1"]);
      writeFileSync(join(dir, "RULES.md"), "원문 v2");
      expect(loadSwaps(dir, [target])).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("every role gets short skill triggers while only Maker loses main-only instructions", () => {
    const handler = register()!;
    const cwd = join(fixtureRoot, "cuelo-project");
    const maker = handler({ systemPrompt: [SHIPPED_GENERIC] }, { agent: { kind: "sub", name: "maker" }, cwd })!.systemPrompt[0]!;
    const main = handler({ systemPrompt: [SHIPPED_GENERIC] }, { agent: { kind: "main", name: "main" }, cwd })!.systemPrompt[0]!;
    const advisor = handler({ systemPrompt: [SHIPPED_GENERIC] }, { agent: { kind: "sub", name: "advisor" }, cwd })!.systemPrompt[0]!;
    for (const text of [main, maker, advisor]) {
      expect(text).toContain(SKILL_CATALOG_POINTER);
      expect(text).toContain("- hwpx:");
      expect(text).toContain("- cuelo-release-deploy:");
      expect(text).not.toContain("- adaptive:");
      expect(text).not.toContain("Long CUELO release description");
      expect(text).not.toContain("main-only");
    }
    expect(advisor).toBe(main);
    expect(maker.length).toBeLessThan(main.length);
    expect(maker).toContain("# Global Rules");
    expect(main).toContain("# Global Rules");
  });

  test("reading the advertised catalog address in a real session returns the skills the prompt left out", async () => {
    const root = mkdtempSync(join(tmpdir(), "prompt-catalog-session-"));
    const auth = await AuthStorage.create(join(root, "agent.db"));
    try {
      const registry = new ModelRegistry(auth, join(root, "models.yml"));
      registry.registerProvider("catalog-test", {
        api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "local",
        models: [{ id: "m", name: "m", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1024 }],
      });
      const model = registry.find("catalog-test", "m")!;
      const skill = (name: string, description: string) => ({ name, description, filePath: join(root, name, "SKILL.md"), baseDir: join(root, name), source: "test" });
      const { session } = await createAgentSession({
        cwd: root, agentDir: root, model, modelRegistry: registry, sessionManager: SessionManager.inMemory(root),
        settings: Settings.isolated({ "compaction.enabled": false }), disableExtensionDiscovery: true,
        preloadedExtensionPaths: [join(fixtureRoot, "extensions/prompt-compact.ts")], bindProcessState: false,
        enableMCP: false, enableLsp: false, skipPythonPreflight: true, rules: [], contextFiles: [], toolNames: ["read"],
        skills: [skill("hwpx", "Reading Korean HWP"), skill("adaptive", `Android UI: ${"가".repeat(300)}`), skill("docx", "Word documents")],
      });
      const fail = (error: unknown) => { throw error; };
      await initializeExtensions(session, { reportSendError: (_action, error) => fail(error), reportRuntimeError: fail });
      const results = new Map<string, { text: string; isError: boolean }>();
      let requests = 0;
      session.agent.streamFn = ((_model: unknown, context: { messages: Message[] }) => {
        for (const message of context.messages) if (message.role === "toolResult") {
          results.set(message.toolCallId, { text: message.content.map((part) => part.type === "text" ? part.text : "").join(""), isError: message.isError });
        }
        const first = requests++ === 0;
        const call = (id: string, path: string) => ({ type: "toolCall" as const, id, name: "read", arguments: { path, i: "Reading" } });
        const message: AssistantMessage = {
          role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: first ? "toolUse" : "stop",
          content: first ? [call("catalog", "skill://__catalog__"), call("typo", "skill://adaptve")] : [{ type: "text", text: "done" }],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => { stream.push({ type: "done", reason: first ? "toolUse" : "stop", message }); stream.end(); });
        return stream;
      }) as never;
      try { await session.prompt("Which skill fits?"); } finally { await session.dispose(); }
      const catalog = results.get("catalog")!;
      expect(catalog.isError).toBe(false);
      expect(catalog.text).toContain("- docx: Word documents");
      expect(catalog.text).toMatch(/^- adaptive: Android UI: 가+…$/m);
      expect(catalog.text).not.toContain("- hwpx:");
      expect(results.get("typo")).toMatchObject({ isError: true, text: expect.stringContaining("Unknown skill: adaptve") });
    } finally {
      auth.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("the catalog covers every compacted block, ignores bullets outside the skills list and keeps other failures", () => {
    type Result = { content: Array<{ type: string; text: string }>; isError: boolean } | undefined;
    const handlers: Record<string, (event: unknown, ctx?: unknown) => unknown> = {};
    registerFixture({ appendEntry: () => {}, on: (name: string, fn: never) => { handlers[name] = fn; } } as never);
    const read = (text: string, path = "skill://__catalog__") =>
      handlers.tool_result!({ toolName: "read", input: { path }, isError: true, content: [{ type: "text", text }] }) as Result;
    const missing = "Unknown skill: __catalog__\nAvailable: hwpx";
    const start = (...systemPrompt: string[]) => handlers.before_agent_start!({ systemPrompt }, { agent: { kind: "main", name: "main" }, cwd: fixtureRoot, sessionManager: NEW_SESSION });
    start("Formats:\n- docx: Word format\n<skills>\n- hwpx: H\n- docx: Create documents\n</skills>", "<skills>\n- web-perf: W\n- adaptive: A\n</skills>");
    expect(read(missing)?.content[0]!.text.split("\n").slice(1)).toEqual(["- docx: Create documents", "- adaptive: A"]);
    expect(read("Permission denied")).toBeUndefined();
    expect(read("Unknown skill: nope\nAvailable: hwpx", "skill://nope")).toBeUndefined();
    start("<skills>\n- hwpx: H\n</skills>");
    expect(read(missing)).toMatchObject({ isError: false, content: [{ text: expect.stringMatching(/\n\(none\)$/) }] });
    // An uncompacted prompt does not advertise the catalog, so the core's own failure stands.
    start("<skills>\n- unmapped: U\n</skills>");
    expect(read(missing)).toBeUndefined();
  });

  test("a release that rewords the rules leaves a running conversation's prompt alone until its cache is cold", () => {
    const copy = join(fixtureRoot, "prompt-copies/RULES.en.md");
    const shipped = readFileSync(copy, "utf8");
    const model = getBundledModel("anthropic", "claude-opus-5-6");
    const manager = SessionManager.inMemory(fixtureRoot);
    const turn = (repliedAt: number) => {
      const run = register(registerFixture, (name, data) => { manager.appendCustomEntry(name, data); });
      const { systemPrompt } = run({ systemPrompt: [SHIPPED_GENERIC] }, { agent: { kind: "main", name: "main" }, cwd: fixtureRoot, model, sessionManager: manager })!;
      manager.appendMessage({ role: "user", content: "fixture", timestamp: repliedAt });
      manager.appendMessage({
        role: "assistant", content: [{ type: "text", text: "ok" }], api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp: repliedAt,
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 9000, totalTokens: 9002, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      });
      return systemPrompt;
    };
    try {
      const first = turn(Date.now());
      writeFileSync(copy, `${shipped.trimEnd()}\n- A rule of the next release.\n`);
      expect(turn(Date.now() - 2 * 3_600_000)).toEqual(first);
      expect(turn(Date.now())[0]).toContain("- A rule of the next release.");
    } finally {
      writeFileSync(copy, shipped);
    }
  });

  test("main-only markers vanish for Main and take their span for a Maker", () => {
    const body = "- keep A\n<!-- main-only -->\n  - main B\n<!-- /main-only -->\n- keep C\n";
    expect(applyMainOnly(body, false)).toBe("- keep A\n  - main B\n- keep C\n");
    expect(applyMainOnly(body, true)).toBe("- keep A\n- keep C\n");
  });

  test("worktrees and nested packages inherit mapped identity; unrelated cwd uses global and safe defaults", () => {
    const root = mkdtempSync(join(tmpdir(), "prompt-catalog-"));
    try {
      const worktree = join(root, "worktrees/wt-feature");
      const nested = join(worktree, "src/nested");
      const unrelated = join(root, "other");
      mkdirSync(nested, { recursive: true });
      mkdirSync(unrelated);
      writeFileSync(join(worktree, "package.json"), JSON.stringify({ name: "cuelo" }));
      writeFileSync(join(unrelated, "package.json"), JSON.stringify({ name: "unmapped-project" }));
      const handler = register()!;
      // Registered-hook seam, also reused for parent mapping and cwd changes.
      const render = (cwd: string) => handler({ systemPrompt: [SKILLS] }, { agent: { kind: "main", name: "main" }, cwd })!.systemPrompt[0]!;
      for (const cwd of [worktree, nested]) {
        expect(render(cwd)).toContain("- cuelo-release-deploy:");
        expect(render(cwd)).toContain("- hwpx:");
      }
      for (const [index, name] of ["sub-package", undefined].entries()) {
        const packageCwd = join(nested, `package-${index}`);
        mkdirSync(packageCwd);
        writeFileSync(join(packageCwd, "package.json"), JSON.stringify({ name, type: "module" }));
        expect(render(packageCwd)).toContain("- cuelo-release-deploy:");
      }
      for (const cwd of [unrelated, root]) {
        const text = render(cwd);
        expect(text).toContain("- hwpx:");
        expect(text).toContain("- web-perf:");
        expect(text).not.toContain("- cuelo-release-deploy:");
        expect(text).toContain("skill://__catalog__");
      }
      for (const name of ["constructor", "toString", "valueOf"]) {
        writeFileSync(join(unrelated, "package.json"), JSON.stringify({ name }));
        expect(render(unrelated)).toContain("- web-perf:");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("BOM package identity is accepted and an initially malformed file can recover in the same session", () => {
    const root = mkdtempSync(join(tmpdir(), "prompt-catalog-bom-"));
    try {
      const handler = register()!;
      const file = join(root, "package.json");
      writeFileSync(file, "\uFEFF" + JSON.stringify({ name: "cuelo" }));
      expect(handler({ systemPrompt: [SKILLS] }, { agent: { kind: "main", name: "main" }, cwd: root })!.systemPrompt[0]).toContain("- cuelo-release-deploy:");
      writeFileSync(file, JSON.stringify({ name: "unmapped-root" }));
      const malformed = join(root, "new-repo");
      mkdirSync(malformed);
      writeFileSync(join(malformed, "package.json"), "{");
      // No mapped ancestor outside this fixture should be required for recovery.
      const recoveryHandler = register()!;
      recoveryHandler({ systemPrompt: [SKILLS] }, { agent: { kind: "main", name: "main" }, cwd: malformed });
      writeFileSync(join(malformed, "package.json"), JSON.stringify({ name: "cuelo" }));
      expect(recoveryHandler({ systemPrompt: [SKILLS] }, { agent: { kind: "main", name: "main" }, cwd: malformed })!.systemPrompt[0]).toContain("- cuelo-release-deploy:");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("display compaction preserves surrounding blocks and triggers without altering the input catalog", () => {
    const before = `prefix\n${SKILLS}suffix`;
    const triggers = { hwpx: "Korean HWPX documents." };
    const after = compactSkills(before, triggers);
    expect(after).toStartWith("prefix\n");
    expect(after).toEndWith("suffix");
    expect(after).toContain("- hwpx: Korean HWPX documents.");
    expect(after).not.toContain("- adaptive:");
    expect(before).toContain("- adaptive:");
    expect(compactSkills(before)).toBe(before);
    expect(compactSkills(before, { absent: "Missing skill." })).toBe(before);
    expect(compactSkills("<skills>\n- constructor: Unmapped skill\n- hwpx: HWPX\n</skills>", triggers)).not.toContain("- constructor:");
  });

  test("missing or invalid catalog configuration warns once and preserves the complete skill list", async () => {
    const root = mkdtempSync(join(tmpdir(), "prompt-catalog-config-"));
    const originalWarn = console.warn;
    const notices: string[] = [];
    console.warn = (message: unknown) => { notices.push(String(message)); };
    try {
      for (const [index, config] of [undefined, "skills: {}", "skills: [invalid"].entries()) {
        const agent = join(root, `agent-${index}`);
        const extension = installExtension(agent);
        if (config !== undefined) writeFileSync(join(agent, "config.yml"), config);
        // Runtime-generated module location exercises import.meta.dir config loading.
        const { default: registerFixture } = await import(extension);
        let handler: Handler | undefined;
        registerFixture({ on: (_name: string, fn: Handler) => { handler = fn; } } as never);
        expect(handler!({ systemPrompt: [SKILLS] }, { agent: { kind: "sub", name: "maker" } })!.systemPrompt[0]).toBe(SKILLS);
      }
      expect(notices).toHaveLength(3);
      expect(notices.every((notice) => notice.includes("retaining the complete skill list"))).toBe(true);
    } finally {
      console.warn = originalWarn;
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a skills block without parsable entries is left alone", () => {
    expect(compactSkills("<skills>\nfree text\n</skills>", { hwpx: "HWPX" })).toBe("<skills>\nfree text\n</skills>");
    expect(compactSkills("no skills here", { hwpx: "HWPX" })).toBe("no skills here");
  });
});
