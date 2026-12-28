import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createScreenFastPath } from "../../cuelo-plugins/screen-fast-path/index";
import { allowingFailure, asksCoordinates, displayProblem, SYSTEM_BLOCK } from "../../cuelo-plugins/screen-fast-path/policy";
import { SUPER_MODE_HEADER } from "../lib/super-mode";
import { ensureReady, MODEL_FILES, type Ready, type Run, type SetupDeps } from "../../cuelo-plugins/screen-fast-path/setup";

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const X11 = { DISPLAY: ":0", XDG_SESSION_TYPE: "x11" };

/** ensureReady 시험용 setup 층: 파이썬 환경만 있는 것처럼 꾸민다(실제 설치·다운로드를 하지 않는다). */
function readySetup(): SetupDeps {
  const dir = mkdtempSync(join(tmpdir(), "screen-fast-"));
  scratch.push(dir);
  mkdirSync(join(dir, "env", "bin"), { recursive: true });
  writeFileSync(join(dir, "env", "bin", "python"), "");
  return {
    pythonEnv: join(dir, "env"),
    modelsDir: join(dir, "models"),
    run: async () => ({ code: 0, stdout: "", stderr: "" }),
    download: async (url) => new TextEncoder().encode(url),
  };
}

type HookResult = { block?: boolean; reason?: string; additionalContext?: string; systemPrompt?: string[]; message?: unknown } | undefined;
type Handler = (event: unknown, ctx?: unknown) => HookResult;
type ToolDef = { execute: (id: string, params: unknown, signal: unknown, update: unknown, ctx: unknown) => Promise<{ content: { text: string }[] }> };

function harness(options: { env?: Record<string, string | undefined>; finds?: Run[]; prepare?: () => Promise<Ready>; platform?: string; live?: boolean } = {}) {
  const handlers = new Map<string, Handler>();
  let tool: ToolDef | undefined;
  const logs: Record<string, unknown>[] = [];
  const calls: object[] = [];
  const queue = [...(options.finds ?? [])];
  createScreenFastPath({
    env: options.env ?? X11,
    platform: options.platform ?? "linux",
    prepare: options.prepare ?? (async () => ({ python: "/fake/python", modelsDir: "/fake/models", steps: [] })),
    find: options.live ? undefined : async (_ready, args) => {
      calls.push(args);
      return queue.shift() ?? { code: 0, stdout: "", stderr: "" };
    },
    log: (record) => logs.push(record),
  })({
    zod: z,
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerTool: (definition: ToolDef) => { tool = definition; },
  } as unknown as ExtensionAPI);
  const ctx = { sessionManager: { getSessionId: () => "s1" } };
  // branch는 뿌리부터 잎까지의 세션 기록이다. 훅은 잎에서 parentId를 따라 올라간다.
  const branchContext = (branch: Record<string, unknown>[]) => {
    const entries = branch.map((entry, i) => ({ ...entry, id: `e${i}`, parentId: i ? `e${i - 1}` : null }));
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    return { sessionManager: { getSessionId: () => "s1", getLeafEntry: () => entries.at(-1), getEntry: (id: string) => byId.get(id) } };
  };
  return {
    logs,
    calls,
    shutdown: () => handlers.get("session_shutdown")!({}),
    read: (path: string, session: unknown = ctx) => handlers.get("tool_call")!({ toolName: "read", input: { path } }, session),
    find: async (params: Record<string, unknown>, session: unknown = ctx) =>
      (await tool!.execute("c1", params, undefined, undefined, session)).content[0].text,
    beforeStart: (reason: string, prompt: string, branch: Record<string, unknown>[] = []) =>
      handlers.get("before_agent_start")!({ reason, prompt, systemPrompt: ["base"] }, branchContext(branch)),
    toolResult: (toolName: string, input: Record<string, unknown>, branch: Record<string, unknown>[] = []) =>
      handlers.get("tool_result")!({ toolName, input }, branchContext(branch)),
  };
}

test("preserves step and click receipts beyond the match display limit", async () => {
  const stdout = "1 2 1 OK\n".repeat(151) + "step 2: full 4ms\n3 4 1 Next\nclicked 3 4";
  const h = harness({ finds: [{ code: 0, stderr: "", stdout }] });
  const result = await h.find({ steps: [{ find: "OK" }, { click: "Next" }] });
  expect(result).toContain("152개");
  expect(result).toContain("clicked 3 4");
  expect(result).toContain("1개 더 있음");
});

