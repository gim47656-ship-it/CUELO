import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createAssistantMessageEventStream, type AssistantMessage, type Message } from "@oh-my-pi/pi-ai";
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager, Settings } from "@oh-my-pi/pi-coding-agent";
import { initializeExtensions } from "@oh-my-pi/pi-coding-agent/modes/runtime-init";
import { printedLines } from "../lib/printed-lines";

const FILE = "/repo/src/app/[id]/page.ts";
const LINES = ["import a", "function run() {", "  const value = 1;", "}", "", "export { run };"];
const lines = (command: string, text: string, cwd = "/repo") => printedLines(FILE, LINES, [{ command, cwd, text }]).sort();
const HERE = "/repo/src/app/[id]";

test("numbered rows of grep, cat -n and nl count, by path or by the command that names the file", () => {
  expect(lines("rg -n value src", "src/app/[id]/page.ts:3:  const value = 1;\nsrc/other.ts:4:}")).toEqual([3]);
  expect(lines("cd src && rg -n -C1 value .", "./app/[id]/page.ts-2-function run() {\n./app/[id]/page.ts:3:  const value = 1;\n./app/[id]/page.ts-4-}")).toEqual([2, 3, 4]);
  expect(lines("rg -n value /repo/src", "/repo/src/app/[id]/page.ts:3:  const value = 1;", "/")).toEqual([3]);
  expect(lines("rg -n 'value|run' 'src/app/[id]/page.ts'", "2:function run() {\n3:  const value = 1;\n6:export { run };")).toEqual([2, 3, 6]);
  expect(lines("cat -n page.ts", "     1\timport a\n     2\tfunction run() {\n     3\t  const value = 1;\n     4\t}\n     5\t\n     6\texport { run };\n", HERE)).toEqual([1, 2, 3, 4, 5, 6]);
  const spaced = { command: "rg -n value src", cwd: "/repo", text: "src/my app/page.ts:3:  const value = 1;" };
  expect(printedLines("/repo/src/my app/page.ts", LINES, [spaced])).toEqual([3]);
  const quoting = { command: "grep -n TODO notes.txt", cwd: "/repo", text: "1:TODO notes.txt:42: check" };
  expect(printedLines("/repo/notes.txt", ["TODO notes.txt:42: check"], [quoting])).toEqual([1]);
});

test("changed, cut, renumbered, unnumbered and foreign rows do not count", () => {
  expect(lines("rg -n value src", "src/app/[id]/page.ts:3:  const value = 2;")).toEqual([]);
  expect(lines("rg -n value src", "src/app/[id]/page.ts:3:  const val…")).toEqual([]);
  expect(lines("rg -n value src", "src/app/[id]/page.ts:2:  const value = 1;")).toEqual([]);
  expect(lines("sed -n 3p page.ts", "  const value = 1;", HERE)).toEqual([]);
  // The file's own text looks like a numbered row.
  expect(lines("head -1 page.ts", "3:  const value = 1;", HERE)).toEqual([]);
  // The same name in another folder, whether the row or the command names it.
  expect(lines("rg -n value old", "old/app/[id]/page.ts:3:  const value = 1;")).toEqual([]);
  expect(lines("grep -n value old/page.ts", "3:  const value = 1;", HERE)).toEqual([]);
  expect(lines("cd old && grep -n value page.ts", "3:  const value = 1;", HERE)).toEqual([]);
  expect(lines("cd old && grep -Hn value page.ts", "page.ts:3:  const value = 1;", HERE)).toEqual([]);
  // Which folder the row came from is unclear, or the numbers are the file's own text.
  expect(lines("cd old && grep -Hn value src/app/[id]/page.ts; cd ..", "src/app/[id]/page.ts:3:  const value = 1;")).toEqual([]);
  expect(lines("(cd old; grep -Hn value src/app/[id]/page.ts)", "src/app/[id]/page.ts:3:  const value = 1;")).toEqual([]);
  expect(lines("grep -H '^3:' src/app/[id]/page.ts", "src/app/[id]/page.ts:3:  const value = 1;")).toEqual([]);
  expect(lines("cat -n other.ts", "     3\t  const value = 1;", HERE)).toEqual([]);
  // Another file's rows in the same output: only punctuation agrees, or one row of the run differs.
  expect(lines("cat -n page.ts other.ts", "     4\t}", HERE)).toEqual([]);
  expect(lines("cat -n page.ts other.ts", "     3\t  const value = 1;\n     4\t};", HERE)).toEqual([]);
});

