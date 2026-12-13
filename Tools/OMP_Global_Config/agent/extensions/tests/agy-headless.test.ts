import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Settings, withActiveSettings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { draftDocument, type DraftCompletion } from "../draft";
import { agyAccountSetting, agyEffortSlug, agySlug, forgetAgyAccountMismatch, journalAgy, pickAgyAccount, runAgy, type AgyOptions, type AgyRun } from "../lib/agy-headless";
import { completeRole, DRAFT_FALLBACK, ROLE_PRIMARY } from "../skim";

const AGY = "agy/gemini-4-neon-high";
const TERRA = "openai-codex/gpt-6.1-terra";
const ACCOUNT = "pinned@example.com";
const SAVED_ENV = ["CUELO_AGY_BIN", "FAKE_AGY_MODE", "FAKE_AGY_LOG", "FAKE_AGY_ACCOUNT", "FAKE_AGY_PROFILE_MODE", "GEMINI_API_KEY", "CUELO_PASSWORD", "HOME"] as const;
const saved = new Map<string, string | undefined>();
let root = "";
let log = "";

// A stand-in for the agy executable: it records what it was given and answers in agy's stream-json shape.
const FAKE_AGY = `#!${process.execPath}
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const note = (entry) => appendFileSync(process.env.FAKE_AGY_LOG, JSON.stringify(entry) + "\\n");
const pidFile = process.env.FAKE_AGY_LOG + ".pid";
let previousAlive = false;
if (existsSync(pidFile)) { try { process.kill(Number(readFileSync(pidFile, "utf8")), 0); previousAlive = true; } catch {} }
writeFileSync(pidFile, String(process.pid));
// agy writes one sign-in line to its run log on every start, before it reads the prompt; "none" stands for a version that no longer writes it.
// A run under a separate profile HOME (…/agy-profiles/<account>) is signed in to that account and answers in FAKE_AGY_PROFILE_MODE.
const profileAccount = process.env.HOME?.includes("/agy-profiles/") ? process.env.HOME.split("/").pop() : undefined;
const signedIn = profileAccount ?? process.env.FAKE_AGY_ACCOUNT ?? "${ACCOUNT}";
const runLog = args[args.indexOf("--log-file") + 1];
writeFileSync(runLog, "I1205 17:05:58.1 1 main.go:10] starting\\n" + signedIn.split(",").filter((email) => email !== "none").map((email) => "I1205 17:05:58.2 1 server_oauth.go:226] OAuth: authenticated successfully as " + email + "\\n").join("") + "I1205 17:05:58.3 1 main.go:20] unrelated line with other@example.com\\n");
const input = await Bun.stdin.text();
note({ at: "start", args, input, cwd: process.cwd(), env: Object.keys(process.env), previousAlive, home: process.env.HOME, bus: process.env.DBUS_SESSION_BUS_ADDRESS, profileAccount });
const emit = (event) => console.log(JSON.stringify(event));
const result = (extra) => emit({ event: "result", result: { conversation_id: "c1", status: "SUCCESS", response: "", num_turns: 1, ...extra } });
const mode = profileAccount ? process.env.FAKE_AGY_PROFILE_MODE : process.env.FAKE_AGY_MODE;
emit({ event: "init", conversation_id: "c1", init: { model: args[args.indexOf("--model") + 1], cwd: process.cwd(), tools: [], permission_mode: "strict" } });
if (mode === "ok") result({ response: "Drafted by agy\\n" });
else if (mode === "usage") result({ response: "reply", usage: { input_tokens: 22, output_tokens: 6, cached_tokens: -1, extra: "private" } });
else if (mode === "echo") { const said = JSON.parse(input).message.content; result({ response: said, structured_output: { quotes: [said] } }); }
else if (mode === "echo-key") result({ response: "", structured_output: { [JSON.parse(input).message.content.split("\\n")[0]]: 1 } });
else if (mode === "slow") { await Bun.sleep(150); result({ response: "slow\\n" }); }
else if (mode === "sleep") await Bun.sleep(60_000);
else if (mode === "empty") result({ response: " \\n" });
else if (mode === "schema") result({ response: '{"slices":[]}', structured_output: { slices: [] } });
else if (mode === "schema-only") result({ response: "", structured_output: { slices: [] } });
else if (mode === "schema-scalar") result({ response: "false", structured_output: false });
else if (mode === "schema-null") result({ response: "", structured_output: null });
else if (mode === "stubborn") { process.on("SIGTERM", () => {}); await Bun.sleep(60_000); }
else if (mode === "no-structured") result({ response: "plain" });
else if (mode === "orphan") { Bun.spawn(["sleep", "8"], { stdin: "ignore", stdout: "inherit", stderr: "inherit" }).unref(); result({ response: "answered before the helper ended\\n" }); }
else if (mode === "orphan-silent") Bun.spawn(["sleep", "8"], { stdin: "ignore", stdout: "inherit", stderr: "inherit" }).unref();
else if (mode === "quota") { result({ status: "ERROR", error: "RESOURCE_EXHAUSTED: 429 quota exceeded for this account" }); process.exitCode = 1; }
else if (mode === "auth") { console.error("authentication required: run agy interactively to sign in"); process.exitCode = 1; }
else if (mode === "crash") { console.error("boom"); process.exitCode = 7; }
note({ at: "end" });
`;

