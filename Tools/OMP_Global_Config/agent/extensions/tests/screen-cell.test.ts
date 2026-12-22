import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { authoredCell, authoredMessages, guardCell } from "../../cuelo-plugins/screen-fast-path/cell";
import { settle } from "../../cuelo-plugins/screen-fast-path/settle";
import { Automation } from "../../cuelo-plugins/screen-fast-path/automation";

const marker = "0337ef41-d871-472e-96ed-08055999e987";
const base = { python: false, lookup: "{app:'anydesk'}", marker, permitted: { match: true, pattern: String.raw`any\s*desk|remote\s+(?:pc)` } };
const open = "const w=await computer.window({app:'anydesk'}); ";
const wait = (ms: number) => `await new Promise(r=>setTimeout(r,${ms})); `;

test("the model is shown the cell it wrote, without checks or receipts", () => {
  const read = open + "await w.screenshot()";
  expect(authoredCell(guardCell(read, base))).toBe(read);
  const py = "w = await computer.window(app='anydesk')\nawait w.screenshot()";
  expect(authoredCell(guardCell(py, { ...base, python: true, lookup: "app='anydesk'" }))).toBe(py);
  const spaced = "const w=await computer.window( {app:'anydesk'} ); await w.screenshot()";
  expect(authoredCell(guardCell(spaced, base))).toBe(spaced);
  const act = open + "await w.click(1,2); await new Promise((done) => setTimeout(done, 4000)); await w.screenshot()";
  const guarded = guardCell(act, { ...base, viewer: "77:5" });
  expect(guarded).toContain("computer.window('77')");
  expect(guarded).toContain("_settle(w, 4000)");
  expect(authoredCell(guarded)).toBe(act);
  const typed = open + "await w.type(\"window('77')\")";
  expect(authoredCell(guardCell(typed, { ...base, viewer: "77:5" }))).toBe(typed);
  // Copies a model wrote before this change go too; a cell that uses the checked window keeps its line.
  const pinned = act.replace("{app:'anydesk'}", "'77'");
  const copy = "const _cuelo_o1 = await computer.window('77'); if (_cuelo_o1.id + ':' + _cuelo_o1.pid !== '77:5') throw Error('identity changed: read this window before input');\n";
  expect(authoredCell(guardCell(copy + pinned, { ...base, lookup: "'77'", viewer: "77:5" }))).toBe(pinned);
  expect(authoredCell(copy + "await _cuelo_o1.click(1,2)")).toBe(copy + "await _cuelo_o1.click(1,2)");
  expect(authoredCell("console.log(1)")).toBe("console.log(1)");
});

test("router rewrites for AX and bound cells are undone as well", () => {
  const ax = '// cuelo-ax {"xid":12,"pid":34,"action":"press","target":"Save","verify":"Saved"}';
  const local = new Automation("리눅스 앱", () => {}).call({ toolName: "eval", toolCallId: "1", input: { language: "js", code: ax } }) as { input: { code: string } };
  expect(local.input.code).toContain("computer.run(");
  expect(authoredCell(local.input.code)).toBe(ax);
  const router = new Automation("AnyDesk", () => {});
  const find = { window: "AnyDesk", xid: 77, pid: 5 };
  router.screen("1", find);
  router.screenResult("1", find, { code: 0, stderr: "" });
  const bound = "win = 1\nawait reader.run_bound(computer, win, steps, identity=label)";
  const run = router.call({ toolName: "eval", toolCallId: "2", input: { language: "py", code: bound } }) as { input: { code: string } };
  expect(run.input.code).toContain("identity changed");
  expect(authoredCell(run.input.code)).toBe(bound);
  const shown = (code: string, text: string) => authoredMessages([
    { role: "assistant", content: [{ type: "toolCall", id: "a", name: "eval", arguments: { code } }] },
    { role: "toolResult", toolCallId: "a", content: [{ type: "text", text }] },
  ])![1].content;
  expect(shown(local.input.code, `${marker}:miss`)).toEqual([{ type: "text", text: "miss" }]);
  expect(shown(run.input.code, `output\n${marker}:verified\n`)).toEqual([{ type: "text", text: "output\n" }]);
});

test("message rewriting is stable and leaves other messages alone", () => {
  const code = guardCell(open + "await w.screenshot()", base);
  const messages = [
    { role: "user", content: "hi" },
    { role: "assistant", content: [{ type: "thinking", text: "t" }, { type: "toolCall", id: "a", name: "eval", arguments: { language: "js", code } }] },
    { role: "toolResult", toolCallId: "a", content: [{ type: "text", text: `${marker}:77:5\nscreenshot 77 900×520` }, { type: "image" }] },
    { role: "toolResult", toolCallId: "b", content: [{ type: "text", text: `${marker}:77:5` }] },
  ];
  const before = JSON.stringify(messages);
  const shown = authoredMessages(messages)!;
  expect(JSON.stringify(messages)).toBe(before);
  expect(JSON.stringify(shown)).not.toContain("_cuelo_");
  expect(shown[2].content).toEqual([{ type: "text", text: "screenshot 77 900×520" }, { type: "image" }] as never);
  expect(shown[0]).toBe(messages[0]);
  expect(shown[3]).toBe(messages[3]);
  expect(JSON.stringify(authoredMessages(messages))).toBe(JSON.stringify(shown));
  expect(authoredMessages(shown)).toBeUndefined();
});

