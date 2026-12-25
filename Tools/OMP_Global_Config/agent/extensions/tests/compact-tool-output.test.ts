import { afterAll, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, unlink, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCompactionV2RequestFromBody } from "@oh-my-pi/pi-agent-core/compaction/compaction-v2-streaming";
import { createInitialAssistantMessage } from "@oh-my-pi/pi-ai/providers/assistant-stream";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { loadExtensions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { outputMeta, postProcessToolResult } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { OutputSink } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";

const cwd = process.cwd();
const loaded = await loadExtensions([import.meta.resolveSync("../compact-tool-output.ts")], cwd);
const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, SessionManager.inMemory(cwd), {} as never);
const model = getBundledModel<"openai-codex-responses">("openai-codex", "gpt-6.3-astra");
runner.initialize(loaded.runtime, { getModel: () => model } as never);
runner.onError(error => { throw new Error(error.error); });
const input = { command: "bun test" };
const event = { type: "tool_result", toolCallId: "call_1", toolName: "bash", isError: false, input } as const;
const content = (text: string) => [{ type: "text" as const, text }];
const status = "\n\nCommand exited with code 0";
const warning = "warning: retrying temporary worker connection\r\n";
const block = "request: retry\n  at worker.ts:53\n  at pool.ts:11\n";

// Decode exactly what the marker tells the reader, independently of the run finder.
function expand(text: string) {
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    const match = /^\[repeat previous (\d+) line\(s\) (\d+) more times; original: local:\/\/7.log:raw\]$/.exec(line);
    if (!match) lines.push(line);
    else {
      const previous = lines.slice(-Number(match[1]));
      for (let i = 0; i < Number(match[2]); i++) lines.push(...previous);
    }
  }
  return lines.join("\n");
}

async function payloads(text: string) {
  const call = createInitialAssistantMessage(model.api, model.provider, model.id);
  call.content.push({ type: "toolCall", id: event.toolCallId, name: "bash", arguments: input });
  call.stopReason = "toolUse";
  const body = await buildTransformedCodexRequestBody(model, { messages: [call, {
    role: "toolResult", toolCallId: event.toolCallId, toolName: "bash", content: content(text), isError: false, timestamp: 1,
  }] }, { reasoning: "high" });
  const compact = buildCompactionV2RequestFromBody(model, body);
  return [JSON.stringify(body.input), JSON.stringify(compact.prefix.input)];
}

test("SDK: one complete spill, independent head/tail runs and smaller Codex and V2 inputs", async () => {
  expect(loaded.errors).toEqual([]);
  expect([...loaded.extensions[0]!.handlers.keys()].sort()).toEqual(["tool_result", "turn_start"]);
  const dir = await mkdtemp(join(tmpdir(), "compact-output-"));
  const path = join(dir, "7.log");
  try {
    const raw = "START\n" + warning.repeat(100) + "ERROR retained first\n" + block.repeat(2200) + "ERROR retained last\n" + warning.repeat(100) + "END\n";
    const sink = new OutputSink({ allocateArtifact: async () => ({ id: "7", path }), headBytes: 16000 });
    sink.push(raw);
    const summary = await sink.dump();
    // The SDK normalizes CRLF on capture. The extension must preserve those stored bytes verbatim.
    const stored = await readFile(path, "utf8");
    expect(stored).toBe(raw.replaceAll("\r\n", "\n"));
    const meta = outputMeta().truncationFromSummary(summary, { direction: "tail" }).get();
    expect(meta?.truncation?.direction).toBe("middle");
    const source = await postProcessToolResult({ content: content(summary.output + status), details: { exitCode: 0, meta } }, "bash");
    const original = source.content[0]!;
    if (original.type !== "text") throw new Error("Missing SDK text");
    const before = original.text;
    const result = await runner.emitToolResult({ ...event, content: source.content, details: source.details });
    expect(result?.isError).toBe(false);
    expect(result?.details).toEqual(source.details);
    const first = result?.content?.[0];
    if (first?.type !== "text") throw new Error("Missing compressed preview");
    expect(original.text).toBe(before);
    expect(expand(first.text)).toBe(before);
    expect(await readFile(path, "utf8")).toBe(stored);
    for (const item of ["START", "ERROR retained first", "elided", "ERROR retained last", "END", status, "Read local://7.log for full output", "local://7.log:raw"]) {
      expect(first.text).toContain(item);
    }
    const base = await payloads(before);
    const folded = await payloads(first.text);
    for (const [index, serialized] of folded.entries()) {
      expect(serialized).toContain("ERROR retained last");
      expect(serialized.length).toBeLessThan(base[index]!.length / 4);
    }
    console.log("preview, Codex, V2 (chars):", [before.length, ...base.map(s => s.length)], "->", [first.text.length, ...folded.map(s => s.length)]);
  } finally {
    if (await Bun.file(path).exists()) await unlink(path);
    await rmdir(dir);
  }
});

const truncation = { artifactId: "7" };
const details = { exitCode: 0, meta: { truncation } };
const footer = status + "\n\n[Showing lines 100-400 of 400. Read local://7.log for full output]";
const body = warning.repeat(60) + block.repeat(74) + "request: retry\n  at worker.ts:53\n";
const sample = { ...event, details, content: content(body + footer) };

