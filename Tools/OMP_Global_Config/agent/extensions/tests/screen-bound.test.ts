import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Real screen_find functions over a fake screen layer, desktop and xdotool.
// DISPLAY is empty, so no host clipboard, window or input can be reached.
const python = join(homedir(), ".omp/python-env/bin/python");
const pluginDir = join(import.meta.dir, "../../cuelo-plugins/screen-fast-path");
const TEXT = "홍길동 1팀";
const PRIOR = "SECRET-PRIOR-CLIP";

const SCRIPT = String.raw`
import asyncio, json, sys, types
import numpy as np

state = {}
fake = types.ModuleType('screen_x11')

def target_matches(a, b):
    return a.shape == b.shape and bool(np.array_equal(a, b))

class Screen:
    def __init__(self, xid, clicking=False):
        self.xid = xid
    def __enter__(self):
        return self
    def __exit__(self, *exc):
        return False
    def check(self):
        if state.get('intervene'):
            raise RuntimeError('user pointer movement intervention detected')
    def check_after_input(self):
        if state.get('intervene_after'):
            raise RuntimeError('user mouse button intervention detected')
        self.check()
    def geometry(self):
        return (0, 0, 400, 300)
    def capture(self, rect):
        x, y, w, h = rect
        return state['frame'][y:y+h, x:x+w].copy()

fake.Screen, fake.target_matches = Screen, target_matches
sys.modules['screen_x11'] = fake
import screen_find as sf
from screen_find import Reader, BoundStep, Target, Stop

class FakeReader(Reader):
    def read_region(self, pixels, x, y):
        h, w = pixels.shape[:2]
        return [(ry + rh//2, rx + rw//2, .99, text) for (rx, ry, rw, rh), text in state['texts']
                if x <= rx + rw//2 < x + w and y <= ry + rh//2 < y + h]
    def read(self, pixels, x=0, y=0):
        return self.read_region(pixels, x, y)

TEXT, PRIOR = sys.argv[1], sys.argv[2]
FIELD = (50, 100, 200, 40)
patch = np.zeros((40, 200, 3), np.uint8)
patch[:, :100] = 255
FIELD_GUARD = Target(FIELD, patch)
IDENTITY = Target((0, 0, 100, 30), 'AnyDesk')
LABEL = Target((50, 60, 100, 30), '이름')
READBACK = Target(FIELD, TEXT)

class Win(types.SimpleNamespace):
    async def press(self, keys):
        state['input'].append(('press', keys))
        if state.get('press_error'):
            raise RuntimeError(state['press_error'])
        if state.get('deliver', True) and keys == 'ctrl+v':
            state['texts'].append((FIELD, state['clip']))
            if state.get('extra_fragment'):
                state['texts'].append(((52, 100, 20, 40), '기존'))
        if state.get('user_copies'):
            state['clip'] = 'USER-NEW-COPY'
    async def type(self, text):
        state['input'].append(('type', text))
    async def click(self, x, y, button='left'):
        state['input'].append(('click', button))

class Clipboard:
    async def read(self):
        state['clip_reads'] += 1
        if state.get('swap_on_read') and state['clip'] == TEXT:
            state['frame'][:30, :100] = 255
        return state['clip']
    async def write(self, text):
        state['clip_writes'].append(text)
        if state.get('clip_error') and text:
            raise RuntimeError('clipboard failed: ' + text)
        if state.get('slow_write') and text:
            await asyncio.sleep(.35)
        if state.get('swap_on_write') and text or state.get('swap_on_clear') and not text:
            state['frame'][:30, :100] = 255
        if state.get('intervene_on_clear') and not text:
            state['intervene'] = True
        if not state.get('clip_broken'):
            state['clip'] = text

class Computer:
    clipboard = Clipboard()
    async def focusedWindow(self):
        # The first call records the original focus; the next one is the paste step's own focus check.
        state['focus_calls'] = state.get('focus_calls', 0) + 1
        if state.get('intervene_on_focus') and state['focus_calls'] == 2:
            state['intervene'] = True
        return types.SimpleNamespace(id='99')
    async def window(self, wid):
        if state.get('copy_during_pin') and state['clip'] == TEXT:
            state['clip'] = PRIOR
        return types.SimpleNamespace(id=wid, pid=state.get('pid', 4242), title=state.get('title', 'Remote - AnyDesk'))

def reset(**options):
    frame = np.zeros((300, 400, 3), np.uint8)
    frame[100:140, 50:250] = patch
    state.clear()
    state.update(frame=frame, texts=[((0, 0, 100, 30), 'AnyDesk'), ((50, 60, 100, 30), '이름')],
                 input=[], clip='', clip_reads=0, clip_writes=[])
    state.update(options)

win = Win(id='77', pid=4242, title='Remote - AnyDesk', bounds=dict(x=0, y=0, width=400, height=300))
PLAN = [BoundStep(LABEL, 'paste', FIELD_GUARD, TEXT), BoundStep(READBACK)]
results = {}
results['headless_reader'] = dict(readable=sf.clipboard_readable())

def bound(name, plan=PLAN, readable=True, **options):
    reset(**options)
    sf.clipboard_readable = lambda: readable
    try:
        out = asyncio.run(FakeReader(None).run_bound(Computer(), win, plan, 300, identity=IDENTITY))
        error, kind = None, None
    except Exception as exc:
        out, error, kind = None, str(exc), type(exc).__name__
    results[name] = dict(error=error, kind=kind, ok=out is not None, input=state['input'],
                         clip=state['clip'], writes=state['clip_writes'], reads=state['clip_reads'])

bound('success')
bound('prior_clipboard', clip=PRIOR)
bound('no_reader', readable=False)
bound('wrong_pid', pid=1)
bound('wrong_title', title='Other')
bound('identity_gone', texts=[((50, 60, 100, 30), '이름')])
bound('already_present', texts=[((0, 0, 100, 30), 'AnyDesk'), ((50, 60, 100, 30), '이름'), (FIELD, TEXT)])
bound('write_unconfirmed', clip_broken=True)
bound('not_delivered', deliver=False)
bound('press_error', press_error='xdotool key failed while sending ' + TEXT)
bound('press_intervened', press_error='UserIntervened: user intervention')
bound('press_refused', press_error='BackgroundUnavailable: permission denied')
bound('intervene_after', intervene_after=True)
bound('user_copied', deliver=False, user_copies=True)
bound('newline', plan=[BoundStep(LABEL, 'paste', FIELD_GUARD, TEXT + '\n'), BoundStep(Target(FIELD, TEXT + '\n'))])
bound('too_long', plan=[BoundStep(LABEL, 'paste', FIELD_GUARD, '가' * 33), BoundStep(Target(FIELD, '가' * 33))])
bound('type_korean', plan=[BoundStep(LABEL, 'type', FIELD_GUARD, TEXT), BoundStep(READBACK)])
bound('no_readback', plan=[BoundStep(LABEL, 'paste', FIELD_GUARD, TEXT), BoundStep(LABEL)])
bound('clip_error', clip_error=True)
bound('extra_fragment', extra_fragment=True)
bound('copy_during_pin', copy_during_pin=True)
bound('identity_during_write', swap_on_write=True)
bound('release_intervention', intervene_on_clear=True,
      plan=[PLAN[0], BoundStep(READBACK, 'left'), BoundStep(LABEL)])
bound('read_swap', swap_on_read=True)
bound('swap_clear', swap_on_clear=True, plan=[PLAN[0], BoundStep(LABEL, 'left', READBACK), BoundStep(LABEL)])
bound('slow_write', slow_write=True)
bound('focus_intervention', intervene_on_focus=True)

# Reader.run pinning: fake xdotool answers search and getwindowpid only.
def xdotool(windows):
    calls = []
    def command(*args):
        calls.append(args)
        live = windows(len(calls))
        if args[0] == 'search':
            return '\n'.join(str(x) for x in live)
        if args[0] == 'getwindowpid':
            return str(live.get(int(args[1]), ''))
        if args[0] == 'getwindowgeometry':
            return 'WIDTH=400\nHEIGHT=300'
        if args[0] == 'getwindowfocus':
            return args[0] and '5'
        raise AssertionError(args)
    return command

def pinned(name, request, windows):
    reset(texts=[((10, 10, 60, 20), 'OK'), ((0, 0, 100, 30), 'AnyDesk')])
    sf.command = xdotool(windows)
    results[name] = sf.execute(FakeReader(None), dict(window='^AnyDesk$', **request))

STEPS = [{'verify': 'OK', 'timeoutMs': 200}, {'verify': 'OK', 'timeoutMs': 200}]
pinned('pin_ok', dict(xid=5, pid=9, steps=STEPS), lambda n: {5: 9})
pinned('pin_pid_mismatch', dict(xid=5, pid=8, steps=STEPS), lambda n: {5: 9})
pinned('pin_xid_absent', dict(xid=6, pid=9, steps=STEPS), lambda n: {5: 9})
pinned('pin_half', dict(xid=5, steps=STEPS), lambda n: {5: 9})
pinned('pin_bool', dict(xid=True, pid=9, steps=STEPS), lambda n: {5: 9})
pinned('pin_swapped_midway', dict(xid=5, pid=9, steps=STEPS), lambda n: {5: 9} if n < 5 else {5: 10})
pinned('unpinned', dict(steps=STEPS), lambda n: {5: 9})
pinned('null_pin', dict(xid=None, pid=None, steps=STEPS), lambda n: {5: 9})

# A window-bound waitChange keeps its resolver callable while comparing frames.
reset()
sf.command = xdotool(lambda n: {5: 9})
try:
    sf.wait_change(Screen(5), 5, lambda: 5, None, sf.time.monotonic() + .15)
    results['wait_change'] = dict(error=None)
except Exception as exc:
    results['wait_change'] = dict(error=str(exc), kind=type(exc).__name__)
print(json.dumps(results, ensure_ascii=False))
`;

