import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadExtensionFromFactory, loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { loadLegacyPiModule } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import policy from "../../rules/harness-policy.json";
import { expensiveMakerOverflow, registerMakerRouting } from "../lib/maker-routing";

const effortRange = Symbol.for("cuelo.makerEffort");
const sonnet = "anthropic/test-sonnet";
const opus = "anthropic/test-routine-opus";
const sol = "openai-codex/test-sol";
const registryModel = { thinking: { efforts: ["low", "medium", "high", "xhigh"] } };

function harness(registry = { find: (_provider: string, _id: string) => registryModel as typeof registryModel | undefined, refreshDiscoverableProviders: async (_providers: string[], _mode: string) => {} }, roles: Record<string, string> = { implOpus: `${opus}:high`, implSonnet: `${sonnet}:auto` }) {
  const routing = registerMakerRouting({
    settings: async () => ({ getModelRoles: () => ({ implDeepSeekFlash: "deepseek/deepseek-v4-flash:high", implTerra: "openai-codex/test-terra:auto", implAstra: "openai-codex/test-astra:auto", ...roles, implSol: `${sol}:auto`, makerHardUiOpus: "anthropic/test-opus:high", makerHardCodeOpus: "anthropic/test-opus-code:high" }) }),
    owners: () => [],
  });
  const ctx = { sessionManager: { getSessionId: () => "dispatch-test" }, modelRegistry: registry } as never;
  return { routing, beforeTask: (input: Record<string, unknown>, id: string) => routing.beforeTask(input, ctx, id) };
}

function item(name: string, path: string, model = `${sonnet}:auto`) {
  return { name, model, solutionSpace: "Use the existing path and checks.", task: `TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Export\nOWNED_PATHS: ${path}\n\nImplement export.` };
}