describe("screen-fast-path read guard", () => {
  test("blocks image questions that ask a vision model for click coordinates", () => {
    const h = harness();
    const questions = [
      "로그인 버튼의 좌표를 알려줘", "어디를 클릭해야 해?", "'서버 시작' 버튼 클릭할 위치", "확인 버튼 위치 알려주면 누를게",
      "Give pixel coordinates of OK", "Where should I click to open it?", "return x,y of the icon",
      "Give the screen position of the OK button so I can click it",
    ];
    for (const q of questions) {
      const result = h.read(`/tmp/shot.png?q=${encodeURIComponent(q)}`);
      expect(result?.block).toBe(true);
      expect(result?.reason).toContain("lab_screen_find");
      expect(result?.reason).toContain("vm-desktop.sh");
    }
    expect(h.logs.filter((log) => log.event === "blocked")).toHaveLength(questions.length);
  });

  test("lets ocr reads, plain reads and descriptive questions through", () => {
    const h = harness();
    expect(h.read("/tmp/shot.png?ocr=화면 글자 전부")).toBeUndefined();
    expect(h.read("/tmp/shot.png")).toBeUndefined();
    expect(h.read("/tmp/shot.png?q=오류 메시지가 뭐라고 써 있어?")).toBeUndefined();
    expect(h.read("/tmp/shot.png?q=버튼들 위치가 가운데 정렬돼 있나?")).toBeUndefined();
    expect(h.read("/tmp/notes.txt?q=좌표")).toBeUndefined();
    expect(asksCoordinates("레이아웃이 깨졌는지 봐 줘")).toBe(false);
    expect(asksCoordinates("Describe the pixel art style")).toBe(false);
    expect(asksCoordinates("Is the logo position centred?")).toBe(false);
  });

  test("allows a coordinate question only for the target lab_screen_find failed on", async () => {
    const h = harness({ finds: [{ code: 3, stdout: "", stderr: "no text matches '서버 시작'" }] });
    const text = await h.find({ window: "AnyDesk", find: "서버 시작" });
    expect(text).toContain("결과 없음");
    expect(h.read("/tmp/a.png?q=서버 시작 버튼 좌표 알려줘")).toEqual({ additionalContext: expect.stringContaining("허용") });
    expect(h.logs.some((log) => log.event === "allowed")).toBe(true);
    // 다른 대상, 다른 세션은 여전히 막는다.
    expect(h.read("/tmp/a.png?q=브라우저 열기 좌표 알려줘")?.block).toBe(true);
    expect(h.read("/tmp/a.png?q=서버 시작 버튼 좌표 알려줘", { sessionManager: { getSessionId: () => "s2" } })?.block).toBe(true);
  });

  test("matches failed targets exactly: same png path, any word of a window regex, nothing for an untargeted miss", async () => {
    const h = harness({ finds: [
      { code: 3, stdout: "", stderr: "no text recognised" },
      { code: 3, stdout: "", stderr: "" },
      { code: 2, stdout: "", stderr: "no visible window" },
    ] });
    expect(await h.find({})).toContain("좌표 질문은 열리지 않는다");
    expect(h.read("/tmp/unrelated.png?q=Delete button coordinates")?.block).toBe(true);
    await h.find({ png: "/tmp/A.png" });
    expect(h.read("/tmp/A.png?q=OK coordinates")).toHaveProperty("additionalContext");
    expect(h.read("/tmp/a.png?q=OK coordinates")?.block).toBe(true);
    expect(h.read("/tmp/a b.png?q=OK coordinates")?.block).toBe(true);
    await h.find({ window: "^(AnyDesk|Remmina)$" });
    expect(h.read("/tmp/shot.png?q=AnyDesk 창의 확인 버튼 좌표")).toHaveProperty("additionalContext");
  });

  test("a successful find forwards leading dashes and does not unlock coordinate questions", async () => {
    const h = harness({ finds: [{ code: 0, stdout: "100 200 0.98 서버 시작\n", stderr: "" }] });
    expect(await h.find({ window: "AnyDesk", find: "-서버 시작" })).toContain("100 200 0.98 서버 시작");
    expect(h.calls).toEqual([{ window: "AnyDesk", find: "-서버 시작" }]);
    expect(h.read("/tmp/a.png?q=서버 시작 버튼 좌표")?.block).toBe(true);
  });

  test("validates the entire batch before input and preserves omitted nth", async () => {
    const h = harness();
    for (const params of [
      { window: "demo", steps: [{ type: "abc", verify: "Guard" }] },
      { window: "demo", steps: [{ type: "a\n", verify: "Guard", roi: { x: 0, y: 0, width: 10, height: 20 } }] },
      { png: "a.png", steps: [{ click: "GO" }] },
      { steps: [{ click: "GO" }, { find: "x", waitMs: 4 }] },
      { steps: [{ click: "GO" }, { click: " " }] },
      { steps: [{ click: "GO", nth: 0 }] },
      { steps: [{ verify: "OK" }], click: "GO" },
      { steps: Array(17).fill({ click: "GO" }) },
      { png: "a.png", clickTemplate: "x" }, { findTemplate: "x", click: "y" },
      { threshold: .9, find: "x" }, { clickTemplate: "x", threshold: .49 },
      { steps: [{ verifyTemplate: "x", threshold: 1 }] }, { steps: [{ waitChange: false }] },
      { steps: [{ waitChange: true, waitMs: 1 }] }, { steps: [{ waitChange: true, timeoutMs: 30001 }] },
      { steps: [{ waitChange: true, nth: 2 }] }, { steps: [{ findTemplate: "x", timeoutMs: 100 }] },
      { steps: [{ verify: "x", threshold: .9 }] }, { steps: [{ verifyTemplate: "x", clickTemplate: "y" }] },
      { steps: [{ waitChange: true }], findTemplate: "x" },
    ]) await h.find(params);
    expect(h.calls).toHaveLength(0);
    const params = { window: "demo", steps: [{ click: "GO" }, { waitMs: 5 }, { verify: "OK" }] };
    await h.find(params);
    expect(h.calls).toEqual([params]);
  });

  test("capture failure unlocks only the failed target", async () => {
    const h = harness({ finds: [{ code: 4, stderr: "MIT-SHM unavailable", stdout: "" }] });
    await h.find({ find: "Alpha" });
    expect(h.read("a.png?q=Alpha coordinates")).toHaveProperty("additionalContext");
    expect(h.read("a.png?q=Other coordinates")?.block).toBe(true);
  });

  test("an unlocated crash cannot unlock the first successful label", async () => {
    const h = harness({ finds: [{ code: -1, stderr: "worker exited", stdout: "" }] });
    await h.find({ steps: [{ find: "Alpha" }, { verify: "Beta" }] });
    expect(h.read("a.png?q=Alpha coordinates")?.block).toBe(true);
  });

  test("safety stops never open the coordinate fallback", async () => {
    const h = harness({ finds: [{ code: 5, stderr: "ambiguous", stdout: "11 22 1 OK" }] });
    expect(await h.find({ click: "OK" })).toContain("11 22 1 OK");
    expect(h.read("a.png?q=OK coordinates")?.block).toBe(true);
  });

  test("adds the guide as a hidden message for screen requests, never as system text", () => {
    const h = harness();
    // Words about screens in code, the web or a saved picture ask for no window.
    for (const prompt of ["Explain binary search.", "설정 화면 글자 크기를 키워줘", "브라우저에서 이 사이트 로그인이 되는지 확인해줘", "이 스크린샷 보고 고쳐줘", "Fix the loading screen.",
      "로그인하면 오류 창 떠서 안 돼", "Take a look at the settings screen.", "In the attached screenshot the menu is misaligned. Fix the CSS.", "In that screenshot the button is cut off."]) {
      expect(h.beforeStart("prompt", prompt), prompt).toBeUndefined();
    }
    for (const prompt of ["윈보트에서 앱 열어줘", "원격 창에서 확인해줘", "컴퓨터유즈로 확인해", "확인 버튼 눌러줘", "화면 캡처해서 보여줘", "지금 창 캡쳐해봐", "스샷 좀 떠줘", "스크린샷 보여줘",
      "Take a screenshot of the app.", "Capture a screenshot of the active window.", "Screenshot the current window.", "Can you screenshot the current window?", "Open it and screenshot the window.",
      "Capture the whole screen."]) {
      expect(h.beforeStart("prompt", prompt), prompt).toBeDefined();
    }
    // The super mode header mentions screens; only the user's own words count.
    expect(h.beforeStart("prompt", `${SUPER_MODE_HEADER}\n\nExplain binary search.`)).toBeUndefined();
    expect(h.beforeStart("prompt", `${SUPER_MODE_HEADER}\n\nOpen the AnyDesk window.`)).toBeDefined();
    expect(h.beforeStart("revive", "Open the AnyDesk window.")).toBeUndefined();
    expect(h.beforeStart("prompt", "Open the AnyDesk window.")).toEqual({
      message: {
        customType: "screen-fast-path-guide", content: expect.stringContaining("lab_screen_find"),
        display: false, attribution: "agent",
      },
    });
  });

  test("does not resend the guide still in context, but resends it after compaction or /clear", () => {
    const h = harness();
    const first = h.beforeStart("prompt", "Open the AnyDesk window.") as { message: { customType: string; content: string } };
    const sent = { type: "custom_message", ...first.message };
    const user = { type: "message", message: { role: "user", content: "Click the OK button in AnyDesk." } };
    expect(h.beforeStart("prompt", "Click the OK button in AnyDesk.", [sent, user])).toBeUndefined();
    expect(h.beforeStart("prompt", "Click the OK button in AnyDesk.", [sent, { type: "compaction" }, user])).toEqual(first);
    expect(h.beforeStart("prompt", "Click the OK button in AnyDesk.", [sent, { type: "reset_boundary" }, user])).toEqual(first);
  });

  test("screen tool results reuse either guide across requests and on a fresh plugin instance", () => {
    const h = harness();
    const promptGuide = { type: "custom_message", customType: "screen-fast-path-guide", content: SYSTEM_BLOCK };
    const toolGuide = { type: "message", message: { role: "developer", content: [{ type: "text", text: `another notice\n\n${SYSTEM_BLOCK}` }] } };
    const user = { type: "message", message: { role: "user", content: "Continue." } };
    const find = { find: "OK", window: "demo" };
    expect(h.toolResult("lab_screen_find", find)).toEqual({ additionalContext: SYSTEM_BLOCK });
    expect(h.toolResult("eval", { language: "js", code: "await computer.windows()" })).toEqual({ additionalContext: SYSTEM_BLOCK });
    for (const path of ["unrelated.txt", "fixture.png", "fixture.png?ocr=OK"]) expect(h.toolResult("read", { path })).toBeUndefined();
    expect(h.toolResult("lab_screen_find", find, [promptGuide, user])).toBeUndefined();
    expect(harness().toolResult("lab_screen_find", find, [toolGuide, user])).toBeUndefined();
    expect(h.beforeStart("prompt", "Open the AnyDesk window.", [toolGuide, user])).toBeUndefined();
    expect(h.toolResult("lab_screen_find", find, [toolGuide, { type: "compaction" }, user])).toEqual({ additionalContext: SYSTEM_BLOCK });
    expect(h.toolResult("lab_screen_find", find, [promptGuide, { type: "reset_boundary" }, user])).toEqual({ additionalContext: SYSTEM_BLOCK });
  });
});

