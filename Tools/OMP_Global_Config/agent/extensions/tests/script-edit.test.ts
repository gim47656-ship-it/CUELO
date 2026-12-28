import { expect, test } from "bun:test";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createScriptEdit, editsByScript } from "../script-edit";

type Handler = (event: Record<string, unknown>, ctx: unknown) => unknown;
const edit = "python3 - <<'E'\np='a.ts'; s=open(p).read()\ns=s.replace('old','new')\nopen(p,'w').write(s)\nE";

function harness(kind = "main", model = "claude-opus-5-6", branch: unknown[] = []) {
  const handlers: Record<string, Handler[]> = {};
  const sent: unknown[] = [];
  let clock = 0;
  createScriptEdit(() => clock)({
    on: (name: string, handler: Handler) => { (handlers[name] ??= []).push(handler); },
    sendMessage: (_message: unknown, options: unknown) => { sent.push(options); },
  } as unknown as ExtensionAPI);
  const ctx = { agent: { kind }, model: { id: model }, isIdle: () => false, sessionManager: { getSessionId: () => "s", getBranch: () => branch } };
  const emit = (name: string, event = {}) => { for (const handler of handlers[name] ?? []) handler(event, ctx); };
  emit("session_start");
  emit("agent_start");
  return {
    sent,
    wait(minutes: number) { clock += minutes * 60_000; },
    run(toolName: string, input: Record<string, unknown>, changes: unknown = [{ tool: "edit", args: { path: "/repo/a.ts" } }]) {
      emit("tool_result", { toolName, toolCallId: "t", input, details: { changes } });
    },
  };
}

test("text replaced through a script counts, reads and CP949 files do not", () => {
  for (const code of [edit, "sed -i 's/a/b/' x.ts", "cd x && sed -E -i 's/a/b/' y", "p.write_text(re.sub('a','b',t))", "writeFileSync(f, s.replaceAll('a','b'))"]) {
    expect(editsByScript(code)).toBe(true);
  }
  for (const code of ["sed -n '1,9p' x.ts", "print(open(p).read().replace('a','b'))", "open('/tmp/out.json','w').write(data)",
    "b=open(p,'rb').read(); open(p,'wb').write(b.replace(a,n.encode('cp949')))", "rg -n 'sed' ."]) {
    expect(editsByScript(code)).toBe(false);
  }
});

test("Opus 5.6 Main is reminded from bash and eval, at most once in ten minutes", () => {
  const h = harness();
  h.run("bash", { command: "ls" });
  // A throwaway script, a data dump or a new file is not a file edited the long way.
  for (const changes of [undefined, [], [{ tool: "edit", args: { path: "/tmp/probe.ts" } }], [{ tool: "write", args: { path: "/repo/new.ts" } }]]) h.run("bash", { command: edit }, changes ?? null);
  expect(h.sent).toEqual([]);
  h.run("eval", { code: edit });
  expect(h.sent).toEqual([{ deliverAs: "aside" }]);
  h.wait(9);
  h.run("bash", { command: edit });
  expect(h.sent).toHaveLength(1);
  h.wait(1);
  h.run("bash", { command: edit });
  expect(h.sent).toHaveLength(2);
});

test("the ten minutes carry over a restart", () => {
  const h = harness("main", "claude-opus-5-6", [{ type: "custom_message", customType: "script-edit", timestamp: new Date(0).toISOString() }]);
  h.wait(9);
  h.run("bash", { command: edit });
  expect(h.sent).toEqual([]);
  h.wait(1);
  h.run("bash", { command: edit });
  expect(h.sent).toHaveLength(1);
});

test("Makers and other models are left alone", () => {
  for (const h of [harness("sub"), harness("main", "gpt-6.3-astra")]) {
    h.run("bash", { command: edit });
    expect(h.sent).toEqual([]);
  }
});