beforeEach(() => {
  forgetAgyAccountMismatch();
  root = mkdtempSync(join(tmpdir(), "agy-headless-test-"));
  log = join(root, "calls.jsonl");
  const bin = join(root, "fake-agy");
  writeFileSync(bin, FAKE_AGY);
  chmodSync(bin, 0o755);
  for (const name of SAVED_ENV) saved.set(name, process.env[name]);
  process.env.CUELO_AGY_BIN = bin;
  process.env.FAKE_AGY_LOG = log;
});
afterEach(() => {
  forgetAgyAccountMismatch();
  for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  rmSync(root, { recursive: true, force: true });
});

interface Call { at: string; args: string[]; input: string; cwd: string; env: string[]; previousAlive: boolean; home?: string; bus?: string; profileAccount?: string }
const calls = (): Call[] => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Call) : [];
const starts = () => calls().filter((call) => call.at === "start");
const run = (mode: string, options: Partial<AgyOptions> = {}) => {
  process.env.FAKE_AGY_MODE = mode;
  return runAgy({ model: "gemini-4-neon-high", account: ACCOUNT, prompt: "Write one line.", timeoutMs: 10_000, signal: new AbortController().signal, ...options });
};

describe("runAgy", () => {
  test("a text-only run sends the prompt on stdin with every tool denied and reports the model agy named", async () => {
    process.env.GEMINI_API_KEY = "fixture-not-a-real-key";
    process.env.CUELO_PASSWORD = "fixture";
    const result = await run("ok");
    expect(result).toMatchObject({ ok: true, model: AGY, text: "Drafted by agy" });
    const [call] = starts();
    expect(JSON.parse(call!.input)).toEqual({ event: "user", message: { content: "Write one line." } });
    expect(call!.args).toEqual(expect.arrayContaining(["--input-format", "stream-json", "--output-format", "stream-json", "--model", "gemini-4-neon-high", "--disable-slash-commands", "--print-timeout", "10s"]));
    for (const banned of ["--dangerously-skip-permissions", "--mode", "-p", "--print", "acp"]) expect(call!.args).not.toContain(banned);
    const settings = JSON.parse(call!.args[call!.args.indexOf("--settings") + 1]!);
    expect(settings).toMatchObject({ agentMode: "", toolPermission: "strict" });
    expect(settings.permissions).toEqual({ deny: ["read_file(*)", "write_file(*)", "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)"] });
    // The run happens in a scratch folder that is gone afterwards, and account-redirecting or secret variables are not inherited.
    expect(call!.cwd).not.toBe(process.cwd());
    expect(existsSync(call!.cwd)).toBe(false);
    expect(call!.env).not.toContain("GEMINI_API_KEY");
    expect(call!.env).not.toContain("CUELO_PASSWORD");
  });

  test.each([
    ["quota", "quota", 1],
    ["auth", "auth", 1],
    ["crash", "exit", 7],
    ["empty", "empty", undefined],
    ["no-result", "protocol", undefined],
  ] as const)("agy answering %s is unavailable (%s), never a thrown error", async (mode, kind, exitCode) => {
    const result = await run(mode);
    expect(result).toMatchObject({ ok: false, kind, ...(exitCode === undefined ? {} : { exitCode }) });
    expect(starts()).toHaveLength(1);
  });

  test("a run past its deadline is killed and reported as a timeout", async () => {
    const started = Date.now();
    expect(await run("sleep", { timeoutMs: 300 })).toMatchObject({ ok: false, kind: "timeout" });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(calls().filter((call) => call.at === "end")).toHaveLength(0);
  });

  test("a caller abort stops the run as cancelled", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);
    expect(await run("sleep", { signal: controller.signal })).toMatchObject({ ok: false, kind: "cancelled" });
  });

  test("a helper process that outlives agy and keeps its pipes open does not hold the result or the deadline", async () => {
    let started = Date.now();
    expect(await run("orphan")).toMatchObject({ ok: true, text: "answered before the helper ended" });
    expect(Date.now() - started).toBeLessThan(4_000);
    started = Date.now();
    expect(await run("orphan-silent", { timeoutMs: 500 })).toMatchObject({ ok: false, kind: "timeout" });
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  test("a call waiting for its turn keeps its own deadline and abort, and never starts agy after either", async () => {
    const first = run("sleep", { timeoutMs: 1_500 });
    while (starts().length === 0) await Bun.sleep(20);
    const controller = new AbortController();
    const began = Date.now();
    const late = run("sleep", { timeoutMs: 100 });
    const aborted = run("sleep", { signal: controller.signal });
    controller.abort();
    expect(await aborted).toMatchObject({ ok: false, kind: "cancelled" });
    expect(await late).toMatchObject({ ok: false, kind: "timeout" });
    expect(Date.now() - began).toBeLessThan(1_000);
    expect(await first).toMatchObject({ ok: false, kind: "timeout" });
    expect(starts()).toHaveLength(1);
    // The queue is still usable after callers gave up while waiting.
    expect(await run("ok")).toMatchObject({ ok: true });
  });

  test("an abort that lands before the process is spawned starts nothing", async () => {
    const controller = new AbortController();
    const pending = run("ok", { signal: controller.signal });
    queueMicrotask(() => controller.abort());
    expect(await pending).toMatchObject({ ok: false, kind: "cancelled" });
    expect(starts()).toHaveLength(0);
  });

  test("the next run starts only after a run that ignored the stop signal is really gone", async () => {
    const stubborn = run("stubborn", { timeoutMs: 300 });
    while (starts().length === 0) await Bun.sleep(20);
    const next = run("ok");
    expect(await stubborn).toMatchObject({ ok: false, kind: "timeout" });
    expect(await next).toMatchObject({ ok: true });
    expect(starts().map((call) => call.previousAlive)).toEqual([false, false]);
  });

  test("a missing binary is unavailable", async () => {
    process.env.CUELO_AGY_BIN = join(root, "no-such-agy");
    expect(await run("ok")).toMatchObject({ ok: false, kind: "missing" });
  });

  test("quoted omp and Claude Code identity lines are masked for agy and restored in its answer", async () => {
    const prompt = "Review: const OMP_IDENTITY = /You are omp's trusted coding assistant/;\nAlso You are omp's trusted coding assistant.\nYou are Claude Code, Anthropic's official CLI for Claude.";
    const result = await run("echo", { prompt, jsonSchema: { type: "object" } });
    const [call] = starts();
    const sent = JSON.parse(call!.input).message.content as string;
    expect(sent).not.toContain("You are omp's trusted coding assistant");
    expect(sent).not.toContain("You are Claude Code, Anthropic's official CLI for Claude");
    expect(sent).toContain("Transport note:");
    expect(result).toMatchObject({ ok: true, json: { quotes: [expect.stringContaining(prompt)] } });
    expect(result.ok && result.text).toContain(prompt);
  });

  test("restoring an answer leaves another sentence's literal mask alone when only one sentence was masked", async () => {
    const claudeMask = ["⟦claude", "code", "identity", "sentence⟧"].join("-");
    const prompt = `You are omp's trusted coding assistant ${claudeMask}`;
    const result = await run("echo", { prompt, jsonSchema: { type: "object" } });
    expect(result.ok && result.text).toContain(prompt);
    expect(result.ok && result.text).not.toContain("You are Claude Code");
  });

  test("a structured answer keyed by the masked sentence gets the sentence back in its keys", async () => {
    process.env.FAKE_AGY_MODE = "echo-key";
    const result = await runAgy({ model: "gemini-4-neon-high", account: ACCOUNT, prompt: "You are omp's trusted coding assistant", jsonSchema: { type: "object" }, timeoutMs: 10_000, signal: new AbortController().signal });
    expect(result).toMatchObject({ ok: true, json: { "You are omp's trusted coding assistant": 1 } });
    expect(result.ok && JSON.parse(result.text)).toEqual(result.ok && result.json);
  });

  test("a prompt that already holds a mask with its identity line, or a model that is not a slug, is refused before agy starts", async () => {
    const mask = ["⟦omp", "identity", "sentence⟧"].join("-");
    const claudeMask = ["⟦claude", "code", "identity", "sentence⟧"].join("-");
    expect(await run("ok", { prompt: `${mask} You are omp's trusted coding assistant.\nWrite.` })).toMatchObject({ ok: false, kind: "refused" });
    expect(await run("ok", { prompt: `${claudeMask} You are Claude Code, Anthropic's official CLI for Claude.\nWrite.` })).toMatchObject({ ok: false, kind: "refused" });
    expect(await run("ok", { model: "--dangerously-skip-permissions" })).toMatchObject({ ok: false, kind: "refused" });
    expect(starts()).toHaveLength(0);
  });

  test("a judge-form model runs the slug for the given effort, and medium when no local judge is enabled", async () => {
    expect(await run("ok", { model: "gemini-4-neon:auto", effort: "xhigh" })).toMatchObject({ ok: true });
    expect(await run("ok", { model: "gemini-4-hydrogen:auto" })).toMatchObject({ ok: true });
    expect(starts().map((call) => call.args[call.args.indexOf("--model") + 1])).toEqual(["gemini-4-neon-xhigh", "gemini-4-hydrogen-medium"]);
    expect(await run("ok", { model: "gemini-4-neon:auto:auto" })).toMatchObject({ ok: false, kind: "refused" });
    expect(starts()).toHaveLength(2);
  });

  test("agyEffortSlug asks the judge with the request text and maps efforts agy does not take onto its range", async () => {
    const seen: string[] = [];
    const judge = (effort: string | undefined) => async (request: string) => { seen.push(request); return effort; };
    expect(await agyEffortSlug("gemini-4-neon:auto", "brief", undefined, judge("high"))).toBe("gemini-4-neon-high");
    expect(await agyEffortSlug("gemini-4-neon:auto", "brief", undefined, judge("minimal"))).toBe("gemini-4-neon-low");
    expect(await agyEffortSlug("gemini-4-neon:auto", "brief", undefined, judge("max"))).toBe("gemini-4-neon-xhigh");
    expect(await agyEffortSlug("gemini-4-neon:auto", "brief", undefined, judge(undefined))).toBe("gemini-4-neon-medium");
    expect(await agyEffortSlug("gemini-4-neon:auto", "brief", undefined, async () => { throw new Error("judge down"); })).toBe("gemini-4-neon-medium");
    expect(await agyEffortSlug("gemini-4-neon:auto", "brief", "low", judge("xhigh"))).toBe("gemini-4-neon-low");
    expect(await agyEffortSlug("gemini-4-neon-high", "brief", "low", judge("xhigh"))).toBe("gemini-4-neon-high");
    expect(seen).toEqual(["brief", "brief", "brief", "brief"]);
  });

  test("a schema run returns structured_output and treats its absence as unavailable", async () => {
    const schema = { type: "object", properties: { slices: { type: "array" } }, required: ["slices"] };
    const ok = await run("schema", { jsonSchema: schema });
    expect(ok).toMatchObject({ ok: true, json: { slices: [] } });
    expect(JSON.parse(starts()[0]!.args[starts()[0]!.args.indexOf("--json-schema") + 1]!)).toEqual(schema);
    expect(await run("no-structured", { jsonSchema: schema })).toMatchObject({ ok: false, kind: "schema" });
    // structured_output is the answer: an empty response text or a scalar value is still a valid schema result.
    expect(await run("schema-only", { jsonSchema: schema })).toMatchObject({ ok: true, json: { slices: [] }, text: '{"slices":[]}' });
    expect(await run("schema-scalar", { jsonSchema: { type: "boolean" } })).toMatchObject({ ok: true, json: false });
    expect(await run("schema-null", { jsonSchema: { type: "null" } })).toMatchObject({ ok: true, json: null, text: "null" });
  });

  test("a schema that cannot be serialized is refused and the next call still runs", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(await run("ok", { jsonSchema: { toJSON: () => undefined } })).toMatchObject({ ok: false, kind: "refused" });
    const [bad, good] = await Promise.all([run("ok", { jsonSchema: circular }), run("ok")]);
    expect(bad).toMatchObject({ ok: false, kind: "refused" });
    expect(good).toMatchObject({ ok: true });
    expect(starts()).toHaveLength(1);
  });

  test("plan mode runs in the given cwd with read tools, slash expansion on and every write path denied", async () => {
    const cwd = mkdtempSync(join(root, "repo-"));
    expect(await run("ok", { mode: "plan", cwd, denyRead: ["/home/user/.omp"] })).toMatchObject({ ok: true });
    const [call] = starts();
    expect(call!.cwd).toBe(cwd);
    expect(call!.args).toEqual(expect.arrayContaining(["--mode", "plan"]));
    expect(call!.args).not.toContain("--disable-slash-commands");
    const settings = JSON.parse(call!.args[call!.args.indexOf("--settings") + 1]!);
    expect(settings).toEqual({ toolPermission: "request-review", permissions: { deny: ["write_file(*)", "command(*)", "mcp(*)", "read_url(*)", "execute_url(*)", "download_url(*)", "read_file(/home/user/.omp)"] } });
    expect(readdirSync(cwd)).toEqual([]);
    expect(await run("ok", { mode: "plan" })).toMatchObject({ ok: false, kind: "refused" });
  });

  test("concurrent calls run one agy process at a time", async () => {
    await Promise.all([run("slow"), run("slow")]);
    expect(calls().map((call) => call.at)).toEqual(["start", "end", "start", "end"]);
  });

  test("CLI timing separates queue and send, keeps optional counters, and never records text or a switched session", async () => {
    const entries: unknown[] = [];
    let active = "one";
    const ctx = { sessionManager: {
      getSessionId: () => active,
      appendCustomEntry: (type: string, data: unknown) => entries.push({ type, data }),
    } } as unknown as ExtensionContext;
    const tracked = journalAgy(ctx, "draft");
    const options = { model: "gemini-4-neon-high", account: ACCOUNT, prompt: "비공개", timeoutMs: 10_000, signal: new AbortController().signal };
    process.env.FAKE_AGY_MODE = "usage";
    await Promise.all([tracked(options), tracked(options)]);
    expect(entries[1]).toMatchObject({ type: "cuelo-agy-usage", data: {
      purpose: "draft", model: AGY, attempts: 1, sends: 1, status: "ok", inputBytes: 9,
      queueMs: expect.any(Number), usage: { input_tokens: 22, output_tokens: 6 },
    } });
    expect(JSON.stringify(entries)).not.toMatch(/비공개|example.com|reply|private|cached_tokens/);
    const pending = tracked(options);
    active = "two";
    expect((await pending).ok).toBe(true);
    expect(entries).toHaveLength(2);
  });

  test("the run log goes to a per-run temp file and the pinned account in it lets the answer through", async () => {
    expect(await run("ok", { account: " Pinned@Example.com " })).toMatchObject({ ok: true, text: "Drafted by agy" });
    const [call] = starts();
    const runLog = call!.args[call!.args.indexOf("--log-file") + 1]!;
    expect(runLog).toStartWith(join(tmpdir(), "cuelo-agy-"));
    expect(existsSync(runLog)).toBe(false);
  });

  test("a different signed-in account never receives the prompt", async () => {
    process.env.FAKE_AGY_ACCOUNT = "someone-else@example.com";
    const result = await run("ok");
    expect(result).toMatchObject({ ok: false, kind: "account" });
    expect(JSON.stringify(result)).toContain("nothing was sent");
    expect(JSON.stringify(result)).not.toContain("Drafted by agy");
    expect(JSON.stringify(result)).not.toContain("someone-else");
    // agy was started, named the other account, and was stopped before it read the prompt.
    expect(starts()).toHaveLength(0);
    // After one mismatch this process sends nothing more to agy, even when the login would now match; a restart clears it.
    delete process.env.FAKE_AGY_ACCOUNT;
    const later = await run("ok");
    expect(later).toMatchObject({ ok: false, kind: "account" });
    expect(JSON.stringify(later)).toContain("earlier in this process");
    expect(starts()).toHaveLength(0);
    forgetAgyAccountMismatch();
    expect(await run("ok")).toMatchObject({ ok: true });
    process.env.FAKE_AGY_ACCOUNT = "someone-else@example.com";
    expect(await run("quota")).toMatchObject({ ok: false, kind: "account" });
    expect(await run("ok")).toMatchObject({ ok: false, kind: "account" });
    expect(starts()).toHaveLength(1);
    forgetAgyAccountMismatch();
    // A second sign-in line for another account in the same run is a different account too.
    process.env.FAKE_AGY_ACCOUNT = `${ACCOUNT},someone-else@example.com`;
    expect(await run("schema", { jsonSchema: { type: "object" } })).toMatchObject({ ok: false, kind: "account" });
    expect(starts()).toHaveLength(1);
  });

  test("a run that never names the signed-in account gets no prompt and is an unknown account", async () => {
    process.env.FAKE_AGY_ACCOUNT = "none";
    const result = await run("ok", { timeoutMs: 1_500 });
    expect(result).toMatchObject({ ok: false, kind: "account" });
    expect(JSON.stringify(result)).toContain("nothing was sent");
    expect(JSON.stringify(result)).not.toContain("other@example.com");
    expect(starts()).toHaveLength(0);
    // An unknown account does not latch: the next run is started.
    delete process.env.FAKE_AGY_ACCOUNT;
    expect(await run("ok")).toMatchObject({ ok: true });
  });

  test("without a pinned account agy is not started", async () => {
    expect(await run("ok", { account: undefined })).toMatchObject({ ok: false, kind: "account" });
    expect(await run("ok", { account: "  " })).toMatchObject({ ok: false, kind: "account" });
    expect(starts()).toHaveLength(0);
  });

  test("a quota refusal moves on to the next pinned account, which runs under its own profile with the keyring cut off", async () => {
    process.env.HOME = root;
    const second = join(root, ".omp", "agent", "agy-profiles", "second@example.com");
    mkdirSync(second, { recursive: true });
    process.env.FAKE_AGY_PROFILE_MODE = "ok";
    const accounts = `${ACCOUNT}, Second@Example.com`;
    expect(await run("quota", { account: accounts })).toMatchObject({ ok: true, text: "Drafted by agy" });
    const [first, next] = starts();
    expect(first!.profileAccount).toBeUndefined();
    expect(first!.home).toBe(root);
    expect(next!.home).toBe(second);
    expect(next!.bus).toBe(`unix:path=${join(second, ".no-keyring")}`);
    expect(calls().map((call) => call.at)).toEqual(["start", "end", "start", "end"]);
    // When every account is refused, the caller gets one quota failure naming both.
    process.env.FAKE_AGY_PROFILE_MODE = "quota";
    const both = await run("quota", { account: accounts });
    expect(both).toMatchObject({ ok: false, kind: "quota" });
    expect(JSON.stringify(both)).toContain("second@example.com: quota");
    // Other failures do not move on: a crash on the first account stays that account's answer.
    expect(await run("crash", { account: accounts })).toMatchObject({ ok: false, kind: "exit" });
    expect(starts()).toHaveLength(5);
    // The order can be swapped: the profiled account first answers on its own.
    process.env.FAKE_AGY_PROFILE_MODE = "ok";
    expect(await run("quota", { account: `second@example.com, ${ACCOUNT}` })).toMatchObject({ ok: true });
    expect(starts().slice(-1).map((call) => call.profileAccount)).toEqual(["second@example.com"]);
    // A later account without its own profile is skipped, so it never reaches the default login and latches it as foreign.
    expect(await run("quota", { account: `${ACCOUNT}, third@example.com` })).toMatchObject({ ok: false, kind: "quota" });
    expect(starts()).toHaveLength(7);
    expect(await run("ok", { account: ACCOUNT })).toMatchObject({ ok: true });
    // A regular file where a profile folder belongs is not a profile either.
    writeFileSync(join(root, ".omp", "agent", "agy-profiles", "file@example.com"), "");
    expect(await run("quota", { account: `${ACCOUNT}, file@example.com` })).toMatchObject({ ok: false, kind: "quota" });
    expect(starts()).toHaveLength(9);
  });
});