// Never send test input to the caller's desktop. Only the X server we start
// can supply the display number. Use already installed models, never download.
const python = join(homedir(), ".omp/python-env/bin/python");
const modelsDir = join(homedir(), ".omp/ocr-models");
const native = process.platform === "linux" && Bun.which("Xvfb") && Bun.which("xdotool")
  && existsSync(python) && MODEL_FILES.every(({ name }) => existsSync(join(modelsDir, name)));

test.skipIf(process.platform !== "linux" || !existsSync(python))("unchanged verify misses, codec noise and local templates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screen-icons-"));
  scratch.push(dir);
  const env = { ...process.env, DISPLAY: "", PYTHONPATH: join(import.meta.dir, "../../cuelo-plugins/screen-fast-path") };
  execFileSync(python, ["-B", "-c", `
import cv2, numpy as np
import screen_x11
from screen_find import Reader, execute
from unittest.mock import patch
from contextlib import nullcontext

icon = np.zeros((32, 32, 3), np.uint8)
cv2.circle(icon, (16, 16), 10, (220, 220, 220), -1)
frame = np.zeros((80, 160, 3), np.uint8)
frame[10:42, 4:36] = frame[10:42, 90:122] = icon
for name, image in [('icon', icon), ('frame', frame), ('flat', icon*0), ('tiny', icon[:7]), ('big', np.tile(icon, (4, 1, 1)))]:
    assert cv2.imwrite(name+'.png', image)
assert execute(Reader(None), {'png':'frame.png', 'clickTemplate':'icon.png'})['code'] == 2

class Frames:
    def __init__(self, images):
        self.images = iter(images)
    def geometry(self):
        return (0, 0, 160, 80)
    def check(self):
        pass
    def capture(self, rect):
        x, y, w, h = rect
        return next(self.images)[y:y+h, x:x+w].copy()

def poll(step, images, reader):
    with patch.object(screen_x11, 'Screen', return_value=nullcontext(Frames(images))):
        result = execute(reader, {'steps':[step]})
        assert result['code'] == 0, result
        return result['stdout']

blank = frame*0
roi = dict(x=0, y=0, width=50, height=50)
r = Reader(None)
def recognize(pixels):
    return [(20, 20, 1., 'ready')] if pixels.any() else []
with patch.object(r, 'read', side_effect=recognize) as full, patch.object(r, 'read_region', side_effect=lambda p,x,y: recognize(p)) as part:
    assert 'ready' in poll(dict(verify='ready', timeoutMs=1500, roi=roi), [blank]*6+[frame], r)
    assert (full.call_count, part.call_count) == (1, 2)
    assert 'roi-cache' in poll(dict(verify='ready', roi=roi), [frame], r)
    assert 'ready' in poll(dict(verify='ready', timeoutMs=1500), [blank]*3+[frame], r)
    assert full.call_count == 2
with patch.object(cv2, 'matchTemplate', wraps=cv2.matchTemplate) as match:
    assert '20 26' in poll(dict(verifyTemplate='icon.png', timeoutMs=1500), [blank]*3+[frame], r)
    assert match.call_count == 2
# A read-only hit can finish OCR late, but the matching frame must have arrived in time.
for late in ('capture', 'ocr', 'full-after-roi'):
    now = [0.]
    def captures():
        if late == 'full-after-roi':
            yield blank
        if late != 'ocr':
            now[0] = .51
        yield frame
    def read(pixels):
        now[0] = .52
        return recognize(pixels)
    reader = Reader(None)
    reader.read = read
    reader.read_region = lambda p,x,y: recognize(p)
    step = dict(verify='ready', timeoutMs=500)
    if late == 'full-after-roi':
        step['roi'] = roi
    with patch('screen_find.time.monotonic', side_effect=lambda: now[0]), patch.object(screen_x11, 'Screen', return_value=nullcontext(Frames(captures()))):
        result = execute(reader, {'steps':[step]})
    if late == 'ocr':
        assert result['code'] == 0 and 'ready' in result['stdout'], result
    else:
        assert result['code'] != 0 and 'verification timeout' in result['stderr'], result
        assert 'ready' not in result['stdout'], result
frames = iter([blank, blank+2, frame])
assert 'changed' in poll(dict(waitChange=True, roi=roi), frames, r)
assert next(frames, None) is None, 'codec noise passed as a change'
`], { cwd: dir, env, timeout: 5000 });
  const h = harness({ live: true, env, prepare: async () => ({ python, modelsDir, steps: [] }) });
  const png = join(dir, "frame.png");
  const find = (name: string) => h.find({ png, findTemplate: join(dir, `${name}.png`), threshold: .88 });
  try {
    expect((await find("icon")).split("\n").slice(1)).toEqual(["20 26 1.00 template", "106 26 1.00 template"]);
    writeFileSync(join(dir, "bad.png"), "not an image");
    for (const name of ["bad", "missing", "flat", "tiny", "big"]) expect(await find(name)).toContain("실패");
    expect(h.read(`${png}?q=coordinates`)?.block).toBe(true);
  } finally {
    h.shutdown();
  }
});

