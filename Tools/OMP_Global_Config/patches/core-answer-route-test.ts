// Answer route through the real AgentSession prompt path, judge chain seam and retry fallback.
// OMP_CORE_PATCH_TARGET=<isolated-core> bun run patches/core-answer-route-test.ts
// Fake boundaries: the judge candidate (answers per question) and the provider stream. Policies are the real
// extension libraries fed inline config text, never a private profile.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { decideAnswerRoute, parseAnswerRouteConfig } from "../agent/extensions/lib/answer-route";
import { decideAutoEffort, parseAutoEffortConfig } from "../agent/extensions/lib/auto-effort-policy";

const target = process.env.OMP_CORE_PATCH_TARGET;
assert.ok(target, "an isolated OMP_CORE_PATCH_TARGET is required; never test the live core");
const src = `${resolve(target)}/src`;
const packages = resolve(target, "..");
const { ChainJudge } = await import(`${src}/judgment/index.ts`);
const { createAgentSession } = await import(`${src}/sdk.ts`);
const { createAssistantMessageEventStream } = await import(`${packages}/pi-ai/src/utils/event-stream.ts`);

type Request = { state: Record<string, unknown>; questions: Record<string, unknown> };
let label = "answer";
let omitAnswer = false;
const requests: Request[] = [];
ChainJudge.prototype.withCandidate = async function (run: (candidate: unknown, kind: string) => unknown) {
  return run({ judge: async (request: Request) => {
    requests.push(request);
    const answers: Record<string, unknown> = {};
    if ("level" in request.questions) answers.level = { choice: "xhigh" };
    if ("answer" in request.questions && !omitAnswer) answers.answer = { choice: label, probabilities: { answer: label === "answer" ? 0.9 : 0.1, work: label === "answer" ? 0.1 : 0.9 } };
    return { answers };
  } }, "native");
};
const routeConfig = parseAnswerRouteConfig("answerModel: fixture-astra/astra\n");
const effortConfig = parseAutoEffortConfig('autoEffort:\n  holdMaxChars: 0\n  capHigh: "*astra*"\n');
Reflect.set(globalThis, Symbol.for("cuelo.answerRoute"), (input: Parameters<typeof decideAnswerRoute>[0]) => decideAnswerRoute(input, routeConfig));
Reflect.set(globalThis, Symbol.for("cuelo.autoThinkingPolicy"), (input: Parameters<typeof decideAutoEffort>[0]) => decideAutoEffort(input, effortConfig));

const usage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const model = (id: string) => `      - id: ${id}\n        reasoning: true\n        thinking:\n          mode: effort\n          efforts: [low, medium, high, xhigh]\n          defaultLevel: medium\n`;
const root = mkdtempSync(join(tmpdir(), "answer-route-"));
async function open(name: string) {
  const dir = join(root, name);
  const agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "config.yml"), [
    "modelRoles:", "  default: fixture/opus",
    "retry:", "  enabled: true", "  maxRetries: 0", "  baseDelayMs: 1", "  modelFallback: true", "  fallbackOn: any",
    "  fallbackChains:", "    fixture-astra/astra: [fixture/backup]", "    fixture/opus: [fixture/backup]", "",
  ].join("\n"));
  writeFileSync(join(agentDir, "models.yml"), [
    "providers:",
    "  fixture:", "    baseUrl: http://127.0.0.1:9/v1", "    api: openai-completions", '    apiKey: "example"', "    models:", model("opus") + model("backup").trimEnd(),
    "  fixture-astra:", "    baseUrl: http://127.0.0.1:9/v1", "    api: openai-completions", '    apiKey: "example"', "    models:", model("astra"),
  ].join("\n"));
  const { session } = await createAgentSession({ cwd: dir, agentDir, disableExtensionDiscovery: true, enableMCP: false, enableLsp: false, skipPythonPreflight: true, skills: [], rules: [], contextFiles: [] });
  const calls: Array<{ model: string; thinking?: unknown }> = [];
  const failing = new Set<string>();
  // A provider reply that reports another identity than the model it was requested from.
  const relabel = new Map<string, { provider: string; id: string }>();
  session.agent.streamFn = ((m: { provider: string; id: string; api: string }, _context: unknown, opts: Record<string, unknown>) => {
    const selector = `${m.provider}/${m.id}`;
    calls.push({ model: selector, thinking: opts?.reasoning ?? opts?.reasoningEffort });
    const stream = createAssistantMessageEventStream();
    const reported = relabel.get(selector) ?? { provider: m.provider, id: m.id };
    const base = { role: "assistant", content: [{ type: "text", text: `answer from ${selector}` }], api: m.api, provider: reported.provider, model: reported.id, usage: usage(),
      // A relabelled reply also carries an old timestamp: membership in the run, not time, must decide the check.
      timestamp: relabel.has(selector) ? Date.now() - 60_000 : Date.now() };
    const failed = failing.has(selector);
    // An error before any committed output is what retry and fallback may replay.
    const message = failed ? { ...base, content: [], stopReason: "error", errorMessage: "503 Service Unavailable: overloaded", errorStatus: 503, errorId: 0 } : { ...base, stopReason: "stop" };
    queueMicrotask(() => {
      stream.push({ type: "start", partial: message });
      stream.push(failed ? { type: "error", reason: "error", error: message } : { type: "done", reason: "stop", message });
      stream.end(message);
    });
    return stream;
  }) as never;
  const prompt = async (text: string, options?: Record<string, unknown>) => {
    await session.prompt(text, options);
    await ("waitForRunEnd" in session ? session.waitForRunEnd() : session.waitForIdle());
  };
  const entries = (type: string) => session.sessionManager.getEntries()
    .filter((entry: { type: string; customType?: string }) => entry.type === "custom" && entry.customType === type)
    .map((entry: { data?: Record<string, unknown> }) => entry.data);
  return { session, calls, failing, relabel, prompt, entries };
}