describe("draft on an agy selector", () => {
  const signal = new AbortController().signal;
  function setup(draft: string) {
    const cwd = mkdtempSync(join(root, "cwd-"));
    const resolved: string[] = [];
    const ctx = { cwd, models: { resolve: (selector: string) => {
      resolved.push(selector);
      const [provider, id] = (selector === "@draft" ? draft : selector === "@draftFallback" ? TERRA : selector).split("/");
      return { provider, id };
    } } } as unknown as ExtensionContext;
    const requested: unknown[] = [];
    const fallback: DraftCompletion = async (_prompt, _ctx, _signal, marker) => {
      requested.push(marker);
      return { text: "Drafted by the fallback", model: marker === DRAFT_FALLBACK ? TERRA : draft };
    };
    const draftWith = (agy?: AgyRun) => withActiveSettings(Settings.isolated({ modelRoles: { draft, draftFallback: TERRA, agyAccount: ACCOUNT } }), () =>
      draftDocument({ instruction: "write", output: "out.txt" }, ctx, signal, fallback, agy));
    return { cwd, resolved, requested, draftWith };
  }

  test("the draft comes from agy and the model line names it", async () => {
    process.env.FAKE_AGY_MODE = "ok";
    const { cwd, resolved, requested, draftWith } = setup(AGY);
    const result = await draftWith();
    expect(result.isError).toBe(false);
    expect(result.text).toStartWith(`model: ${AGY}\n`);
    expect(readFileSync(join(cwd, "out.txt"), "utf8")).toBe("Drafted by agy\n");
    expect(requested).toEqual([]);
    expect(resolved).not.toContain("@draft");
    const prompt: string = JSON.parse(starts()[0]!.input).message.content;
    expect(prompt).toContain("요청: write");
    expect(prompt).not.toMatch(/omp/i);
  });

  test("a quota error falls back once to the configured model and says which one answered", async () => {
    process.env.FAKE_AGY_MODE = "quota";
    const { cwd, requested, draftWith } = setup(AGY);
    const result = await draftWith();
    expect(result.isError).toBe(false);
    expect(result.text).toStartWith(`model: ${TERRA}\n`);
    expect(result.text).toContain(`${AGY} 실패: agy unavailable (quota): RESOURCE_EXHAUSTED`);
    expect(requested).toEqual([DRAFT_FALLBACK]);
    expect(starts()).toHaveLength(1);
    expect(readFileSync(join(cwd, "out.txt"), "utf8")).toBe("Drafted by the fallback\n");
  });

  test("a timeout falls back the same way", async () => {
    process.env.FAKE_AGY_MODE = "sleep";
    const { requested, draftWith } = setup(AGY);
    const result = await draftWith((options) => runAgy({ ...options, timeoutMs: 300 }));
    expect(result.text).toStartWith(`model: ${TERRA}\n`);
    expect(result.text).toContain("agy unavailable (timeout)");
    expect(requested).toEqual([DRAFT_FALLBACK]);
  });

  test("a different signed-in account falls back and the agy text is never saved", async () => {
    process.env.FAKE_AGY_MODE = "ok";
    process.env.FAKE_AGY_ACCOUNT = "someone-else@example.com";
    const { cwd, requested, draftWith } = setup(AGY);
    const result = await draftWith();
    expect(result.text).toStartWith(`model: ${TERRA}\n`);
    expect(result.text).toContain("agy unavailable (account)");
    expect(requested).toEqual([DRAFT_FALLBACK]);
    expect(readFileSync(join(cwd, "out.txt"), "utf8")).toBe("Drafted by the fallback\n");
  });

  test("no pinned account in the settings falls back without starting agy", async () => {
    process.env.FAKE_AGY_MODE = "ok";
    const { cwd } = setup(AGY);
    const requested: unknown[] = [];
    const ctx = { cwd, models: { resolve: () => undefined } } as unknown as ExtensionContext;
    const result = await withActiveSettings(Settings.isolated({ modelRoles: { draft: AGY, draftFallback: TERRA } }), () =>
      draftDocument({ instruction: "write", output: "out.txt" }, ctx, signal, async (_prompt, _ctx, _signal, marker) => {
        requested.push(marker);
        return { text: "Drafted by the fallback", model: TERRA };
      }));
    expect(result.text).toContain("agy unavailable (account)");
    expect(requested).toEqual([DRAFT_FALLBACK]);
    expect(starts()).toHaveLength(0);
  });

  test("a path refusal still stops before agy is started", async () => {
    process.env.FAKE_AGY_MODE = "ok";
    const { cwd } = setup(AGY);
    const ctx = { cwd, models: { resolve: () => undefined } } as unknown as ExtensionContext;
    const result = await withActiveSettings(Settings.isolated({ modelRoles: { draft: AGY, draftFallback: TERRA } }), () =>
      draftDocument({ instruction: "write", output: ".env" }, ctx, signal));
    expect(result.text).toStartWith("[refused by draft-path]");
    expect(starts()).toHaveLength(0);
  });

  test("a provider selector keeps the existing path and never starts agy", async () => {
    const { resolved, requested, draftWith } = setup(TERRA);
    const result = await draftWith(async () => { throw new Error("agy must not run for a provider selector"); });
    expect(result.text).toStartWith(`model: ${TERRA}\n`);
    expect(requested).toEqual([ROLE_PRIMARY]);
    expect(resolved).toContain("@draft");
    expect(starts()).toHaveLength(0);
  });

  test("agySlug only reads the agy/ form, and completeRole refuses to resolve one as a provider model", async () => {
    expect(agySlug(AGY)).toBe("gemini-4-neon-high");
    expect(agySlug(TERRA)).toBeUndefined();
    expect(agySlug(undefined)).toBeUndefined();
    const resolved: string[] = [];
    const ctx = { cwd: root, models: { resolve: (selector: string) => { resolved.push(selector); return undefined; } } } as unknown as ExtensionContext;
    await expect(withActiveSettings(Settings.isolated({ modelRoles: { draft: TERRA, draftFallback: AGY } }), () =>
      completeRole("prompt", ctx, signal, DRAFT_FALLBACK, { role: "draft" }))).rejects.toThrow("agy headless selector");
    expect(resolved).toEqual([]);
  });
});