test.skipIf(!native)("registered tool: isolated X11 OCR, batch safety and pointer restoration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screen-live-"));
  scratch.push(dir);
  const server = spawn("Xvfb", ["-displayfd", "1", "-screen", "0", "1024x768x24", "-nolisten", "tcp"]);
  try {
    const display = String((await once(server.stdout, "data"))[0]).trim();
    expect(display).toMatch(/^\d+$/);
    const env = { ...process.env, DISPLAY: `:${display}`, XDG_SESSION_TYPE: "x11", GDK_BACKEND: "x11", TMPDIR: dir };
    const run = (...args: string[]) => execFileSync("xdotool", args, { env, encoding: "utf8" }).trim();
    const pointer = () => run("getmouselocation", "--shell").split("\n").slice(0, 2);
    const app = spawn("/usr/bin/python3", ["-u", "-c", `
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, GLib
# The cache assertion requires two identical frames, independent of OCR latency.
Gtk.Settings.get_default().set_property("gtk-cursor-blink", False)
Gtk.Settings.get_default().set_property("gtk-enable-animations", False)
w = Gtk.Window(title="IsolatedOCR")
w.move(40, 30)
box = Gtk.Box(spacing=36)
layout = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
layout.add(box)
entry = Gtk.Entry()
entry.connect("changed", lambda e: open("typed", "w").write(e.get_text()))
layout.add(entry)
w.add(layout)
def hit(button, index):
    with open("hits", "a") as f:
        f.write(str(index))
for i, text in enumerate(["ALPHA", "BRAVO", "RESET", "RESET"]):
    b = Gtk.Button()
    b.set_size_request(175, 100)
    label = Gtk.Label()
    label.set_markup('<span font="Sans Bold 24">' + text + '</span>')
    b.add(label)
    b.connect("clicked", hit, i)
    box.add(b)
w.show_all()
entry.grab_focus()
def change():
    import os
    if not os.path.exists("change"):
        return True
    entry.set_progress_fraction(0.8)
    return False
GLib.timeout_add(30, change)
GLib.timeout_add(150, lambda: print("ready"))
Gtk.main()
`], { cwd: dir, env, stdio: ["ignore", "pipe", "inherit"] });
    const h = harness({ live: true, env, prepare: async () => ({ python, modelsDir, steps: [] }) });
    const query = (steps: object[]) => h.find({ window: "^IsolatedOCR$", steps });
    const hits = () => readFileSync(join(dir, "hits"), "utf8");
    try {
      await once(app.stdout, "data");
      const id = run("search", "--onlyvisible", "--name", "^IsolatedOCR$");
      run("windowfocus", id);
      run("mousemove", "5", "500");
      const before = pointer();
      const nativePath = join(import.meta.dir, "../../cuelo-plugins/screen-fast-path");
      const probe = execFileSync(python, ["-B", "-c", `
from screen_x11 import Screen
import sys, os
def segments():
    with open('/proc/sysvipc/shm') as f:
        return [s.split()[1] for s in list(f)[1:] if s.split()[4] == str(os.getpid())]
with Screen(int(sys.argv[1]), True) as screen:
    rect = (0, 0, *screen.geometry()[2:])
    pixels = screen.capture(rect)
    # These plans must fail before even looking up focus or sending the first click.
    from screen_find import Reader, BoundStep, Target
    from types import SimpleNamespace
    import asyncio
    win = SimpleNamespace(id=sys.argv[1], pid=int(sys.argv[2]),
                          bounds=dict(zip(('x','y','width','height'), screen.geometry())))
    label = Target((0, 0, 175, 100), 'ALPHA')
    field = Target(label.rect, pixels[:100, :175])
    for text, guard, readback, reason in [
        ('7'+chr(10), field, Target(field.rect, '7'), 'safe input'),
        ('7', label, Target(field.rect, '7'), 'field guard'),
        ('7', field, Target((200, 0, 175, 100), '7'), 'guarded field'),
        ('7', field, Target(field.rect, '8'), 'guarded field'),
    ]:
        plan = [BoundStep(label, 'left'), BoundStep(label, 'type', guard, text), BoundStep(readback)]
        try:
            asyncio.run(Reader(None).run_bound(None, win, plan, identity=label))
        except ValueError as error:
            assert reason in str(error), error
        else:
            raise AssertionError('unsafe plan accepted')
    pixels[40:60, 60:80] ^= 255
    try:
        screen.click(70, 50, rect, pixels)
    except RuntimeError as e:
        assert 'pixels' in str(e), e
    else:
        raise AssertionError('accepted stale pixels')
    import screen_x11 as x
    other = x._XOpenDisplay(None)
    assert x._grab_pointer(other, x._XDefaultRootWindow(other), 0, 12, 1, 1, 0, 0, 0) == 0
    try:
        screen.click(70, 50, rect, screen.capture(rect))
    except RuntimeError as e:
        assert 'already grabbed' in str(e), e
        x._XSync(other, 0)
        assert x._XPending(other) == 0
    else:
        raise AssertionError('foreign grab accepted')
    finally:
        x._ungrab_pointer(other, 0)
        x._grab_key(other, x._keycode(other, ord('7')), 0, x._XDefaultRootWindow(other), 0, 1, 1)
        x._XSync(other, 0)
    try:
        screen.type_text("7", rect, screen.capture(rect))
    except RuntimeError as e:
        assert 'passive key grab' in str(e), e
        x._XSync(other, 0)
        assert x._XPending(other) == 0
    else:
        raise AssertionError('passive key grab accepted')
    finally:
        x._XCloseDisplay(other)
assert not segments(), segments()
print("released")
`, id, String(app.pid)], { cwd: nativePath, env, encoding: "utf8" });
      expect(probe.trim()).toBe("released");
      const first = await query([{ find: "ALPHA", roi: { x: 200, y: 0, width: 190, height: 100 } }]);
      expect(first).toContain("full");
      expect(first).toContain("ALPHA");
      const warm = await query([{ verify: "ALPHA" }]);
      expect(warm).toContain("cache");
      expect(await query([{ find: "BRAVO", roi: { x: 200, y: 0, width: 190, height: 100 } }])).toContain("roi");
      expect(await query([{ verify: "BRAVO", roi: { x: 200, y: 0, width: 190, height: 100 },
        timeoutMs: 1, type: "7" }])).toContain("verification timeout");
      expect(existsSync(join(dir, "typed"))).toBe(false);
      const typed = await query([
        { verify: "BRAVO", type: "7214", roi: { x: 200, y: 0, width: 190, height: 100 } },
        { verify: "7214", timeoutMs: 1800 * (Number(process.env.CUELO_TEST_DEADLINE_SCALE) || 1), roi: { x: 0, y: 100, width: 160, height: 34 } },
      ]);
      expect(typed).toContain("7214");
      expect(readFileSync(join(dir, "typed"), "utf8")).toBe("7214");
      run("key", "Tab");
      const ambiguous = await query([{ click: "RESET", roi: { x: 420, y: 0, width: 175, height: 100 } }]);
      expect(ambiguous).toContain("ambiguous");
      expect(ambiguous.match(/RESET/g)).toHaveLength(2);
      expect(existsSync(join(dir, "hits"))).toBe(false);
      const delivered = async (expected: string) => {
        const until = performance.now() + 800;
        while (performance.now() < until && (!existsSync(join(dir, "hits")) || hits().length < expected.length)) {
          await Bun.sleep(10);
        }
        expect(hits()).toBe(expected);
      };
      const batch = await query([{ click: "ALPHA" }, { click: "BRAVO" }, { click: "RESET", nth: 2 }]);
      expect(batch.match(/clicked /g)).toHaveLength(3);
      await delivered("013");
      expect(pointer()).toEqual(before);
      const interrupted = query([{ waitMs: 1500 }, { click: "ALPHA" }]);
      await Bun.sleep(250);
      run("mousemove", "30", "540");
      expect(await interrupted).toContain("intervention");
      expect(pointer()).toEqual(before);
      expect(hits()).toBe("013");
      expect(await query([{ verify: "MISSING" }, { click: "ALPHA" }])).toContain("step 1");
      const observing = query([{ waitMs: 1000 }, { verify: "ALPHA" }]);
      await Bun.sleep(180);
      execFileSync(python, ["-B", "-c", `
import screen_x11 as x
d = x._XOpenDisplay(None)
x._XTestFakeMotionEvent(d, 0, 25, 540, 0)
x._XTestFakeMotionEvent(d, 0, 5, 500, 0)
x._XSync(d, 0)
x._XCloseDisplay(d)
`], { cwd: nativePath, env });
      expect(await observing).toContain("intervention");
      expect(hits()).toBe("013");
      expect(Array.from(new Bun.Glob("**/*.png").scanSync(dir))).toEqual([]);
      console.log({ first, warm, batch });
      expect(await h.find({ click: "BRAVO" })).toContain("clicked ");
      await delivered("0131");
      const icon = join(dir, "reset.png");
      execFileSync(python, ["-B", "-c", `
from screen_x11 import Screen
import cv2, sys
with Screen(int(sys.argv[1]), False) as screen:
    assert cv2.imwrite(sys.argv[2], screen.capture((448, 25, 120, 50)))
`, id, icon], { cwd: nativePath, env });
      const roi = { x: 422, y: 0, width: 175, height: 100 };
      expect(await query([{ clickTemplate: icon, roi }])).toContain("ambiguous");
      expect(await query([{ clickTemplate: icon, nth: 3 }])).toContain("nth outside matches");
      expect(await query([{ waitChange: true, roi, timeoutMs: 100 }, { clickTemplate: icon, nth: 1 }])).toContain("change timeout");
      expect(hits()).toBe("0131");
      const entry = { x: 0, y: 100, width: 160, height: 34 };
      const changing = query([{ waitChange: true, roi: entry },
        { verifyTemplate: icon, timeoutMs: 1000 }, { clickTemplate: icon, roi, nth: 2 }]);
      await Bun.sleep(200);
      writeFileSync(join(dir, "change"), "");
      const changed = await changing;
      expect(changed).toMatch(/step 1: changed \d+ms/);
      expect(changed).toContain("clicked ");
      await delivered("01313");
      expect(pointer()).toEqual(before);
      // Under load a button may still redraw from the pointer that just left it, so this waits on a part nothing touches.
      const stop = query([{ waitChange: true, roi: entry, timeoutMs: 1500 }, { clickTemplate: icon, nth: 1 }]);
      await Bun.sleep(200);
      run("mousemove", "42", "510");
      expect(await stop).toContain("intervention");
      expect(hits()).toBe("01313");
    } finally {
      h.shutdown();
      app.kill();
    }
  } finally {
    server.kill();
  }
}, 30_000);