test("exact count, partial block, no stale reference or second folding", async () => {
  const result = await runner.emitToolResult(sample);
  const first = result?.content?.[0];
  if (first?.type !== "text") throw new Error("Missing compressed preview");
  expect(first.text).toContain("1 line(s) 59 more times");
  expect(first.text).toContain("3 line(s) 73 more times");
  expect(expand(first.text)).toBe(body + footer);
  expect(await runner.emitToolResult({ ...sample, content: [first] })).toBeUndefined();
  expect(await runner.emitToolResult({ ...sample, details: { exitCode: 0, meta: { truncation: { artifactId: "8" } } } })).toBeUndefined();
});

test("no unbacked, failed, raw, nested, async, sensitive, anchored, mixed or unique output is rewritten", async () => {
  for (const change of [
    { toolName: "read", input: { path: "local://7.log:raw" } }, { input: { command: "cat local://7.log:raw" } },
    { parentToolCallId: "eval" }, { isError: true }, { details: undefined }, { details: { exitCode: 0 } },
    ...[{ exitCode: 1 }, { timedOut: true }, { outputIncomplete: true }, { async: {} }, { service: {} }, { backgroundJobs: [{}] },
      { meta: { truncation, artifactError: "write" } }, { meta: { truncation: { ...truncation, artifactElidedBytes: 1 } } },
      { meta: { truncation, limits: { columnTruncated: {} } } }].map(override => ({ details: { ...details, ...override } })),
    { content: content(body) }, { content: [...sample.content, ...content("extra")] }, { content: content("[a.ts#1234]\n" + body + footer) },
    { content: content(body + "password=example" + footer) }, { content: content(Array.from({ length: 2000 }, (_, i) => `step ${i}`).join("\n") + footer) },
  ]) expect(await runner.emitToolResult({ ...sample, ...change })).toBeUndefined();
});

// ---- Unspilled 2-50KB output: store the original as a session spill first, then shorten ----------

const sessionRoot = await mkdtemp(join(tmpdir(), "compact-output-session-"));
afterAll(() => rm(sessionRoot, { recursive: true, force: true }));
async function persistentRunner(patch?: (manager: SessionManager) => void) {
  const manager = SessionManager.create(cwd, sessionRoot);
  patch?.(manager);
  const persisted = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, manager, {} as never);
  persisted.initialize(loaded.runtime, { getModel: () => model } as never);
  persisted.onError(error => { throw new Error(error.error); });
  return { manager, persisted };
}
const { manager, persisted } = await persistentRunner();
const spills = async () => (await readdir(manager.getArtifactManager().dir).catch(() => [] as string[])).filter(name => name.endsWith(".log")).length;
const emit = (command: string, text: string, extra: Record<string, unknown> = {}, target = persisted) =>
  target.emitToolResult({ ...event, input: { command }, details: { exitCode: 0 }, content: content(text), ...extra } as never);
const startTurn = (target = persisted) => target.emit({ type: "turn_start", turnIndex: 0, timestamp: 0 });
/** One result in a turn of its own. */
const run = async (command: string, text: string, extra: Record<string, unknown> = {}, target = persisted) => {
  await startTurn(target);
  return emit(command, text, extra, target);
};

/** Assert a rewrite whose recovery URL holds the exact original, and return the shortened text. */
async function recovered(command: string, text: string) {
  const before = await spills();
  const result = await run(command, text);
  const first = result?.content?.[0];
  if (first?.type !== "text") throw new Error(`no rewrite for ${command}`);
  const id = /local:\/\/(\d+)\.log/.exec(first.text)?.[1];
  expect(id).toBeDefined();
  expect(await readFile((await manager.getArtifactPath(id!))!, "utf8")).toBe(text);
  expect(await spills()).toBe(before + 1);
  const saved = Buffer.byteLength(text) - Buffer.byteLength(first.text);
  expect(saved >= 1024 || saved * 4 >= Buffer.byteLength(text)).toBe(true);
  expect(result?.details).toEqual({ exitCode: 0 });
  // Deterministic, one-shot: a rewritten result is never rewritten again.
  expect(await run(command, first.text)).toBeUndefined();
  return first.text;
}

const exit0 = "\n\nCommand exited with code 0";
const hex = (n: number, width: number) => n.toString(16).padStart(width, "0");
const templated = Array.from({ length: 200 }, (_, i) =>
  `2026-12-22T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.123Z INFO request ${hex(i, 8)}-0000-4000-8000-${hex(i * 7, 12)} handled at 0x7ffd${hex(i * 13, 8)}`).join("\n");
const passing = Array.from({ length: 300 }, (_, i) => `(pass) suite ${i % 9} > handles case ${i} [0.12ms]`).join("\n") +
  "\n\n 300 pass\n 2 skip\n 0 fail\n 900 expect() calls\nRan 302 tests across 12 files. [1.20s]" + exit0;

test("unspilled output: in-memory sessions are never rewritten; persisted spills hold the exact original", async () => {
  expect(SessionManager.inMemory(cwd).getArtifactsDir()).toBeNull();
  for (const [command, text] of [["bun run dev", templated + exit0], ["bun test", passing]]) {
    expect(await run(command, text, {}, runner)).toBeUndefined();
  }
  const folded = await recovered("bun run dev", templated + exit0);
  expect(folded).toContain("[similar lines: 198 more line(s) differing only in timestamps, ids or addresses; original: local://");
  expect(folded.split("\n").slice(0, 1)).toEqual(templated.split("\n").slice(0, 1));
  expect(folded).toContain(templated.split("\n").at(-1)!);
  expect(folded.endsWith(exit0)).toBe(true);
  // Exact repeats keep the decodable `:raw` marker; plain counters are significant and never fold.
  expect(await recovered("bun run dev", warning.repeat(80) + exit0)).toMatch(/^\[repeat previous 1 line\(s\) 79 more times; original: local:\/\/\d+\.log:raw\]$/m);
  expect(await run("bun run dev", Array.from({ length: 400 }, (_, i) => `step ${i} done`).join("\n"))).toBeUndefined();
});