describe("task candidate and reservation admission", () => {
  test("omitted model uses the configured Sonnet role but an invalid selector is never substituted", async () => {
    const h = harness();
    const omitted = { ...item("Default", "default.ts"), model: undefined };
    const result = await h.beforeTask({ tasks: [omitted, item("Light", "guide.md", "LIGHT_SONNET"), item("Explorer", "x.md", policy.routing.swarmDefault.tiers.explorer)] }, "default");
    expect(result?.input?.tasks).toMatchObject([{ model: `${sonnet}:auto` }, { model: `${sonnet}:low` }, { model: `${sonnet}:low` }]);
    const light = (result?.input?.tasks as Record<string, unknown>[])[1]!;
    expect(Reflect.has(light, effortRange)).toBe(false);
    const limited = harness({ find: () => ({ thinking: { efforts: ["medium", "high"] } }), refreshDiscoverableProviders: async () => {} });
    expect((await limited.beforeTask(item("Small", "s.ts", "LIGHT_ASTRA"), "small"))?.input?.model).toBe("openai-codex/test-astra:medium");
    const unsupported = harness({ find: () => ({ thinking: { efforts: ["high"] } }), refreshDiscoverableProviders: async () => {} });
    expect(await unsupported.beforeTask(item("Unsupported", "x.ts", "LIGHT_ASTRA"), "bad")).toMatchObject({ block: true });
    expect(await h.beforeTask(item("Invalid", "bad.ts", ""), "bad")).toMatchObject({ block: true });
  });

  test("code tiers pin Opus and Astra effort while routine and complex UI use separate roles", async () => {
    const { tiers } = policy.routing.swarmDefault;
    const profiles = [tiers.coupledImplementation, tiers.heavy, tiers.redesign, tiers.routineUi, tiers.interactionHeavyUi, tiers.largeVisualUi];
    const tasks = profiles.map((profile, i) => item(`Maker${i}`, `${i}.ts`, profile));
    const result = await harness().beforeTask({ tasks }, "tiers");
    expect(result?.input?.tasks).toMatchObject([
      { model: "anthropic/test-opus-code:high" }, { model: "openai-codex/test-astra:high" },
      { model: "openai-codex/test-astra:high" }, { model: `${sonnet}:auto` },
      { model: "anthropic/test-opus:high" }, { model: "anthropic/test-opus:high" },
    ]);
    const limited = harness({ find: () => ({ thinking: { efforts: ["medium"] } }), refreshDiscoverableProviders: async () => {} });
    expect(await limited.beforeTask(item("Redesign", "main.ts", tiers.redesign), "limited")).toMatchObject({ block: true });
  });

  test("exact profile IDs preserve the selected effort range for slots sharing one model", async () => {
    const h = harness();
    const { task, ...spec } = item("Hard", "hard.ts", "NORMAL_ASTRA");
    const steps = [task, " \r\nVerify without changing ownership.  "];
    const hard = { ...spec, steps, effort: "high" };
    const normal = item("Normal", "normal.ts", "HARD_CODE_ASTRA");
    const set = await h.beforeTask({ tasks: [hard, normal] }, "profiles");
    const tasks = set?.input?.tasks as Record<string, unknown>[];
    expect(tasks[0]).toMatchObject({ model: "openai-codex/test-astra:auto", steps });
    expect(tasks[0]).not.toHaveProperty("task");
    expect(tasks[0]).not.toHaveProperty("effort");
    expect(Reflect.get(tasks[0]!, effortRange)).toEqual({ start: "high", max: "xhigh" });
    expect(tasks[1]).toMatchObject({ model: "openai-codex/test-astra:high" });
    expect(Reflect.has(tasks[1]!, effortRange)).toBe(false);
    expect(hard).toMatchObject({ model: "NORMAL_ASTRA", effort: "high" });
    expect(await h.beforeTask(item("Unknown", "other.ts", "HARD_UNKNOWN_SOL"), "unknown")).toMatchObject({ block: true });
  });

  test("a model with an explicit effort picks the fixed profile pinned to it instead of the first profile", async () => {
    const h = harness();
    const tasks = [
      item("Light", "l.ts", "deepseek/deepseek-v4-flash:low"), item("Normal", "n.ts", "deepseek/deepseek-v4-flash:high"),
      item("Coupled", "c.ts", "openai-codex/test-astra:medium"), item("Hard", "h.ts", "@implAstra:high"),
      item("Redesign", "r.ts", "REDESIGN_ASTRA"),
    ];
    const result = await h.beforeTask({ tasks }, "fixed");
    expect(result?.input?.tasks).toMatchObject([
      { model: "deepseek/deepseek-v4-flash:low" }, { model: "deepseek/deepseek-v4-flash:high" },
      { model: "openai-codex/test-astra:medium" }, { model: "openai-codex/test-astra:high" }, { model: "openai-codex/test-astra:high" },
    ]);
    // Matching efforts are not corrections, so no notice is queued.
    expect(h.routing.takeDroppedEfforts("fixed")).toEqual([]);
    // No fixed low Astra profile exists: the first Astra profile pins medium and the notice names the real effort.
    await h.beforeTask(item("Low", "x.ts", "openai-codex/test-astra:low"), "low");
    expect(h.routing.takeDroppedEfforts("low")).toEqual(["'Low' low→:medium"]);
    // An explicit :auto corrected to a fixed effort is reported too, so a mixed batch is never described as all :auto.
    await h.beforeTask({ tasks: [item("A", "a.ts", `${sonnet}:high`), item("B", "b.ts", "openai-codex/test-astra:auto")] }, "mixed");
    expect(h.routing.takeDroppedEfforts("mixed")).toEqual(["'A' high→:auto", "'B' auto→:medium"]);
  });

  test("the default falls back to Sol only without a Sonnet role and never replaces explicit Opus", async () => {
    const omitted = { ...item("Default", "default.ts"), model: undefined };
    const legacy = harness(undefined, { implSonnet: sonnet + ":auto" });
    expect((await legacy.beforeTask(omitted, "legacy"))?.input?.model).toBe(sonnet + ":auto");
    expect((await harness(undefined, { implOpus: `${opus}:high` }).beforeTask(omitted, "old"))?.input?.model).toBe(sol + ":high");
    expect(await legacy.beforeTask(item("Explicit", "other.ts", "NORMAL_OPUS"), "explicit")).toMatchObject({ block: true });
  });

  test("the omitted-model default stays NORMAL_SONNET although LIGHT_DEEPSEEK comes first in the profile list", async () => {
    const order = Object.keys(policy.routing.modelSelection.profiles);
    expect(order.slice(0, 3)).toEqual(["LIGHT_DEEPSEEK", "LIGHT_TERRA", "NORMAL_DEEPSEEK"]);
    expect(order.indexOf("NORMAL_SONNET")).toBeLessThan(order.indexOf("LIGHT_SONNET"));
    expect(policy.routing.swarmDefault.tiers.medium).toBe("NORMAL_SONNET");
    const h = harness();
    const tasks = [{ ...item("Omitted", "o.ts"), model: undefined }, item("Role", "r.ts", "@implSonnet"), item("Bare", "b.ts", sonnet), item("Light", "l.ts", "LIGHT_SONNET"), item("Legacy", "g.ts", "LIGHT_DEEPSEEK"), item("Opus", "p.ts", "NORMAL_OPUS")];
    const result = await h.beforeTask({ tasks }, "default-order");
    expect(result?.input?.tasks).toMatchObject([
      { model: `${sonnet}:auto` }, { model: `${sonnet}:auto` }, { model: `${sonnet}:auto` },
      { model: `${sonnet}:low` }, { model: "deepseek/deepseek-v4-flash:low" }, { model: `${opus}:auto` },
    ]);
    // Ordinary Opus work starts at medium and may rise to high, never xhigh.
    expect(Reflect.get((result?.input?.tasks as object[])[5]!, effortRange)).toEqual({ start: "medium", max: "high" });
  });

  test("an explicit effort dropped for :auto is reported once for the spawn notice; role selectors are not", async () => {
    const h = harness();
    await h.beforeTask({ tasks: [item("Pinned", "p.ts", `${sonnet}:high`), item("Role", "r.ts", "@implSonnet")] }, "pinned");
    expect(h.routing.takeDroppedEfforts("pinned")).toEqual(["'Pinned' high→:auto"]);
    expect(h.routing.takeDroppedEfforts("pinned")).toEqual([]);
    await h.beforeTask({ ...item("Field", "f.ts"), effort: "xhigh" }, "field");
    h.routing.releaseCall("field");
    expect(h.routing.takeDroppedEfforts("field")).toEqual([]);
  });

  test("same checkout directory collisions reserve atomically across concurrent calls; isolated work is separate", async () => {
    const h = harness();
    const left = item("Left", "src/");
    const right = item("Right", "./SRC/export.ts");
    const results = await Promise.all([h.beforeTask(left, "left"), h.beforeTask(right, "right")]);
    expect(results.filter((result) => result?.block)).toHaveLength(1);
    expect(await h.beforeTask({ ...right, isolated: "capture" }, "capture")).toBeUndefined();
    expect(await h.beforeTask({ isolated: true, tasks: [{ ...right, isolated: false }] }, "shared")).toMatchObject({ block: true });
  });

  test("an overlap caused by prose in OWNED_PATHS says so; a real path overlap does not", async () => {
    const prose = await harness().beforeTask({ tasks: [item("A", "a.ts (시험, 관련 문서 포함)"), item("B", "b.ts (화면, 관련 문서 포함)")] }, "prose");
    expect(prose).toMatchObject({ block: true, reason: expect.stringContaining("설명으로 보이는 항목이 있습니다: '관련 문서 포함)'") });
    const real = await harness().beforeTask({ tasks: [item("A", "src/"), item("B", "src/b.ts")] }, "real");
    expect(real).toMatchObject({ block: true, reason: expect.not.stringContaining("설명으로 보이는") });
    const h = harness();
    await h.beforeTask(item("Held", "관련 문서"), "held");
    expect(await h.beforeTask(item("Next", "관련 문서"), "next")).toMatchObject({ block: true, reason: expect.stringContaining("'관련 문서'") });
  });

  test("missing, blank and non-string solutionSpace reject the batch without reserving its valid sibling", async () => {
    const h = harness();
    const good = item("Good", "a.ts");
    for (const solutionSpace of [undefined, "\n  ", 3]) {
      const invalid = { ...item("Invalid", "b.ts"), solutionSpace };
      expect(await h.beforeTask({ tasks: [good, invalid] }, "bad")).toMatchObject({ block: true, reason: expect.stringContaining("solutionSpace") });
    }
    expect(await h.beforeTask(good, "good")).toBeUndefined();
  });

  test("one rejection names every incomplete item and shows the brief template once", async () => {
    const h = harness();
    const tasks = [
      item("Good", "a.ts"),
      { ...item("NoGuard", "b.ts"), task: "Just do it" },
      { ...item("NoPaths", "c.ts"), task: "TASK_GUARD:\nWORK_CLASS: feature\n\nDo it", solutionSpace: " " },
    ];
    const { block, reason } = (await h.beforeTask({ tasks }, "gaps")) as { block: boolean; reason: string };
    expect(block).toBe(true);
    expect(reason).toContain("'NoGuard': `TASK_GUARD:` 블록이 없습니다");
    // An item with two problems is still one entry.
    expect(reason.split("'NoPaths'")).toHaveLength(2);
    expect(reason).toMatch(/'NoPaths': 빠진 필드: OWNED_PATHS.*solutionSpace/);
    expect(reason).not.toContain("'Good'");
    expect(reason.split("OWNED_PATHS: <cwd")).toHaveLength(2);
    expect(await h.beforeTask(item("Good", "a.ts"), "good")).toBeUndefined();
  });

  test("an unknown model is refused with the profiles that would be accepted", async () => {
    expect(await harness().beforeTask(item("Unknown", "a.ts", "HARD_UNKNOWN_SOL"), "unknown")).toMatchObject({ block: true, reason: expect.stringContaining("NORMAL_SONNET") });
  });

  test("inferred goals follow each title, including when the guard spells them out before spawn", async () => {
    const h = harness();
    const titles = ["추론 강도 판정", "알림 상태 확인"];
    const tasks = titles.map((title, index) => ({
      ...item(`Track${index}`, `${index}.ts`),
      task: `TASK_GUARD:\nOWNED_PATHS: ${index}.ts\n\nTASK_TITLE: ${title}`,
    }));
    expect(await h.beforeTask({ tasks }, "batch")).toBeUndefined();
    const normalized = tasks.map((task, index) => ({
      ...task, task: task.task.replace("OWNED_PATHS:", `PRIMARY_DELIVERABLE: ${titles[index]}\nOWNED_PATHS:`),
    }));
    const spawned = h.routing.noteSpawned({ tasks: normalized }, "dispatch-test", "batch", new Map());
    expect([...spawned.values()].map(row => row.ownership.primaryDeliverable)).toEqual(titles);
  });

  test("registry discovery is limited to selected candidates, at most once per provider per call", async () => {
    const refreshed: string[] = [];
    const h = harness({
      find: (provider) => refreshed.includes(provider) ? registryModel : undefined,
      async refreshDiscoverableProviders(providers, mode) {
        expect(mode).toBe("online");
        refreshed.push(...providers);
      },
    });
    const tasks = [item("First", "a.ts"), item("Second", "b.ts")];
    expect(await h.beforeTask({ tasks }, "known")).toBeUndefined();
    expect(refreshed).toEqual(["anthropic"]);
    expect(await h.beforeTask(item("Invalid", "c.ts", "test/unconfigured"), "bad")).toMatchObject({ block: true });
    expect(refreshed).toEqual(["anthropic"]);
  });

  test("phone operator calls without a model keep their exception; a model override does not", async () => {
    const h = harness();
    const phone = { agent: "phone-operator", name: "Phone", task: "Read the calculator display." };
    expect(await h.beforeTask(phone, "phone")).toBeUndefined();
    expect(await h.beforeTask({ ...phone, model: `${sonnet}:auto` }, "overridden")).toMatchObject({ block: true });
  });
});