test.skipIf(!native)("isolated X11: a late Korean repaint verifies in one call, intervention stops it and a read resumes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screen-repaint-"));
  scratch.push(dir);
  const server = spawn("Xvfb", ["-displayfd", "1", "-screen", "0", "1024x768x24", "-nolisten", "tcp"]);
  try {
    const display = String((await once(server.stdout, "data"))[0]).trim();
    const env = { ...process.env, DISPLAY: `:${display}`, XDG_SESSION_TYPE: "x11", GDK_BACKEND: "x11", TMPDIR: dir };
    const run = (...args: string[]) => execFileSync("xdotool", args, { env, encoding: "utf8" }).trim();
    const app = spawn("/usr/bin/python3", ["-u", "-c", `
import gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, GLib
w = Gtk.Window(title="KoreanRepaint")
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=30)
w.add(box)
def label(text):
    item = Gtk.Label()
    item.set_markup('<span font="Sans Bold 24">' + text + '</span>')
    item.set_size_request(420, 90)
    return item
button = Gtk.Button()
button.add(label("설정 적용"))
status = label("대기 중")
box.add(button)
box.add(status)
def done():
    status.get_parent().remove(status)
    box.add(label("반영 완료"))
    box.show_all()
def hit(_):
    with open("hits", "a") as f:
        f.write("1")
    if status.get_parent():
        GLib.timeout_add(600, done)
button.connect("clicked", hit)
w.show_all()
GLib.timeout_add(150, lambda: print("ready"))
Gtk.main()
`], { cwd: dir, env, stdio: ["ignore", "pipe", "inherit"] });
    const h = harness({ live: true, env, prepare: async () => ({ python, modelsDir, steps: [] }) });
    try {
      await once(app.stdout, "data");
      const xid = Number(run("search", "--onlyvisible", "--name", "^KoreanRepaint$"));
      run("windowfocus", String(xid));
      run("mousemove", "900", "700");
      const bound = { window: "^KoreanRepaint$", xid, pid: app.pid };
      const hits = () => existsSync(join(dir, "hits")) ? readFileSync(join(dir, "hits"), "utf8") : "";
      // GTK repaints after the click is delivered, so one immediate look cannot see the result.
      const applied = await h.find({ ...bound, steps: [{ click: "적용" }, { verify: "반영 완료" }] });
      expect(applied).toContain("clicked ");
      expect(applied).toContain("반영 완료");
      expect(hits()).toBe("1");
      const waiting = h.find({ ...bound, steps: [{ click: "적용" }, { verify: "없는 글자" }] });
      while (hits().length < 2) await Bun.sleep(10);
      await Bun.sleep(200);
      run("mousemove", "42", "510");
      expect(await waiting).toContain("intervention");
      expect(await h.find({ ...bound, steps: [{ click: "적용" }, { verify: "반영 완료" }] })).toContain("interrupted or its delivery is uncertain");
      expect(hits()).toBe("11");
      expect(await h.find(bound)).toContain("반영 완료");
      expect(await h.find({ ...bound, steps: [{ click: "적용" }, { verify: "반영 완료" }] })).toContain("clicked ");
      expect(hits()).toBe("111");
    } finally {
      h.shutdown();
      app.kill();
    }
  } finally {
    server.kill();
  }
}, 60_000);