test("all-passing test runners collapse to stats; any failure signal keeps the full output", async () => {
  const summary = await recovered("bun test", passing);
  for (const item of ["`bun test` passed", " 300 pass", " 2 skip", " 0 fail", "900 expect() calls", "Ran 302 tests", "Command exited with code 0"]) expect(summary).toContain(item);
  expect(summary).not.toContain("handles case 7 ");
  const pytest = Array.from({ length: 200 }, (_, i) => `tests/test_mod.py::test_case_${i} PASSED`.replace("PASSED", "ok")).join("\n") + "\n===== 200 passed, 1 warning in 2.31s =====" + exit0;
  expect(await recovered("python -m pytest -q", pytest)).toContain("200 passed, 1 warning");
  const cargo = Array.from({ length: 150 }, (_, i) => `test module::case_${i} ... ok`).join("\n") + "\n\ntest result: ok. 150 passed; 0 failed; 0 ignored" + exit0;
  expect(await recovered("cd crate && cargo test", cargo)).toContain("test result: ok. 150 passed");
  const before = await spills();
  for (const signal of ["(fail) suite > broken [1ms]", "FAIL src/a.test.ts", "AssertionError: expected 1", "Traceback (most recent call last):",
    "ERROR: database unavailable", "error: expect(received).toBe(expected)", "panic: runtime error", " 1 fail", "2 failed, 300 passed", "thread 'main' panicked at src/lib.rs",
    "failed: 1", "1 / 1 FAILED", "2 tests failed", "suite failing on retry", "errors=3"]) {
    const lines = passing.split("\n");
    lines.splice(150, 0, signal);
    expect(await run("bun test", lines.join("\n"))).toBeUndefined();
  }
  // Core stats survive however many noisy PASS lines precede them; noisy lines are capped.
  const noisy = Array.from({ length: 60 }, (_, i) => `--- PASS: TestCase${i} (0.00s)`).join("\n") + "\n" + passing;
  const noisyText = await recovered("bun test", noisy);
  expect(noisyText).toContain("Ran 302 tests across 12 files.");
  expect(noisyText.match(/--- PASS/g)?.length).toBe(20);
  // A pipeline reports the last stage's exit code, so it never gets the runner summary.
  expect(await run("bun test 2>&1 | tail -400", passing)).toBeUndefined();
  // Under `timeout` or behind `||` a runner can exit 0 unfinished; a termination diagnostic is a failure signal.
  const suites = Array.from({ length: 150 }, (_, i) => `PASS src/suite-${i}.test.ts`).join("\n");
  expect(await run("timeout -v 5s jest || true", `${suites}\ntimeout: sending signal TERM to command jest${exit0}`)).toBeUndefined();
  expect(await run("timeout 60 bun test", passing)).toBeUndefined();
  expect(await run("bun test || true", passing)).toBeUndefined();
  expect(await run("bun test", passing.replace(" 0 fail", " 0 fail\ntimeout: sending signal TERM to command bun"))).toBeUndefined();
  expect(await spills()).toBe(before + 1);
});