test.each([true, false])("SDK: task reaches ownership and model admission directly (routing first: %s)", async (routingFirst) => {
  const dir = mkdtempSync(join(tmpdir(), "task-admission-"));
  try {
    const eventBus = new EventBus();
    const { runtime } = await loadExtensions([], dir, eventBus);
    // Static imports collapse the two graphs and hide broken handoffs in the CLI.
    const { createMakerRuntime } = await loadLegacyPiModule(join(import.meta.dir, "../maker-runtime.ts")) as typeof import("../maker-runtime");
    const { createCommandGuard } = await loadLegacyPiModule(join(import.meta.dir, "../command-guard/index.ts")) as typeof import("../command-guard");
    const session = SessionManager.inMemory(dir);
    const route = await loadExtensionFromFactory(createMakerRuntime({
      ledgerPath: join(dir, "ledger"),
      findScopedSettings: () => {
        return { getModelRoles: () => ({ implAstra: "openai-codex/test-astra:auto" }) };
      },
    }), dir, eventBus, runtime, "maker-runtime");
    const guard = await loadExtensionFromFactory(createCommandGuard(), dir, eventBus, runtime, "command-guard");
    const runner = new ExtensionRunner(routingFirst ? [route, guard] : [guard, route], runtime, dir, session,
      { find: () => registryModel } as never);
    runner.initialize(runtime, { getModel: () => ({ provider: "openai-codex", id: "gpt-6.3-astra" }) } as never);
    await runner.emit({ type: "session_start" });
    const call = (toolCallId: string, input: Record<string, unknown>) =>
      runner.emitToolCall({ type: "tool_call", toolName: "task", toolCallId, input } as never);
    const finish = (toolCallId: string) => runner.emit({ type: "tool_execution_end", toolName: "task",
      toolCallId, isError: true, result: { details: { refused: { by: "command-guard" } } } } as never);
    const brief = "TASK_GUARD:\nWORK_CLASS: feature\nPRIMARY_DELIVERABLE: Export\nOWNED_PATHS: a.ts\nTASK_TITLE: 파서 구현\n\nImplement parser.";
    const original = { context: "Fixed public API", tasks: [{ model: "NORMAL_ASTRA", name: "Parser", steps: [brief], solutionSpace: "Grammar" }] };
    const other = item("Other", "a.ts", "NORMAL_ASTRA");
    expect((await call("reserve", { tasks: [other] }))?.block).not.toBe(true);
    const conflict = await call("conflict", original);
    expect(conflict?.block).toBe(true);
    expect(conflict?.reason).toContain("OWNED_PATHS");
    await finish("conflict");
    await finish("reserve");
    const admitted = await call("retry", original);
    expect(admitted?.input).toMatchObject({ context: original.context, tasks: [{ name: "Parser",
      model: "openai-codex/test-astra:auto", steps: [expect.stringContaining("OWNED_PATHS: a.ts")] }] });
    const [task] = admitted!.input!.tasks as Record<string, unknown>[];
    expect(Reflect.get(task!, effortRange)).toEqual({ start: "high", max: "xhigh" });
    await runner.emit({ type: "session_shutdown" } as never);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

describe("expensive Maker dispatch warning", () => {
  const dispatch = (sessionId: string, chosenModel: string) => ({ type: "dispatch", sessionId, chosenModel });
  test("Astra warns above six while this session's Opus and Fable dispatches warn only above twelve", () => {
    const opus = (count: number) => [...Array(count)].map(() => dispatch("s", "anthropic/claude-opus-5-5"));
    const noise = [dispatch("s", "anthropic/claude-sonnet-5-5"), dispatch("other", "anthropic/claude-opus-5-5"),
      { type: "verdict", sessionId: "s", chosenModel: "anthropic/claude-opus-5-5" }];
    const twelve = [...opus(10), dispatch("s", "anthropic/claude-fable-5-2"), dispatch("s", "anthropic/claude-fable-5-2"), ...noise];
    expect(expensiveMakerOverflow(twelve, "s")).toBeNull();
    expect(expensiveMakerOverflow([...twelve, ...opus(1)], "s")).toEqual({ astra: 0, claude: 13, exceeded: ["claude"] });
    const astra = [...Array(7)].map(() => dispatch("s", "openai-codex/gpt-6.3-astra"));
    expect(expensiveMakerOverflow([...astra.slice(1), ...twelve], "s")).toBeNull();
    expect(expensiveMakerOverflow(astra, "s")).toEqual({ astra: 7, claude: 0, exceeded: ["astra"] });
    expect(expensiveMakerOverflow([...astra, ...twelve, ...opus(1)], "s")).toEqual({ astra: 7, claude: 13, exceeded: ["astra", "claude"] });
    expect(expensiveMakerOverflow([...Array(13)].map(() => dispatch("s", "openai-codex/gpt-6.1-terra")), "s")).toBeNull();
  });
});
