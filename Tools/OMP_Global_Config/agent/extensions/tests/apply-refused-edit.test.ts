import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool, getEditStore } from "@oh-my-pi/pi-coding-agent/edit";
import applyRefusedEdit, { RESEND, RESEND_NOTE } from "../apply-refused-edit";

type Args = Record<string, unknown>;
type Handler = (event: Args, ctx: unknown) => { block?: boolean; input?: Args; content?: { text: string }[] } | undefined;

const roots: string[] = [];
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));

// The core's own edit tool, so its wording and its record of shown lines are the real ones. Lines 1-5 of every file were displayed.
function workspace(...files: string[]) {
  const cwd = mkdtempSync(join(tmpdir(), "refused-edit-"));
  roots.push(cwd);
  const session = new Proxy({ cwd, hasUI: false, settings: Settings.isolated({}), enableLsp: false, getSessionFile: () => null } as Args,
    { get: (target, key) => target[key as string] });
  const tool = new EditTool(session as never, "hashline");
  const text = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
  const tags = files.map((file) => {
    writeFileSync(join(cwd, file), text);
    return getEditStore(session as never).recordSnapshot(join(cwd, file), text, [1, 2, 3, 4, 5]);
  });
  const hooks = new Map<string, Handler>();
  applyRefusedEdit({ on: (name: string, handler: Handler) => hooks.set(name, handler) } as unknown as ExtensionAPI);
  let calls = 0;
  const edit = async (input: string, agent = "Main", event: Args = {}) => {
    const ctx = { agent: { id: agent } };
    const call = hooks.get("tool_call")!({ toolName: "edit", input: { input, i: "note" } }, ctx);
    if (call?.block) return "blocked";
    const args = call?.input ?? { input, i: "note" };
    const result = await tool.execute("call", args as never);
    const content = result.content as { type: string; text: string }[];
    const ended = { toolName: "edit", toolCallId: `call-${++calls}`, isError: result.isError === true };
    const changed = hooks.get("tool_result")!({ ...ended, input: args, content, details: result.details, ...event }, ctx);
    hooks.get("tool_execution_end")!({ ...ended, result }, ctx);
    return (changed?.content ?? content).map((block) => block.text).join("\n");
  };
  return { edit, tags, disk: (file: string) => readFileSync(join(cwd, file), "utf8") };
}

test("one word applies the refused edit after its lines were shown, once", async () => {
  const w = workspace("a.txt", "b.txt");
  const batch = `[a.txt#${w.tags[0]}]\nPUT 30.=30:\n+changed a\n[b.txt#${w.tags[1]}]\nPUT >40:\n+added b`;
  const refusal = await w.edit(batch);
  expect(refusal).toStartWith("[refused by edit-unseen-lines] Not executed.");
  expect(refusal).toContain("line 30");
  expect(refusal).toEndWith(RESEND_NOTE);
  expect(w.disk("a.txt")).not.toContain("changed a");
  expect(await w.edit(` ${RESEND}\n`)).not.toContain("refused");
  expect(w.disk("a.txt")).toContain("line 29\nchanged a\nline 31");
  expect(w.disk("b.txt")).toContain("line 40\nadded b\nline 41");
  expect(await w.edit(RESEND)).toBe("blocked");
});

test("only the same agent's last refusal is kept, and none that would fail again or belongs to a kernel", async () => {
  const w = workspace("a.txt");
  const put = (line: number, body: string) => `[a.txt#${w.tags[0]}]\nPUT ${line}.=${line}:\n+${body}`;
  await w.edit(put(20, "from main"));
  await w.edit(put(50, "from maker"), "Maker");
  await w.edit(RESEND, "Maker");
  expect(w.disk("a.txt")).toContain("line 49\nfrom maker\nline 51");
  expect(w.disk("a.txt")).not.toContain("from main");
  const other = workspace("a.txt", "b.txt");
  const kernel = await other.edit(`[a.txt#${other.tags[0]}]\nPUT 20.=20:\n+x`, "Main", { parentToolCallId: "eval-1" });
  expect(kernel).toContain("refused by edit-unseen-lines");
  expect(kernel).not.toContain(RESEND_NOTE);
  // The second file's edit changes nothing, so the batch fails however often it is sent. One word must not bring back the edit before it.
  expect(await other.edit(`[a.txt#${other.tags[0]}]\nPUT 25.=25:\n+older`)).toEndWith(RESEND_NOTE);
  const noop = await other.edit(`[a.txt#${other.tags[0]}]\nPUT 30.=30:\n+y\n[b.txt#${other.tags[1]}]\nPUT 2.=2:\n+line 2`);
  expect(noop).toContain("refused by edit-unseen-lines");
  expect(noop).not.toContain(RESEND_NOTE);
  expect(await other.edit(RESEND)).toBe("blocked");
  expect(other.disk("a.txt")).not.toContain("older");
});