test("git, listing and search output keep summaries and samples; compound commands skip semantic filters", async () => {
  const status = "On branch main\nChanges not staged for commit:\n  (use \"git add <file>...\" to update what will be committed)\n" +
    Array.from({ length: 70 }, (_, i) => `\t${i % 5 ? "modified" : "deleted"}:   src/feature/module-${i}.ts`).join("\n") +
    "\n\nUntracked files:\n  (use \"git add <file>...\" to include in what will be committed)\n" +
    Array.from({ length: 40 }, (_, i) => `\tdocs/notes-${i}.md`).join("\n") + exit0;
  const statusText = await recovered("git status", status);
  expect(statusText).toContain("\t[62 more of 70 entries: 14 deleted, 56 modified]");
  expect(statusText).toContain("\t[32 more of 40 entries: 40 untracked]");
  expect(statusText).toContain("Untracked files:");
  const log = Array.from({ length: 40 }, (_, i) => `commit ${hex(i, 8)}${"a".repeat(32)}\nAuthor: Dev Person <dev@example.com>\nDate:   Mon Dec 21 10:${String(i).padStart(2, "0")}:00 2026 +0900\n\n    feat: change ${i}\n\n    Longer body explaining change ${i} in detail.\n    Second body line.\n`).join("\n") + exit0;
  const logText = await recovered("git log -40", log);
  expect(logText).toContain(`${hex(3, 8)}aaaa Mon Dec 21 10:03:00 2026 +0900 Dev Person feat: change 3\n${hex(4, 8)}aaaa`);
  expect(logText).not.toContain("Longer body");
  expect(await run("git log -p", log)).toBeUndefined();
  const ls = "total 400\n" + Array.from({ length: 80 }, (_, i) => `${i % 4 ? "-rw-r--r--" : "drwxr-xr-x"}  1 dev dev  ${1000 + i} Dec 22 10:00 entry-${i}`).join("\n") + exit0;
  expect(await recovered("ls -la", ls)).toContain("(20 dirs, 60 files, 0 links); showing the first 20");
  const find = Array.from({ length: 150 }, (_, i) => `./${["src", "tests", "docs"][i % 3]}/nested/file-${i}.ts`).join("\n") + exit0;
  const findText = await recovered("find . -name '*.ts'", find);
  expect(findText).toContain("    50  ./docs");
  const tree = ".\n" + Array.from({ length: 120 }, (_, i) => `│   ├── component-${i}.tsx`).join("\n") + "\n\n12 directories, 120 files" + exit0;
  expect(await recovered("tree src", tree)).toContain("12 directories, 120 files");
  const rg = Array.from({ length: 100 }, (_, i) => `src/file-${i % 10}.ts:${i + 1}:const value${i} = compute(${i});`).join("\n") + exit0;
  const rgText = await recovered("rg -n compute src", rg);
  // The exit notice is neither a match nor a path.
  expect(rgText).toContain("100 line(s) in 10 file(s)");
  expect(findText).toContain("find, 150 path(s) in 3 top-level group(s)");
  expect(rgText).toContain("    10  src/file-0.ts");
  // Two loud commands: no semantic filter even though one is a runner; silent `cd`/`export` do not count.
  expect(await run("bun test && git status", passing)).toBeUndefined();
  expect(await recovered("cd pkg && export CI=1 && bun test", passing)).toContain("`bun test` passed");
  // Pure repeated-line folding stays available for compound commands.
  expect(await recovered("bun install; bun run build", warning.repeat(80) + exit0)).toContain("[repeat previous 1 line(s) 79 more times");
});

test("env dumps are masked and never stored; unsafe or unbacked output passes byte-exact", async () => {
  const before = await spills();
  const masked = async (command: string, text: string) => {
    const first = (await run(command, text))?.content?.[0];
    if (first?.type !== "text") throw new Error(`not masked: ${command}`);
    expect(first.text).toContain("sensitive line(s) of an environment dump; the original output was not stored]");
    return first.text;
  };
  const env = ["HOME=/tmp/fixture", "GITHUB_TOKEN=ghp_abcdefghijklmnop1234", "OPENAI_API_KEY=sk-live-abcdefghijklmnop", "DB_PASSWORD=hunter2",
    "AUTH_HEADER=Bearer x", "AWS_CREDENTIAL_FILE=/x", "EMPTY_SECRET=", "PATH=/usr/bin", "NOTE=uses ghp_abcdefghijklmnopqrst inline"].join("\n");
  const maskedEnv = await masked("env", env + exit0);
  expect(maskedEnv).toContain("HOME=/tmp/fixture\nGITHUB_TOKEN=[masked]\nOPENAI_API_KEY=[masked]\nDB_PASSWORD=[masked]\nAUTH_HEADER=[masked]\nAWS_CREDENTIAL_FILE=[masked]\nEMPTY_SECRET=\nPATH=/usr/bin\nNOTE=[masked]");
  expect(maskedEnv).toContain("masked 6 sensitive line(s)");
  for (const secret of ["ghp_", "sk-live", "hunter2", "Bearer"]) expect(maskedEnv).not.toContain(secret);
  // A second pass is a no-op; an attacker value shaped like the placeholder is still replaced.
  expect(await run("env", maskedEnv)).toBeUndefined();
  expect(await masked("env", "GITHUB_TOKEN=[maskedXYZ]")).toStartWith("GITHUB_TOKEN=[masked]\n");
  expect(await masked("cd /tmp; printenv GITHUB_TOKEN", "[maskedXYZ]")).toStartWith("[masked]\n");
  // `printenv NAME` prints bare values: never parsed as KEY=value, masked by the requested name.
  expect(await masked("printenv HOME GITHUB_TOKEN", "/tmp/fixture\nfoo=bar\n")).toStartWith("/tmp/fixture\n[masked]\n");
  expect(await run("printenv HOME", "foo=bar\n")).toBeUndefined();
  // Multi-line values: continuation lines of a sensitive key are hidden, including KEY=value-looking ones.
  const multi = await masked("env", "SSH_PRIVATE_KEY=-----BEGIN-----\nMIIEsecretbody\nlower=looks-like-pair\nHOME=/tmp/fixture\nPLAIN=1");
  expect(multi).toStartWith("SSH_PRIVATE_KEY=[masked]\n[masked]\n[masked]\nHOME=/tmp/fixture\nPLAIN=1\n");
  // NUL (`env -0`) and lone CR separators.
  expect(await masked("env -0", "HOME=/x\0GITHUB_TOKEN=nulsecret\0")).not.toContain("nulsecret");
  expect(await masked("env", "HOME=/x\rAPI_KEY=crsecret")).not.toContain("crsecret");
  // Compound and nested dumps.
  expect(await masked("echo start && env && ls", "start\nDB_PASSWORD=hunter2\nREADME.md")).not.toContain("hunter2");
  const compound = await masked("cd /tmp; printenv GITHUB_TOKEN; echo done", "ghp_abcdefghijklmnop1234\ndone");
  expect(compound).toStartWith("[masked]\n[masked]\n");
  expect(await masked("bash -c 'env'", "AUTH=hunter2")).not.toContain("hunter2");
  expect(await masked("printenv | sort", env)).not.toContain("hunter2");
  // Nested `printenv NAME`: values cannot be attributed, so every line is hidden.
  expect(await masked("bash -c 'printenv GITHUB_TOKEN'", "foo=bar\n")).toStartWith("[masked]\n");
  // A NUL record keeps its embedded newline: the whole sensitive value is hidden, the next record is not.
  const nul = await masked("env -0", "GITHUB_TOKEN=first\nDATA=second\0HOME=/x\0");
  expect(nul).toStartWith("GITHUB_TOKEN=[masked]\nHOME=/x\n");
  expect(nul).not.toContain("second");
  // A NUL from another command never merges newline-separated env lines; comma-leading values are values.
  expect(await masked("env; git ls-files -z", "HOME=/x\nDB_PASSWORD=,demo\nfile.txt\0")).not.toContain("demo");
  // Compound or named NUL dumps cannot be attributed: every record is hidden.
  expect(await masked("cd /tmp && env -0", "GITHUB_TOKEN=first\nDATA=second\0HOME=/x\0")).toStartWith("[masked]\n[masked]\n[masked]\n");
  expect(await masked("printenv -0 MISSING DB_PASSWORD", "first\nsecond\0")).toStartWith("[masked]\n[masked]\n");
  expect(await masked("printenv -0 MULTI GITHUB_TOKEN MISSING", "m1\nm2\0tok\0")).not.toMatch(/m1|m2|tok/);
  expect(await run("rg environ src", "src/config.py:use environ here\n".repeat(100))).toBeUndefined();
  // `env -u NAME` / `env -C DIR` are dumps; `env -u NAME command` is still a prefix.
  expect(await masked("env -u LANG", "GITHUB_TOKEN=abc\nHOME=/x")).toStartWith("GITHUB_TOKEN=[masked]\nHOME=/x\n");
  expect(await masked("env -C /tmp", "GITHUB_TOKEN=abc")).toStartWith("GITHUB_TOKEN=[masked]\n");
  expect(await run("env -u LANG", "BANNER=ready\n" + "ready\n".repeat(500) + exit0)).toBeUndefined();
  // A dump with nothing sensitive passes through, and is still never stored even when foldable.
  expect(await run("env", Array.from({ length: 200 }, () => "PLAIN_VALUE=" + "v".repeat(40)).join("\n"))).toBeUndefined();
  // `env VAR=x command` / `env -u NAME command` run a command; they are not dumps.
  expect(await recovered("env CI=1 bun run dev", templated + exit0)).toContain("[similar lines: ");
  expect(await recovered("env -u LANG bun run dev", templated + exit0)).toContain("[similar lines: ");
  expect(await spills()).toBe(before + 2);
});