test.skipIf(!native)("isolated X11: a window hidden or replaced after a click is looked at again without a second click", async () => {
  const dir = mkdtempSync(join(tmpdir(), "screen-blink-"));
  scratch.push(dir);
  const server = spawn("Xvfb", ["-displayfd", "1", "-screen", "0", "1024x768x24", "-nolisten", "tcp"]);
  try {
    const display = String((await once(server.stdout, "data"))[0]).trim();
    const env = { ...process.env, DISPLAY: `:${display}`, XDG_SESSION_TYPE: "x11", GDK_BACKEND: "x11", TMPDIR: dir };
    const run = (...args: string[]) => execFileSync("xdotool", args, { env, encoding: "utf8" }).trim();
    // The click hides the window for a while; with a file named "replace" a new window takes its place instead.
    const app = spawn("/usr/bin/python3", ["-u", "-c", `
import gi, os
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, GLib
def build(text):
    w = Gtk.Window(title="Reconnect")
    box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=30)
    w.add(box)
    button = Gtk.Button()
    name, status = Gtk.Label(), Gtk.Label()
    name.set_markup('<span font="Sans Bold 24">설정 적용</span>')
    status.set_markup('<span font="Sans Bold 24">' + text + '</span>')
    status.set_size_request(420, 90)
    button.add(name)
    box.add(button)
    box.add(status)
    def back():
        status.set_markup('<span font="Sans Bold 24">반영 완료</span>')
        w.show()
        w.present()
    def hit(_):
        with open("hits", "a") as f:
            f.write("1")
        if os.path.exists("replace"):
            GLib.idle_add(lambda: (w.destroy(), build("다시 연결")) and None)
        else:
            status.set_markup('<span font="Sans Bold 24">대기 중</span>')
            GLib.idle_add(w.hide)
            GLib.timeout_add(900, back)
    button.connect("clicked", hit)
    w.show_all()
build("대기 중")
GLib.timeout_add(150, lambda: print("ready"))
Gtk.main()
`], { cwd: dir, env, stdio: ["ignore", "pipe", "inherit"] });
    const h = harness({ live: true, env, prepare: async () => ({ python, modelsDir, steps: [] }) });
    try {
      await once(app.stdout, "data");
      const find = () => Number(run("search", "--sync", "--onlyvisible", "--name", "^Reconnect$"));
      const xid = find();
      run("windowfocus", String(xid));
      run("mousemove", "900", "700");
      const bound = { window: "^Reconnect$", xid, pid: app.pid };
      const apply = { steps: [{ click: "적용" }, { verify: "반영 완료" }] };
      const hits = () => existsSync(join(dir, "hits")) ? readFileSync(join(dir, "hits"), "utf8") : "";
      expect(await h.find({ ...bound, ...apply })).toContain("반영 완료");
      expect(hits()).toBe("1");
      // The user takes the pointer while the window is away: no more looking. The text to wait for is one that never comes, because the first
      // round's result is still up and a look before the window hides would end the wait.
      run("windowfocus", String(xid));
      const waiting = h.find({ ...bound, steps: [{ click: "적용" }, { verify: "없는 글자" }] });
      while (hits().length < 2) await Bun.sleep(10);
      await Bun.sleep(150);
      run("mousemove", "42", "510");
      expect(await waiting).toContain("intervention");
      expect(await h.find({ ...bound, ...apply })).toContain("interrupted or its delivery is uncertain");
      expect(hits()).toBe("11");
      find();
      await Bun.sleep(300);
      expect(await h.find(bound)).toContain("반영 완료");
      // Another window under the same title is never accepted in place of the clicked one.
      writeFileSync(join(dir, "replace"), "");
      run("windowfocus", String(xid));
      expect(await h.find({ ...bound, steps: [{ click: "적용" }, { verify: "다시 연결", timeoutMs: 1500 }] })).not.toContain("다시 연결");
      expect(await h.find({ ...bound, ...apply })).toContain("interrupted or its delivery is uncertain");
      expect(hits()).toBe("111");
      expect(await h.find({ ...bound, xid: find() })).toContain("다시 연결");
    } finally {
      h.shutdown();
      app.kill();
    }
  } finally {
    server.kill();
  }
}, 60_000);