const run = existsSync(python)
  ? spawnSync(python, ["-B", "-c", SCRIPT, TEXT, PRIOR], {
      cwd: pluginDir,
      env: { ...process.env, DISPLAY: "", WAYLAND_DISPLAY: "", PYTHONPATH: pluginDir },
      encoding: "utf8",
      timeout: 60_000,
    })
  : null;
type Bound = { error: string | null; kind: string | null; ok: boolean; input: [string, string][]; clip: string; writes: string[]; reads: number };
type Exec = { code: number; stdout: string; stderr: string };
const results: Record<string, Bound & Exec> = run?.status === 0 ? JSON.parse(run.stdout) : {};
const r = (name: string) => results[name];

describe.skipIf(!run)("run_bound paste and run pinning", () => {
  test("probe script ran", () => {
    expect(run?.stderr ?? "").toBe("");
    expect(run?.status).toBe(0);
  });

  test("without a display no clipboard reader counts as available", () => {
    expect(r("headless_reader")).toEqual({ readable: false });
  });

  test("paste sends one ctrl+v, reads back exact text and clears its own clipboard text", () => {
    expect(r("success")).toMatchObject({ ok: true, error: null, input: [["press", "ctrl+v"]], clip: "", writes: [TEXT, ""] });
  });

  test("wrong target or unproven clipboard stops before any input or clipboard write", () => {
    for (const [name, needle] of [
      ["prior_clipboard", "clipboard holds other data"],
      ["wrong_pid", "focus or target changed"],
      ["wrong_title", "focus or target changed"],
      ["identity_gone", "identity changed"],
      ["already_present", "text already present"],
    ]) {
      expect(r(name)).toMatchObject({ kind: "Stop", input: [], writes: [] });
      expect(r(name).error).toContain(needle);
    }
    expect(r("prior_clipboard").clip).toBe(PRIOR);
    expect(r("no_reader")).toMatchObject({ kind: "ValueError", input: [], writes: [], reads: 0 });
    expect(r("no_reader").error).toContain("clipboard read unavailable");
    expect(r("write_unconfirmed")).toMatchObject({ kind: "Stop", input: [] });
    expect(r("write_unconfirmed").error).toContain("paste refused before input");
  });

  test("unsafe plans fail validation before touching clipboard or input", () => {
    for (const [name, needle] of [
      ["newline", "safe input"],
      ["too_long", "safe input"],
      ["type_korean", "safe input"],
      ["no_readback", "check pasted text in the guarded field"],
    ]) {
      expect(r(name)).toMatchObject({ kind: "ValueError", input: [], writes: [], reads: 0 });
      expect(r(name).error).toContain(needle);
    }
  });

  test("uncertain delivery is classified once, never repeated, and our text is cleared", () => {
    expect(r("not_delivered").error).toContain("step 2: result uncertain after input; reobserve, do not repeat");
    expect(r("press_error").error).toBe("step 1: input delivery uncertain; reobserve, do not repeat");
    expect(r("press_intervened").error).toBe("step 1: user intervention; stop");
    expect(r("press_refused").error).toBe("step 1: input permission refused; stop");
    expect(r("intervene_after").error).toContain("intervention");
    for (const name of ["not_delivered", "press_error", "press_intervened", "press_refused", "intervene_after"]) {
      expect(r(name)).toMatchObject({ kind: name === "intervene_after" ? "RuntimeError" : "Stop", input: [["press", "ctrl+v"]], clip: "", writes: [TEXT, ""] });
    }
  });

  test("a newer user copy is never cleared", () => {
    expect(r("user_copied")).toMatchObject({ input: [["press", "ctrl+v"]], clip: "USER-NEW-COPY", writes: [TEXT] });
  });

  test("an extra fragment in the field is not a verified value", () => {
    expect(r("extra_fragment")).toMatchObject({ kind: "Stop", input: [["press", "ctrl+v"]], clip: "", writes: [TEXT, ""] });
    expect(r("extra_fragment").error).toContain("step 2: result uncertain after input");
  });

  test("clipboard or remote target changes during clipboard setup refuse the paste", () => {
    expect(r("copy_during_pin")).toMatchObject({ kind: "Stop", input: [], clip: PRIOR, writes: [TEXT] });
    expect(r("copy_during_pin").error).toContain("paste refused before input");
    expect(r("identity_during_write")).toMatchObject({ kind: "Stop", input: [], clip: "", writes: [TEXT, ""] });
    expect(r("identity_during_write").error).toContain("target changed after verification");
    expect(r("read_swap")).toMatchObject({ kind: "Stop", input: [], clip: "", writes: [TEXT, ""] });
    expect(r("read_swap").error).toContain("target changed after verification");
    expect(r("slow_write")).toMatchObject({ kind: "Stop", error: "step 1: verification timeout", input: [], clip: "", writes: [TEXT, ""] });
  });

  test("an actionable readback step re-verifies its target after clipboard release", () => {
    expect(r("swap_clear")).toMatchObject({ kind: "Stop", input: [["press", "ctrl+v"]], clip: "", writes: [TEXT, ""] });
    expect(r("swap_clear").error).toContain("step 2: target changed after verification");
    expect(r("clip_error")).toMatchObject({ kind: "Stop", error: "clipboard write failed; stop", input: [] });
  });

  test("intervention during clipboard release stops before the next input", () => {
    expect(r("release_intervention")).toMatchObject({ input: [["press", "ctrl+v"]], writes: [TEXT, ""] });
    expect(r("release_intervention").error).toContain("intervention");
    expect(r("focus_intervention")).toMatchObject({ kind: "RuntimeError", input: [], writes: [] });
    expect(r("focus_intervention").error).toContain("intervention");
  });

  test("explicit null pins are rejected instead of falling back to title matching", () => {
    expect(r("null_pin")).toMatchObject({ code: 2, stderr: "step 1: xid and pid need each other, a window title and positive integers" });
  });

  test("window-bound waitChange times out normally on an unchanged frame", () => {
    expect(r("wait_change")).toEqual({ error: "change timeout", kind: "Stop" });
  });

  test("errors and output never carry pasted text or prior clipboard", () => {
    for (const [name, value] of Object.entries(results)) {
      const visible = JSON.stringify([value.error, value.stdout, value.stderr]);
      expect(visible, name).not.toContain(TEXT);
      expect(visible, name).not.toContain("홍길동");
      expect(visible, name).not.toContain(PRIOR);
    }
  });

  test("run binds title, exact xid and pid on every step", () => {
    expect(r("pin_ok")).toMatchObject({ code: 0, stderr: "" });
    expect(r("pin_pid_mismatch")).toMatchObject({ code: 5, stderr: "step 1: no window matches title, xid and pid" });
    expect(r("pin_xid_absent")).toMatchObject({ code: 5, stderr: "step 1: no window matches title, xid and pid" });
    expect(r("pin_swapped_midway")).toMatchObject({ code: 5 });
    expect(r("pin_swapped_midway").stderr).toContain("pinned window changed");
    for (const name of ["pin_half", "pin_bool"]) {
      expect(r(name)).toMatchObject({ code: 2, stderr: "step 1: xid and pid need each other, a window title and positive integers" });
    }
    expect(r("unpinned")).toMatchObject({ code: 0, stderr: "" });
  });
});