test("unsafe, file-body or unbacked output passes byte-exact and stores nothing", async () => {
  const before = await spills();

  const big = templated + exit0;
  const broken = await persistentRunner(target => { target.saveArtifact = async () => { throw new Error("disk full"); }; });
  const released = await persistentRunner(target => { target.saveArtifact = async () => undefined; });
  for (const [command, text, extra, target] of [
    ["cat app.log", big], ["tail -n 400 app.log", big], ["command cat app.log", big], ["find . -name '*.log' -exec cat {} +", big],
    ["find . -name '*.log' -exec head -n 50 {} +", big], ["ls *.log | xargs head", big], ["sudo tail -n 5 app.log", big], ["sudo -n tail -n 400 app.log", big], ["sudo -k head app.log", big], ["FOO=1 nice -n 5 sed -n 1,500p app.log", big], ["bash -c 'head app.log'", big],
    ["echo $(cat app.log)", big], ["bun run dev :raw", big], ["bun run dev", `${big}\npassword=example`],
    ["bun run dev", `${big}\nAPI_TOKEN=abc123`], ["bun run dev", `${big}\n  apiKey: "abc123"`], ["bun run dev", `${big}\nAuthorization: Bearer abc`],
    ["bun run dev", `${big}\ndebug: dbPassword=abc`], ["while IFS= read -r line; do echo \"$line\"; done < app.log", warning.repeat(80) + exit0],
    [": | npm run build; ls", Array.from({ length: 150 }, (_, i) => `building module ${i}`).join("\n") + "\nimportant diagnostic\nfile.ts" + exit0],
    ["bun run dev", `[src/a.ts#AB12]\n${big}`], ["bun run dev", templated.slice(0, 1500)], ["bun run dev", (templated + "\n").repeat(4)],
    ["bun run dev", `${big}\n[see local://3.log for full output] original: local://3.log`],
    ["bun run dev", big, { isError: true }], ["bun run dev", big, { details: { exitCode: 1 } }], ["bun run dev", big, { details: { exitCode: 0, timedOut: true } }],
    ["bun run dev", big, { parentToolCallId: "eval" }], ["bun run dev", big, { details: { exitCode: 0, meta: { truncation: { artifactElidedBytes: 1 } } } }],
    ["bun run dev", big, {}, broken.persisted], ["bun run dev", big, {}, released.persisted],
  ] as const) expect(await run(command, text, extra ?? {}, target ?? persisted)).toBeUndefined();
  // The SDK spill path keeps its own contract, but file bodies are never folded there either.
  for (const command of ["cat app.log", "command cat app.log", "find . -exec cat {} +", "while IFS= read -r line; do echo \"$line\"; done < app.log"]) {
    expect(await runner.emitToolResult({ ...sample, input: { command } })).toBeUndefined();
  }
  expect(await spills()).toBe(before);
});