describe("lab_screen_find without a screen", () => {
  test("says there is no screen path on a display-less or Wayland PC and unlocks coordinate reads", async () => {
    const h = harness({ env: {} });
    expect(await h.find({ find: "확인" })).toContain("화면 조작 경로가 없다");
    expect(h.calls).toHaveLength(0);
    expect(h.read("/tmp/x.png?q=확인 버튼 좌표")).toHaveProperty("additionalContext");
    expect(displayProblem({ DISPLAY: ":0", XDG_SESSION_TYPE: "wayland" })).toContain("Wayland");
    expect(displayProblem({ DISPLAY: ":0", WAYLAND_DISPLAY: "wayland-0" })).toContain("Wayland");
    expect(displayProblem({ ...X11, WAYLAND_DISPLAY: "wayland-0" })).toBeUndefined();
    expect(displayProblem(X11)).toBeUndefined();
  });

  test("refuses every mode, png included, off Linux", async () => {
    const h = harness({ platform: "win32" });
    expect(await h.find({ png: "/tmp/x.png", find: "확인" })).toContain("지원하지 않는다");
    expect(h.calls).toHaveLength(0);
  });

  test("png mode still runs without a screen and refuses click", async () => {
    const h = harness({ env: {}, finds: [{ code: 0, stdout: "5 6 0.9 확인\n", stderr: "" }] });
    expect(await h.find({ png: "/tmp/x.png", click: "확인" })).toContain("click과 함께 쓸 수 없다");
    expect(await h.find({ png: "/tmp/x.png", find: "확인" })).toContain("5 6 0.9 확인");
  });
});

describe("ensureReady", () => {
  const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

  test("installs rapidocr when missing and keeps only models whose sha256 matches", async () => {
    const deps = readySetup();
    const ran: string[][] = [];
    deps.run = async (_command, args) => {
      ran.push(args);
      return { code: args[0] === "-c" ? 1 : 0, stdout: "", stderr: "" };
    };
    deps.download = async (url) => new TextEncoder().encode(`fake ${url}`);
    await expect(ensureReady(deps)).rejects.toThrow("sha256");
    expect(ran.some((args) => args.includes("pip"))).toBe(true);
    expect(existsSync(join(deps.modelsDir, MODEL_FILES[0].name))).toBe(false);
  });

  test("refuses a mismatched download without touching the models already on disk", async () => {
    const deps = readySetup();
    mkdirSync(deps.modelsDir, { recursive: true });
    const payloads = new Map<string, Uint8Array>();
    for (const model of MODEL_FILES) {
      const bytes = new TextEncoder().encode(model.name);
      payloads.set(model.name, bytes);
      writeFileSync(join(deps.modelsDir, model.name), bytes);
    }
    // 실제 sha256과 다르므로 다시 받으려 한다: 받은 내용도 다르면 실패해야 한다.
    deps.download = async () => new Uint8Array([1]);
    await expect(ensureReady(deps)).rejects.toThrow("sha256");
    // 원래 파일은 그대로 남는다(덮어쓰지 않았다).
    expect(sha(readFileSync(join(deps.modelsDir, MODEL_FILES[0].name)))).toBe(sha(payloads.get(MODEL_FILES[0].name)!));
  });
});

describe("lab_screen_find setup failure", () => {
  test("reports the setup error, retries setup on the next call and unlocks coordinate reads", async () => {
    let attempts = 0;
    const h = harness({
      prepare: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("pip 설치 실패");
        return { python: "/fake/python", modelsDir: "/fake/models", steps: ["rapidocr 설치"] };
      },
      finds: [{ code: 0, stdout: "1 2 0.9 확인\n", stderr: "" }],
    });
    expect(await h.find({ window: "AnyDesk", find: "확인" })).toContain("pip 설치 실패");
    expect(h.read("/tmp/x.png?q=확인 버튼 좌표")).toHaveProperty("additionalContext");
    const second = await h.find({ window: "AnyDesk", find: "확인" });
    expect(second).toContain("1 2 0.9 확인");
    expect(second).toContain("처음 사용 준비: rapidocr 설치");
  });
});