const QUESTION = "What is the smallest prime p such that p^2 + 2 is also prime? Give the number.";
const failures: string[] = [];
async function check(name: string, run: () => Promise<void>) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failures.push(name); console.error(`RED ${name}: ${error instanceof Error ? error.stack : error}`); }
}

try {
  await check("1 auto session: batched label routes the answer turn to Astra, the next work turn returns to Opus", async () => {
    const s = await open("auto");
    try {
      s.session.setThinkingLevel("auto");
      label = "answer"; const before = requests.length;
      await s.prompt(QUESTION);
      assert.equal(requests.length, before + 1, "the label rides the auto-thinking request: one judge call");
      assert.deepEqual(Object.keys(requests.at(-1)!.questions).sort(), ["answer", "level"]);
      assert.deepEqual(s.calls.map(call => call.model), ["fixture-astra/astra"]);
      assert.equal(s.entries("answer-route").at(-1)?.path, "batched");
      assert.equal(s.entries("answer-route").at(-1)?.from, "fixture/opus");
      assert.equal(s.session.thinkingLevel, "high", "the routed model keeps its own cap (classifier said xhigh)");
      console.log(`  routed turn model=${s.calls[0]!.model} thinking=${s.session.thinkingLevel} route=${JSON.stringify(s.entries("answer-route").at(-1))}`);
      label = "work";
      await s.prompt("Rename the helper in src/app.ts and run the tests.");
      assert.deepEqual(s.calls.map(call => call.model), ["fixture-astra/astra", "fixture/opus"]);
      assert.equal(`${s.session.model?.provider}/${s.session.model?.id}`, "fixture/opus");
      assert.equal(s.entries("answer-route").length, 1);
    } finally { await s.session.dispose(); }
  });

  await check("2 pinned effort: one standalone answer judge per human turn, pinned level restored", async () => {
    const s = await open("pinned");
    try {
      s.session.setThinkingLevel("high");
      label = "answer"; let before = requests.length;
      await s.prompt(QUESTION);
      assert.equal(requests.length, before + 1);
      assert.deepEqual(Object.keys(requests.at(-1)!.questions), ["answer"], "only the answer question is asked");
      assert.equal(s.entries("answer-route").at(-1)?.path, "standalone");
      assert.deepEqual(s.calls.map(call => call.model), ["fixture-astra/astra"]);
      label = "work"; before = requests.length;
      await s.prompt("Rename the helper in src/app.ts and run the tests.");
      assert.equal(requests.length, before + 1, "a work turn still costs exactly one judge call");
      assert.deepEqual(s.calls.map(call => call.model), ["fixture-astra/astra", "fixture/opus"]);
      assert.equal(s.session.thinkingLevel, "high");
    } finally { await s.session.dispose(); }
  });

  await check("3 a routed turn never falls back; an unrouted Opus turn still does", async () => {
    const s = await open("fallback");
    try {
      s.session.setThinkingLevel("auto");
      s.failing.add("fixture-astra/astra");
      label = "answer";
      await s.prompt(QUESTION).catch(() => {});
      const last = s.session.agent.state.messages.at(-1) as { role: string; stopReason?: string; errorMessage?: string };
      assert.ok(!s.calls.some(call => call.model === "fixture/backup"), `routed turn reached ${JSON.stringify(s.calls)}`);
      assert.ok(!s.calls.some(call => call.model === "fixture/opus"), "routed turn never answers on Opus");
      assert.equal(last.role, "assistant"); assert.equal(last.stopReason, "error", "the user sees the routed failure");
      console.log(`  forced Astra failure: calls=${JSON.stringify(s.calls.map(call => call.model))} visible=${last.stopReason}: ${last.errorMessage}`);
      s.failing.clear(); s.failing.add("fixture/opus"); s.calls.length = 0;
      label = "work";
      await s.prompt("Rename the helper in src/app.ts and run the tests.").catch(() => {});
      assert.ok(s.calls.some(call => call.model === "fixture/backup"), `control: daily fallback still works, got ${JSON.stringify(s.calls)}`);
    } finally { await s.session.dispose(); }
  });

  await check("4 Astra without a credential is a visible preflight error, never an Opus answer", async () => {
    const s = await open("nokey");
    // A logged-out Codex account: the registry has the model but no credential source.
    const registry = s.session.modelRegistry;
    const configured = registry.hasConfiguredAuth.bind(registry);
    registry.hasConfiguredAuth = (m: { provider: string }) => m.provider !== "fixture-astra" && configured(m);
    try {
      s.session.setThinkingLevel("auto");
      label = "answer";
      await assert.rejects(s.prompt(QUESTION), /Answer route: fixture-astra\/astra must answer this question/);
      assert.deepEqual(s.calls, [], "no provider request was made");
    } finally { await s.session.dispose(); }
  });

  await check("5 user-chosen model, agent deliveries and empty route config stay put", async () => {
    const s = await open("respect");
    try {
      s.session.setThinkingLevel("auto");
      label = "answer";
      await s.session.setModelTemporary(s.session.modelRegistry.find("fixture", "backup"));
      let before = requests.length;
      await s.prompt(QUESTION);
      assert.equal(requests.length, before + 1);
      assert.ok(!("answer" in requests.at(-1)!.questions), "a model the user chose is not judged for routing");
      assert.deepEqual(s.calls.map(call => call.model), ["fixture/backup"]);
      await s.session.setModelTemporary(s.session.modelRegistry.find("fixture", "opus"));
      before = requests.length;
      await s.prompt(QUESTION, { attribution: "agent" });
      assert.equal(requests.length, before, "agent delivery is never judged");
      assert.equal(s.calls.at(-1)?.model, "fixture/opus");
      assert.equal(s.entries("answer-route").length, 0);
    } finally { await s.session.dispose(); }
  });
  await check("6 an auto turn whose judge gave no label stays on Opus without a standalone call", async () => {
    const s = await open("nolabel");
    try {
      s.session.setThinkingLevel("auto");
      omitAnswer = true; const before = requests.length;
      await s.prompt(QUESTION);
      assert.deepEqual(requests.slice(before).map(request => Object.keys(request.questions).sort()), [["answer", "level"]], "one combined request only");
      assert.deepEqual(s.calls.map(call => call.model), ["fixture/opus"]);
    } finally { omitAnswer = false; await s.session.dispose(); }
  });

  await check("7 a routed reply that reports another model fails visibly", async () => {
    const s = await open("identity");
    try {
      s.session.setThinkingLevel("auto");
      label = "answer";
      s.relabel.set("fixture-astra/astra", { provider: "fixture", id: "backup" });
      await assert.rejects(s.prompt(QUESTION), /Answer route: fixture-astra\/astra had to answer this question, but fixture\/backup answered/);
      assert.deepEqual(s.calls.map(call => call.model), ["fixture-astra/astra"]);
    } finally { await s.session.dispose(); }
  });

  await check("8 a failed restore is retried by the next prompt", async () => {
    const s = await open("restore");
    try {
      s.session.setThinkingLevel("auto");
      label = "answer";
      await s.prompt(QUESTION);
      const registry = s.session.modelRegistry;
      const configured = registry.hasConfiguredAuth.bind(registry);
      registry.hasConfiguredAuth = (m: { provider: string; id: string }) => !(m.provider === "fixture" && m.id === "opus") && configured(m);
      label = "work";
      await assert.rejects(s.prompt("Rename the helper in src/app.ts and run the tests."), /No API key for fixture\/opus/);
      registry.hasConfiguredAuth = configured;
      await s.prompt("Rename the helper in src/app.ts and run the tests.");
      assert.deepEqual(s.calls.map(call => call.model), ["fixture-astra/astra", "fixture/opus"]);
    } finally { await s.session.dispose(); }
  });

  assert.equal(decideAnswerRoute({ provider: "fixture", modelId: "opus", request: QUESTION }, parseAnswerRouteConfig("answerModel: \"\"\n")), undefined);
} finally {
  rmSync(root, { recursive: true, force: true });
}
if (failures.length) { console.error(`FAILED ${failures.length}: ${failures.join("; ")}`); process.exit(1); }
console.log("ALL PASS");