// ---- One turn's results together ----------------------------------------------------------------

const source = (name: string, lines = 300) => Array.from({ length: lines }, (_, i) =>
  i % 50 === 0 ? `export function ${name}${i}() {` : `  const ${name}Value${i} = compute(${i}, "${name}");`).join("\n");
const textOf = (result: Awaited<ReturnType<typeof emit>>, original: string) => {
  const first = result?.content?.[0];
  return first?.type === "text" ? first.text : original;
};

test("parallel file dumps past the turn budget keep a head, an outline and an exact stored original", async () => {
  await startTurn();
  const texts = ["alpha", "beta", "gamma"].map(name => source(name) + exit0);
  const shown = await Promise.all(texts.map(async (text, i) => textOf(await emit(`sed -n '1,300p' src/${i}.ts | cat`, text), text)));
  // The first result fits and stays whole; the later ones share what is left.
  expect(shown[0]).toBe(texts[0]!);
  expect(shown.join("").length).toBeLessThan(28_000);
  const id = /local:\/\/(\d+)\.log:(\d+)-\d+\]/.exec(shown[2]!)!;
  expect(await readFile((await manager.getArtifactPath(id[1]!))!, "utf8")).toBe(texts[2]!);
  // The first hidden line is the one the notice names, and the outline points into the hidden part.
  const lines = texts[2]!.split("\n");
  expect(shown[2]).toContain(`${lines[Number(id[2]) - 2]}\n[compact-tool-output: `);
  expect(shown[2]).toContain("251: export function gamma250() {");
  expect(shown[2]).toEndWith(exit0);
  // The next turn starts over.
  expect(await run("cat src/a.ts", texts[0]!)).toBeUndefined();
});

test("short parallel reads share the turn budget; the visible head and recovered range rebuild each fragment", async () => {
  await startTurn();
  const texts = Array.from({ length: 24 }, (_, i) => source(`slice${i}`, 40) + exit0);
  const shown = await Promise.all(texts.map(async (text, i) => textOf(await emit(`sed -n '1,40p' src/${i}.ts`, text), text)));
  expect(shown[0]).toBe(texts[0]!);
  expect(shown.join("").length).toBeLessThan(texts.join("").length * 0.8);
  for (const [i, preview] of shown.entries()) {
    if (preview === texts[i]) continue;
    const match = /local:\/\/(\d+)\.log:(\d+)-(\d+)\]/.exec(preview)!;
    const stored = await readFile((await manager.getArtifactPath(match[1]!))!, "utf8");
    expect(stored).toBe(texts[i]!);
    const missing = stored.split("\n").slice(Number(match[2]) - 1, Number(match[3])).join("\n");
    expect(preview.replace(/\[compact-tool-output: .+\]/, missing)).toBe(stored);
    expect(await emit("cat src/a.ts", preview)).toBeUndefined();
  }
  expect(await run("cat src/a.ts", texts[0]!)).toBeUndefined();
});

test("a hidden search reports its matches per file, and a partial failure inside it stays visible", async () => {
  await startTurn();
  await emit("ignored", "x".repeat(20_000), { toolName: "read", input: { path: "a.ts" }, details: {} });
  const hits = Array.from({ length: 200 }, (_, i) => `src/file-${i % 4}.ts:${i + 1}:  const value${i} = compute(${i});`);
  hits.splice(150, 0, "rg: missing/dir: No such file or directory (os error 2)");
  const text = hits.join("\n") + exit0;
  const shown = textOf(await emit("rg -n compute src missing/dir; git log --oneline -3", text), text);
  expect(shown.length).toBeLessThan(5_000);
  expect(shown).toMatch(/\n +\d+ {2}src\/file-0\.ts\n/);
  expect(shown).toContain("151: rg: missing/dir: No such file or directory (os error 2)");
});

test("lines that look like credentials stay in the result and never reach the stored copy", async () => {
  await startTurn();
  await emit("cat src/a.ts", source("first", 400));
  const lines = source("second").split("\n");
  lines[200] = "  dbToken: hunter2,";
  lines[210] = "  authSecret:";
  lines[211] = "    plainvalue,";
  const text = lines.join("\n");
  const shown = textOf(await emit("cat src/b.ts", text), text);
  const stored = await readFile((await manager.getArtifactPath(/local:\/\/(\d+)\.log/.exec(shown)![1]!))!, "utf8");
  for (const line of [201, 211, 212]) expect(shown).toContain(`${line}: ${lines[line - 1]}`);
  expect(stored).not.toMatch(/hunter2|plainvalue/);
  // The stored copy and the kept lines rebuild the original.
  const kept = new Map([...shown.matchAll(/^(\d+): (.*)$/gm)].map(match => [Number(match[1]), match[2]!]));
  expect(stored.split("\n").map((line, i) => line.startsWith("[line kept") ? kept.get(i + 1) : line).join("\n")).toBe(text);
  // A value the shared secret rule recognizes keeps the whole result as it is, stored nowhere.
  const before = await spills();
  await startTurn();
  await emit("cat src/a.ts", source("first", 400));
  expect(await emit("cat src/b.ts", `${text}\n  password: hunter2`)).toBeUndefined();
  expect(await spills()).toBe(before);
});