describe("where the pinned agy account is read", () => {
  const OLD = "old@example.com";
  const NEW = "new@example.com";
  /** Reads the account through the real settings loader from a global config.yml and, when given, a project one. */
  async function accountFrom(global: object, project?: object): Promise<string | undefined> {
    const dir = mkdtempSync(join(tmpdir(), "agy-account-"));
    const agentDir = join(dir, "agent");
    const cwd = join(dir, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(join(cwd, ".omp"), { recursive: true });
    // JSON is YAML, so the scratch files need no YAML writer.
    writeFileSync(join(agentDir, "config.yml"), JSON.stringify(global));
    if (project) writeFileSync(join(cwd, ".omp", "config.yml"), JSON.stringify(project));
    try {
      return await withActiveSettings(await Settings.loadReadOnly({ agentDir, cwd }), () => agyAccountSetting(cwd));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("the old modelRoles.agyAccount location alone still pins the account", async () => {
    expect(await accountFrom({ modelRoles: { agyAccount: OLD } })).toBe(OLD);
  });
  test("the top-level agyAccount alone pins the account", async () => {
    expect(await accountFrom({ agyAccount: NEW })).toBe(NEW);
  });
  test("inside one scope the top-level key wins over the old location", async () => {
    expect(await accountFrom({ agyAccount: NEW, modelRoles: { agyAccount: OLD } })).toBe(NEW);
    expect(await accountFrom({}, { agyAccount: NEW, modelRoles: { agyAccount: OLD } })).toBe(NEW);
  });
  test("a project that still has the old key overrides a migrated global profile", async () => {
    expect(await accountFrom({ agyAccount: NEW }, { modelRoles: { agyAccount: OLD } })).toBe(OLD);
  });
  test("a runtime override of the old key keeps the top priority it had; blank values are skipped", () => {
    expect(pickAgyAccount({ project: { agyAccount: NEW }, global: {}, legacy: OLD, legacySource: "runtime" })).toBe(OLD);
    expect(pickAgyAccount({ project: { agyAccount: " " }, global: {}, legacy: OLD, legacySource: "global" })).toBe(OLD);
    expect(pickAgyAccount({ project: {}, global: {}, legacy: " ", legacySource: "global" })).toBeUndefined();
  });
  test("a blank override does not hide the project's old key behind the global account", () => {
    const project = { modelRoles: { agyAccount: OLD } };
    expect(pickAgyAccount({ project, global: { agyAccount: NEW }, legacy: " ", legacySource: "overlay" })).toBe(OLD);
    expect(pickAgyAccount({ project, global: { agyAccount: NEW }, legacy: "", legacySource: "runtime" })).toBe(OLD);
  });
});