const NOTES = "[id]/notes.txt";

/** Runs `steps` as the model's tool calls in a real session with the real read, bash and edit tools; returns each result. */
async function session(steps: (tag: string) => [name: string, args: Record<string, unknown>][]) {
  const root = mkdtempSync(join(tmpdir(), "printed-lines-"));
  const auth = await AuthStorage.create(join(root, "agent.db"));
  const registry = new ModelRegistry(auth, join(root, "models.yml"));
  registry.registerProvider("lines-test", {
    api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", apiKey: "local",
    models: [{ id: "m", name: "m", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1024 }],
  });
  const model = registry.find("lines-test", "m")!;
  mkdirSync(join(root, "[id]"));
  writeFileSync(join(root, NOTES), Array.from({ length: 200 }, (_, i) => `entry ${i + 1}`).join("\n") + "\n");
  const results: string[] = [];
  try {
    const { session } = await createAgentSession({
      cwd: root, agentDir: root, model, modelRegistry: registry, sessionManager: SessionManager.inMemory(root),
      settings: Settings.isolated({ "compaction.enabled": false, "edit.mode": "hashline" }), disableExtensionDiscovery: true,
      preloadedExtensionPaths: [resolve(import.meta.dir, "../apply-refused-edit.ts")], bindProcessState: false,
      enableMCP: false, enableLsp: false, skipPythonPreflight: true, skills: [], rules: [], contextFiles: [], toolNames: ["read", "bash", "edit"],
    });
    const fail = (error: unknown) => { throw error; };
    await initializeExtensions(session, { reportSendError: (_action, error) => fail(error), reportRuntimeError: fail });
    session.agent.streamFn = ((_model: unknown, context: { messages: Message[] }) => {
      const done = context.messages.filter((message) => message.role === "toolResult")
        .map((message) => (message.content as { text?: string }[]).map((block) => block.text ?? "").join("\n"));
      results.splice(0, results.length, ...done);
      const tag = done.join("\n").match(/(?<=notes\.txt#)[0-9A-F]{4}(?=\])/g)?.at(-1) ?? "";
      const step = steps(tag)[done.length];
      const message: AssistantMessage = {
        role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: step ? "toolUse" : "stop",
        content: step ? [{ type: "toolCall", id: `call-${done.length}`, name: step[0], arguments: { i: "Testing", ...step[1] } }] : [{ type: "text", text: "done" }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => { stream.push({ type: "done", reason: step ? "toolUse" : "stop", message }); stream.end(); });
      return stream;
    }) as never;
    try { await session.prompt("Edit the notes."); } finally { await session.dispose(); }
    return { results, text: readFileSync(join(root, NOTES), "utf8") };
  } finally {
    auth.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const read: [string, Record<string, unknown>] = ["read", { path: `${NOTES}:1-5` }];

test("an edit applies at once on a line a command printed, and is still refused beside it", async () => {
  const shown = await session((tag) => [read, ["bash", { command: "grep -n 'entry 120$' '[id]/notes.txt'" }], ["edit", { input: `[${NOTES}#${tag}]\nPUT 120.=120:\n+changed` }]]);
  expect(shown.results[2]).not.toContain("refused");
  expect(shown.text).toContain("entry 119\nchanged\nentry 121\n");
  const beside = await session((tag) => [read, ["bash", { command: "grep -n 'entry 120$' '[id]/notes.txt'" }], ["edit", { input: `[${NOTES}#${tag}]\nPUT 121.=121:\n+changed` }]]);
  expect(beside.results[2]).toContain("refused by edit-unseen-lines");
  expect(beside.text).not.toContain("changed");
});

test("rows printed before the file changed do not count", async () => {
  const stale = await session((tag) => [read, ["bash", { command: "grep -n 'entry 120$' '[id]/notes.txt'; sed -i 's/^entry 120$/entry new/' '[id]/notes.txt'" }], read,
    ["edit", { input: `[${NOTES}#${tag}]\nPUT 120.=120:\n+changed` }]]);
  expect(stale.results[3]).toContain("refused by edit-unseen-lines");
  expect(stale.text).toContain("entry 119\nentry new\nentry 121\n");
});