test("errors, test and build output, logs with failures, instructions and other tools stay whole over the budget", async () => {
  const plain = source("body"), failed = `${plain}\n(fail) keeps the total\nExpected: 1\nReceived: 2`;
  const before = await spills();
  for (const [command, text, extra] of [
    ["cat src/a.ts", plain, { isError: true }], ["cat src/a.ts", plain, { details: { exitCode: 1 } }], ["cat src/a.ts", plain, { parentToolCallId: "eval" }],
    ["cat src/a.ts; bun test", plain, {}], ["bun run build | tail -300", plain, {}], ["set +e; bun run typecheck", plain, {}], ["cat a.ts && $(which bun) test", plain, {}],
    ["cat a.ts & bun test", plain, {}], ["bash -c 'bun test'", plain, {}], ["cat <<E | bun -\nx\nE", plain, {}], ["git apply x.patch; cat src/a.ts", plain, {}],
    ["cat /tmp/run.log", failed, {}], ["cat out/test-results", failed, {}], ["cat captured", failed, {}],
    ["tail -300 build.out", `${plain}\n2 checks failed`, {}], ["cat captured", `${plain}\nsrc/a.ts(3,1): error TS2304: Cannot find name 'x'.`, {}],
    ["cat rule://task-guard", plain, {}], ["cat ~/.omp/agent/rules/verdict.md", plain, {}], ["cat rules/verdict.md", plain, {}], ["cat AGENTS.md", plain, {}], ["cat local://4.log", plain, {}],
    ["cat doc/review-1.json", plain, {}], ["cat src/a.ts :raw", plain, {}],
    ["", plain, { toolName: "cross_review", input: { action: "review" }, details: {} }], ["", plain, { toolName: "read", input: { path: "a.ts:1-300" }, details: {} }],
  ] as const) {
    await startTurn();
    await emit("cat src/first.ts", "y".repeat(20_000));
    expect({ command, changed: (await emit(command, text, extra)) !== undefined }).toEqual({ command, changed: false });
  }
  expect(await spills()).toBe(before);
});

const overBudget = async (command: string, text: string, extra: Record<string, unknown> = {}) => {
  await startTurn();
  await emit("cat src/first.ts", "y".repeat(20_000));
  return emit(command, text, extra);
};

test("short fragments keep uncertain commands, diagnostics, credentials and edit evidence unspilled", async () => {
  const text = source("piece", 40);
  const before = await spills();
  for (const [command, body, extra] of [
    ["cat data", text, { isError: true }], ["cat data", text, { details: { exitCode: 1 } }],
    ["cat data", text, { toolName: "read", input: { path: "src/a.ts" } }], ["cat data", `[a.ts#AB12]\n${text}`, {}],
    ["cat data", `${text}\n{"status":"error"}`, {}], ["cat data", `${text}\n  dbToken: example`, {}],
    ["cat .env", text, {}], ["head -40 private.pem", text, {}], ["rg --pre helper term data", text, {}],
    ["cat data", `${text}\n2 checks failed`, {}], ["cat local://1.log", text, {}], ["sed -n '1,40e' data", text, {}],
    ["cat data; bun test", text, {}], ["cat data", "short\n".repeat(60), {}], ["cat data", "x".repeat(2000), {}],
  ] as const) expect(await overBudget(command, body, extra)).toBeUndefined();
  expect(await spills()).toBe(before);
});

test("short chains of plain lookups are budgeted; a chain with anything else stays whole", async () => {
  const text = source("chain", 40) + exit0;
  for (const command of [
    "sed -n '1,20p' src/a.ts; grep -n chain src/b.ts", "cd src && head -40 a.ts && echo '=== b ===' && cat b.ts", "wc -l a.ts\nsed -n 1,40p a.ts",
    "rg -n chain src 2>/dev/null | head -40; ls src",
    "cd src; rg -n 'lookup|search' a.ts b.ts | cat; ls; rg -n 'model' b.ts -r 'pick' | cat",
  ]) {
    const shown = textOf(await overBudget(command, text), text);
    const match = /local:\/\/(\d+)\.log:(\d+)-(\d+)\]/.exec(shown);
    expect({ command, shortened: match !== null }).toEqual({ command, shortened: true });
    const stored = await readFile((await manager.getArtifactPath(match![1]!))!, "utf8");
    expect(stored).toBe(text);
  }
  const before = await spills();
  for (const [command, body] of [
    ["cat a.ts; make", text], ["cat a.ts || head -5 b.ts", text], ["cat a.ts | sh", text], ["cat a.ts | head -5 | sh", text], ["cat a.ts > b.ts; cat b.ts", text],
    ["rg 'foo|bar' a.ts | cat other.ts", text], ["rg 'a|b' a.ts | sed 's/a/b/e' | cat", text],
    ["cat a.ts & head b.ts", text], ["cat a.ts; grep \"x;y\" b.ts", text], ["echo a; ls src", text], ["cat $(ls); head b.ts", text], ["cat a.ts; git diff", text],
    ["cat a.ts; cat b", `${text}\ncat: b: No such file or directory`], ["cat a.ts; grep x d", `${text}\ngrep: d: Is a directory`],
  ] as const) expect({ command, changed: (await overBudget(command, body)) !== undefined }).toEqual({ command, changed: false });
  expect(await spills()).toBe(before);
});