describe("ensureReady partial venv", () => {
  test("removes a venv it just created when creation fails, so the next call creates it again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "screen-fast-"));
    scratch.push(dir);
    const env = join(dir, "env");
    let venvRuns = 0;
    const deps: SetupDeps = {
      pythonEnv: env,
      modelsDir: join(dir, "models"),
      download: async () => new Uint8Array(),
      run: async (_command, args) => {
        if (args[1] === "venv") {
          venvRuns += 1;
          mkdirSync(join(env, "bin"), { recursive: true });
          writeFileSync(join(env, "bin", "python"), "");
          return { code: 1, stdout: "", stderr: "ensurepip failed" };
        }
        return { code: 1, stdout: "", stderr: "No module named pip" };
      },
    };
    await expect(ensureReady(deps)).rejects.toThrow("ensurepip failed");
    expect(existsSync(env)).toBe(false);
    await expect(ensureReady(deps)).rejects.toThrow("ensurepip failed");
    expect(venvRuns).toBe(2);
  });
});

describe("round-2 regressions", () => {
  test("a window failure needs the whole window name; a png failure needs the exact path", () => {
    expect(allowingFailure([{ window: "Production Console" }], { target: "/tmp/backup.png", question: "Backup Console: give OK coordinates" })).toBeUndefined();
    expect(allowingFailure([{ window: "Sign in" }], { target: "/tmp/other.png", question: "Give coordinates of Delete button" })).toBeUndefined();
    expect(allowingFailure([{ window: "Production Console" }], { target: "/tmp/x.png", question: "Production Console OK coordinates" })).toBeDefined();
    expect(allowingFailure([{ png: "/tmp/a\\b.png" }], { target: "/tmp/a/b.png", question: "OK coordinates" })).toBeUndefined();
  });

  test("mentioning a position and the word click is not a coordinate request without click intent", () => {
    expect(asksCoordinates("Is the position of the 'Click here' label centered?")).toBe(false);
    expect(asksCoordinates("'클릭' 라벨 위치가 가운데인가?")).toBe(false);
    expect(asksCoordinates("확인 버튼 위치 보고 누르려고 해")).toBe(true);
  });

  test("a failed venv inside an existing folder drops only bin/python so the next call creates it again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "screen-fast-"));
    scratch.push(dir);
    const env = join(dir, "env");
    mkdirSync(env, { recursive: true });
    writeFileSync(join(env, "keep.txt"), "user file");
    let venvRuns = 0;
    const deps: SetupDeps = {
      pythonEnv: env,
      modelsDir: join(dir, "models"),
      download: async () => new Uint8Array(),
      run: async (_command, args) => {
        if (args[1] === "venv") {
          venvRuns += 1;
          mkdirSync(join(env, "bin"), { recursive: true });
          writeFileSync(join(env, "bin", "python"), "");
          return { code: 1, stdout: "", stderr: "ensurepip failed" };
        }
        return { code: 1, stdout: "", stderr: "No module named pip" };
      },
    };
    await expect(ensureReady(deps)).rejects.toThrow("ensurepip failed");
    await expect(ensureReady(deps)).rejects.toThrow("ensurepip failed");
    expect(venvRuns).toBe(2);
    expect(existsSync(join(env, "keep.txt"))).toBe(true);
  });
});

describe("round-3 regressions", () => {
  test("click intent may come before the position request; a label named 'Click position' is descriptive", () => {
    expect(asksCoordinates("Is the 'Click position' label centered?")).toBe(false);
    expect(asksCoordinates("To click Save, give me its position.")).toBe(true);
  });

  test("window failures match the title regex itself, anchored or grouped", () => {
    const q = (question: string, target = "/tmp/other.png") => ({ target, question });
    expect(allowingFailure([{ window: "^(Production|Backup) Console$" }], q("Production Dashboard: where should I click Delete?"))).toBeUndefined();
    expect(allowingFailure([{ window: "^(Production|Backup) Console$" }], q("Backup Console: where should I click Delete?"))).toBeDefined();
    expect(allowingFailure([{ window: "^(?:AnyDesk|Remmina)$" }], q("AnyDesk OK coordinates"))).toBeDefined();
    expect(allowingFailure([{ window: "^AnyDesk$" }], q("OK coordinates", "/tmp/AnyDesk.png"))).toBeDefined();
    expect(allowingFailure([{ window: "[broken" }], q("[broken OK coordinates"))).toBeUndefined();
  });
});

describe("round-4 regressions", () => {
  test("click intent phrasing and quoted labels", () => {
    expect(asksCoordinates("I will click Save; give me its position.")).toBe(true);
    expect(asksCoordinates("To click Save, what is its position?")).toBe(true);
    expect(asksCoordinates("Give me the click position of Save")).toBe(true);
    expect(asksCoordinates("Is the 'Click target' label centered?")).toBe(false);
  });

  test("window regex is matched inside one field, any title length, never when it matches empty text", () => {
    const q = (question: string, target = "/tmp/other.png") => ({ target, question });
    expect(allowingFailure([{ window: "^Production Console$" }], q("Where should I click in Production?", "Console.png"))).toBeUndefined();
    expect(allowingFailure([{ window: "^Remote Desktop Connection Manager Console$" }], q("Where should I click in Remote Desktop Connection Manager Console?"))).toBeDefined();
    expect(allowingFailure([{ window: ".*" }], q("Where should I click Delete?", "/tmp/unrelated.png"))).toBeUndefined();
    expect(allowingFailure([{ window: "AnyDesk|" }], q("Where should I click Delete?", "/tmp/unrelated.png"))).toBeUndefined();
    expect(allowingFailure([{ window: "^example\\.com$" }], q("Where do I click OK on example.com?"))).toBeDefined();
  });
});