test("only a wait between an input and the same window's screenshot is shortened", () => {
  const settles = (body: string, extra = {}) => guardCell(open + body, { ...base, viewer: "77:5", ...extra }).includes("_settle(");
  expect(settles("await w.type('a(b); it\\'s'); " + wait(2000) + "await w.screenshot()")).toBe(true);
  expect(settles("await w.click(1,2,{count:3})\n" + wait(2000) + "\nconst s = await w.screenshot()")).toBe(true);
  expect(settles("await w.click(1,2); await w.press('enter'); " + wait(2000) + "await w.screenshot();\n")).toBe(true);
  for (const body of [
    "await w.click(1,2); " + wait(2000) + "await w.click(3,4); await w.screenshot()",
    wait(40000) + "await w.screenshot(); await w.click(1,2)",
    "await w.click(1,2); " + wait(500) + "await w.screenshot()",
    "await w.click(1,2); " + wait(2000) + "await v.screenshot()",
    "await w.click(1,2); " + wait(2000) + "await w.screenshot(); await w.click(3,4)",
    "if (false) await w.click(1,2); " + wait(2000) + "await w.screenshot()",
    "false && await w.click(1,2); " + wait(2000) + "await w.screenshot()",
    "for (const x of [])\nawait w.click(x,2); " + wait(2000) + "await w.screenshot()",
  ]) expect(settles(body)).toBe(false);
  expect(settles("computer.run(async({desktop})=>{await w.click(1,2); " + wait(2000) + "await w.screenshot()})")).toBe(false);
  expect(settles("await w.click(1,2); " + wait(2000) + "await w.screenshot()", { viewer: undefined })).toBe(false);
});

/** A window whose picture depends on the time since it was opened. */
async function screen(dir: string, id: string, paint: (ms: number) => { block?: number; caret?: boolean }) {
  const start = performance.now();
  let shots = 0;
  return {
    id,
    shots: () => shots,
    screenshot: async () => {
      const { block = 0, caret } = paint(performance.now() - start);
      const raw = Buffer.alloc(200 * 601);
      raw.fill(block, 0, block ? 9_000 : 0);
      if (caret) raw.fill(9, 90_000, 90_030);
      const data = deflateSync(raw);
      const png = Buffer.alloc(8 + 12 + data.length);
      png.writeUInt32BE(data.length, 8);
      png.write("IDAT", 12, "latin1");
      data.copy(png, 16);
      const path = join(dir, `${id}-${shots++}.png`);
      await writeFile(path, png);
      return { path };
    },
  };
}

test("the wait ends when the window has reacted and gone quiet, and never before", async () => {
  const dir = await mkdtemp(join(tmpdir(), "screen-cell-"));
  const timed = async (win: Parameters<typeof settle>[0], limit = 3_000) => {
    const start = performance.now();
    const text = await settle(win, limit);
    return { ms: performance.now() - start, text };
  };
  let flips = 0;
  try {
    const [late, still, busy, caret, flip, slow, denied] = await Promise.all([
      timed(await screen(dir, "late", (ms) => ({ block: ms > 1_000 ? 5 : 0, caret: Math.floor(ms / 300) % 2 === 0 }))),
      timed(await screen(dir, "still", () => ({ block: 7 }))),
      timed(await screen(dir, "busy", (ms) => ({ block: 1 + Math.floor(ms / 150) }))),
      timed(await screen(dir, "caret", (ms) => ({ caret: Math.floor(ms / 300) % 2 === 0 }))),
      timed(await screen(dir, "flip", () => ({ block: 1 + (flips++ % 2) }))),
      timed({ screenshot: () => new Promise(() => {}) }, 1_000),
      timed({ screenshot: async () => { throw Error("UserIntervened: the user kept typing"); } }, 1_000),
    ]);
    expect(late.text).toContain("settled after");
    expect(late.ms).toBeGreaterThan(1_800);
    expect(late.ms).toBeLessThan(2_700);
    for (const full of [still, busy, caret, flip]) {
      expect(full.text).toBe("waited the full 3s");
      expect(full.ms).toBeGreaterThan(2_950);
      expect(full.ms).toBeLessThan(3_500);
    }
    expect(slow.ms).toBeGreaterThan(950);
    expect(slow.ms).toBeLessThan(1_300);
    expect(slow.text).toContain("timed out");
    // The reason reaches the router, which stops input on it.
    expect(denied.text).toContain("UserIntervened");
    expect(denied.ms).toBeGreaterThan(950);
    expect(await readdir(dir)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 20_000);

test("a stop or an unanswered look while waiting blocks the next input", () => {
  for (const reason of ["looking at the window failed: PermissionDenied", "looking at the window timed out"]) {
    const router = new Automation("AnyDesk", () => {});
    const call = (id: string, code: string) => router.call({ toolName: "eval", toolCallId: id, input: { language: "js", code } }) as { block?: boolean; input?: { code: string } };
    const receipt = (cell: { input?: { code: string } }) => `${cell.input!.code.match(/'([0-9a-f-]{36}):'/)![1]}:77:5\n`;
    const read = call("1", open + "await w.screenshot()");
    router.result("1", false, () => receipt(read) + "screenshot 77 900×520", undefined);
    const act = call("2", open + "await w.click(1,2); " + wait(2000) + "await w.screenshot()");
    expect(act.input!.code).toContain("_settle(");
    router.result("2", false, () => `${receipt(act)}waited the full 2s; ${reason}\nscreenshot 77 900×520`, undefined);
    expect(call("3", open + "await w.click(1,2)").block).toBe(true);
  }
});