test("source that only looks like a failure or a credential list is budgeted, and shell notices stay", async () => {
  const plain = source("body");
  const notices = `\n\n[took 6.10s]\n[next call: cwd → /tmp/elsewhere]${exit0}`;
  const failing = plain.replace("bodyValue7 ", "failed ");
  const secrets = plain.split("\n").map((line, i) => i % 5 === 1 ? `  key: item.id, // field ${i} ${"-".repeat(60)}` : line).join("\n");
  for (const [command, text] of [
    ["cat src/types.ts", `${plain}\n  error: string | null;\n    error: { code: 1 },`], ["git -C . log --oneline -3; cat src/a.ts", failing],
    ["cat src/a.ts", secrets], ["cat $(rg -l 'body' src)", plain], ["command cat src/a.ts", plain], ["cat app/api/skills/route.ts", plain], ["pwd; cat src/a.ts", plain],
  ] as const) {
    const shown = textOf(await overBudget(command, text + notices), text + notices);
    expect({ command, shorter: shown.length < text.length - 2_000 }).toEqual({ command, shorter: true });
    expect(shown).toEndWith(notices);
  }
  for (const [command, text] of [
    ["cat captured", `${plain}\n  error: connection refused`], ["cat captured", `${plain}\n    TypeError: x is not a function`], ["cat captured", `${plain}\nerror: bad,`],
    ["cat $(bun test)", plain], ["$(echo bun) test", plain], ["command bun test", plain], ["cat rules/{a.ts,verdict.md}", plain], ["cat rules/a.ts; cat rules/verdict.md", plain],
    ["cat run.log; git log -3", failing],
  ] as const) expect({ command, changed: (await overBudget(command, text)) !== undefined }).toEqual({ command, changed: false });
});

test("an indented error line is never hidden, whatever punctuation ends it", async () => {
  for (const line of ["  error: file not found;", "  error: Bad input,", "  TypeError: value must be one of [", "    error: string | null;"]) {
    const text = "plain source\n".repeat(2400) + `${line}\n` + "plain source\n".repeat(1500) + exit0;
    // Not a code file: it may be a captured run, so everything stays.
    expect({ line, changed: (await overBudget("cat captured", text)) !== undefined }).toEqual({ line, changed: false });
    const shown = textOf(await overBudget("cat source.ts", text), text);
    expect(shown.length).toBeLessThan(5_000);
    expect(shown).toContain(`\n2401: ${line}\n`);
  }
});

test("a result the core already spilled or column-cut points into the core's artifact with its line numbers", async () => {
  const cut = async (raw: string, options: Record<string, unknown>, override: Record<string, unknown> = {}) => {
    const path = join(sessionRoot, "9.log");
    const sink = new OutputSink({ allocateArtifact: async () => ({ id: "9", path }), ...options });
    sink.push(raw);
    const summary = await sink.dump();
    const meta = { ...outputMeta().truncationFromSummary(summary, { direction: "tail" }).get(), ...override };
    const built = await postProcessToolResult({ content: content(summary.output + exit0), details: { exitCode: 0, meta } }, "bash");
    const block = built.content[0]!;
    if (block.type !== "text") throw new Error("Missing SDK text");
    return { text: block.text, details: built.details, stored: (await readFile(path, "utf8")).split("\n") };
  };
  const before = await spills();
  const raw = source("big", 3000);
  const middle = await cut(raw, { headBytes: 20_000 });
  expect(middle.text).toContain("ln elided…]");
  const shown = textOf(await overBudget("cat src/*.ts", middle.text, { details: middle.details }), middle.text);
  expect(shown.length).toBeLessThan(6_000);
  const range = /lines (\d+)-(\d+)\b.*local:\/\/9\.log:(\d+)-(\d+)/.exec(shown)!;
  const next = Number(range[3]);
  expect(Number(range[1])).toBe(next);
  expect(Number(range[2])).toBe(middle.stored.length);
  expect(Number(range[4])).toBe(Math.min(next + 199, middle.stored.length));
  expect(shown).toContain(`${middle.stored[next - 2]}\n[compact-tool-output: `);
  const outline = [...shown.matchAll(/^(\d+): (.*)$/gm)];
  expect(outline.some(row => Number(row[1]) > 2000)).toBe(true);
  for (const row of outline) expect(middle.stored[Number(row[1]) - 1]).toBe(row[2]!);
  expect(shown).not.toContain("Showing lines");

  const lines = source("wide").split("\n");
  lines[3] = `const wide = "${"w".repeat(2000)}";`;
  const wide = await cut(lines.join("\n"), { maxColumns: 768 });
  const wideShown = textOf(await overBudget("cat src/wide.ts", wide.text, { details: wide.details }), wide.text);
  expect(wideShown.length).toBeLessThan(wide.text.length - 2_000);
  expect(wideShown).toContain("local://9.log:raw:4-4 to read line 4 whole");

  // An artifact that is not the whole original cannot replace it.
  const truncation = (middle.details as { meta: { truncation: object } }).meta.truncation;
  for (const meta of [{ truncation: { ...truncation, artifactElidedBytes: 1 } }, { truncation: { ...truncation, artifactId: undefined } }, { truncation, minimized: {} }]) {
    expect(await overBudget("cat src/*.ts", middle.text, { details: { exitCode: 0, meta } })).toBeUndefined();
  }
  expect(await spills()).toBe(before);
});
