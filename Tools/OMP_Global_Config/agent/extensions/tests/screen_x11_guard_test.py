"""Focused checks for screen_x11 pointer intervention limits and target matching.

Runs pure unit checks without a display, then isolated Xvfb checks when DISPLAY
is set (the TS harness owns the Xvfb server and passes DISPLAY).
"""
import ctypes
import os
import subprocess
import sys
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[2] / "cuelo-plugins" / "screen-fast-path"))

import screen_x11 as sx


def expect_intervention(fn, needle="intervention"):
    try:
        fn()
    except RuntimeError as exc:
        assert needle in str(exc), str(exc)
        return str(exc)
    raise AssertionError(f"expected RuntimeError containing {needle!r}")


def fake_screen(events, pos=(100, 100), mask=0, ref=(100, 100), xtest=7, absolute=()):
    screen = sx.Screen(12345, clicking=True)
    screen._xi2 = True
    screen._xtest = True
    screen._xtest_sourceid = xtest
    screen._pointer_ref = ref
    screen._track_pos = ref
    screen._source_modes = {(sid, axis): int(sid in absolute) for sid in (42, 43) for axis in (0, 1)}
    screen._drain_raw_events_locked = lambda ignore_sources=None: [
        e for e in events if ignore_sources is None or e[0] not in ignore_sources
    ]
    screen._query_pointer_state_locked = lambda: (pos[0], pos[1], mask)
    return screen


def test_target_matches():
    rng = np.random.default_rng(7)
    yy, xx = np.mgrid[0:100, 0:140]
    base = np.stack([
        (60 + xx * 1.2 + yy * 0.4),
        (90 + yy * 1.1),
        (150 - xx * 0.5 + yy * 0.7),
    ], axis=2).clip(0, 255).astype(np.uint8)
    noise = rng.normal(0.0, 3.0, base.shape).round()
    noisy = np.clip(base.astype(np.int16) + noise.astype(np.int16), 0, 255).astype(np.uint8)
    assert abs(float(np.abs(noisy.astype(np.int16) - base.astype(np.int16)).mean()) - 2.4) < 0.4
    assert sx.target_matches(noisy, base)
    assert sx.target_matches(base, base)

    changed = base.copy()
    changed[40:60, 55:80] = 255 - changed[40:60, 55:80]
    assert not sx.target_matches(changed, base), "changed target must be rejected"

    # Color swap with identical luminance and disappearance on flat gray.
    gray = np.full((480, 640, 3), 160, np.uint8)
    green = gray.copy()
    green[95:105, 95:105] = (48, 160, 48)
    red = gray.copy()
    red[95:105, 95:105] = (48, 48, 160)
    assert not sx.target_matches(red, green), "color swap must be rejected"
    assert not sx.target_matches(gray, green), "disappeared target must be rejected"
    assert not sx._frame_matches(red, green, 100, 100)
    assert not sx._frame_matches(gray, green, 100, 100)

    # A shifted low-contrast control leaves its original center as background.
    a = np.full((80, 80, 3), 100, np.uint8)
    b = a.copy()
    a[28:52, 28:52] = 140
    b[28:52, 44:68] = 140
    assert not sx.target_matches(b, a), "shifted control must fail"

    glyph = np.full((97, 97, 3), 100, np.uint8)
    i = np.arange(43, 54)
    glyph[i, i] = glyph[i, 96-i] = 160
    assert not sx._frame_matches(np.roll(glyph, 16, axis=1), glyph, 48, 48)

    # A single strong pixel change at the exact click point must fail.
    a = np.zeros((80, 80, 3), np.uint8)
    a[:, 40:] = 255
    b = a.copy()
    b[40, 40] = 0
    assert not sx.target_matches(b, a), "single strong pixel change must fail"

    # Low-contrast codec drift around the measured AnyDesk 2.38/255 passes.
    a = np.full((480, 640, 3), 100, np.uint8)
    a[:, 320:] = 121
    a[:, :100] += 2
    b = a.astype(np.int16) + 2
    b[:180] += 1
    b = b.astype(np.uint8)
    assert abs(float(np.abs(b.astype(np.int16) - a.astype(np.int16)).mean()) - 2.375) < 0.2
    assert abs(float(np.corrcoef(a.ravel(), b.ravel())[0, 1]) - 0.9989) < 0.002
    assert sx.target_matches(b, a)
    assert sx._frame_matches(b, a, 100, 180)

    small = base[:20, :20].copy()
    small[5, 5] ^= 255
    assert not sx.target_matches(small, base[:20, :20]), "small-region pixel change must fail"

    flat = np.full((40, 40, 3), 128, np.uint8)
    flat_noise = np.clip(flat.astype(np.int16) + rng.integers(-2, 3, flat.shape), 0, 255).astype(np.uint8)
    assert sx.target_matches(flat_noise, flat)
    flat_bad = flat.astype(np.int16) + 10
    assert not sx.target_matches(flat_bad.astype(np.uint8), flat)


def test_frame_matches_local_and_caret():
    rng = np.random.default_rng(11)
    h, w = 480, 640
    yy, xx = np.mgrid[0:h, 0:w]
    v = 40 + 160 * (((xx // 16) + (yy // 16)) % 2)
    base = np.stack([v, v, np.clip(v + 20 * np.sin(xx / 50.0), 0, 255)], axis=2).astype(np.uint8)
    noise = rng.normal(0.0, 3.0, base.shape).round().astype(np.int16)
    noisy = np.clip(base.astype(np.int16) + noise, 0, 255).astype(np.uint8)
    assert sx._frame_matches(noisy, base, 100, 100)

    # Unrelated blinking caret far from the click point: tolerated.
    caret = base.copy()
    caret[10:40, 600:602] = 255
    assert sx._frame_matches(caret, base, 100, 100), "distant caret must be tolerated"

    # A small change at the click target is not washed out by the large frame.
    local_change = base.copy()
    local_change[95:105, 95:105] = 255 - local_change[95:105, 95:105]
    assert not sx._frame_matches(local_change, base, 100, 100), "local target change must fail"

    # Broad change fails the whole-frame mean.
    broad = base.copy()
    broad[: h // 2] = 255 - broad[: h // 2]
    assert not sx._frame_matches(broad, base, 100, 100)


def test_read_motion_axes():
    both = (ctypes.c_double * 2)(40.0, -30.0)
    x_only = (ctypes.c_double * 1)(40.0)
    y_only = (ctypes.c_double * 1)(-30.0)
    assert sx._read_motion_axes(0x01, x_only) == (40, None)
    assert sx._read_motion_axes(0x02, y_only) == (None, -30)
    assert sx._read_motion_axes(0x03, both) == (40, -30)
    assert sx._read_motion_axes(0x00, both) is None


def test_check_physical_limits():
    # Jitter within 3 px per axis passes, including multiple samples.
    s = fake_screen([(42, 17, (102, 101)), (42, 17, (103, 100)), (42, 17, (100, 103))], pos=(100, 103), absolute=(42,))
    s._check_locked()

    # Cumulative displacement beyond 3 px from the original anchor fails.
    s = fake_screen([(42, 17, (102, 100))], pos=(104, 100), absolute=(42,))
    expect_intervention(s._check_locked)

    # Large motion out and back is caught from the raw event coordinates.
    s = fake_screen([(42, 17, (130, 100)), (42, 17, (100, 100))], pos=(100, 100), absolute=(42,))
    expect_intervention(s._check_locked)

    # Any button event fails even without pointer motion.
    s = fake_screen([(42, 15, None)], pos=(100, 100))
    expect_intervention(s._check_locked)
    s = fake_screen([(42, 16, None)], pos=(100, 100))
    expect_intervention(s._check_locked)

    # Held button mask fails.
    s = fake_screen([], pos=(101, 100), mask=0x100)
    expect_intervention(s._check_locked)

    # Relative pointer reports are deltas, not absolute root coordinates.
    s = fake_screen([(42, 17, (1, 1))], pos=(101, 101))
    s._check_locked()

    # Single-axis relative and absolute out-and-back excursions are detected.
    s = fake_screen([(42, 17, (40, None)), (42, 17, (-40, None))], pos=(100, 100))
    expect_intervention(s._check_locked)
    s = fake_screen([(42, 17, (140, None)), (42, 17, (100, None))], pos=(100, 100), absolute=(42,))
    expect_intervention(s._check_locked)

    # Undecodable physical motion is not silently ignored.
    s = fake_screen([(42, 17, None)], pos=(100, 100))
    expect_intervention(s._check_locked)

    # check() stays strict for untrusted XTest and unknown sources even at 1 px.
    s = fake_screen([(7, 17, (101, 100))], pos=(101, 100))
    expect_intervention(s._check_locked)
    s = fake_screen([(-1, 17, (101, 100))], pos=(101, 100))
    expect_intervention(s._check_locked)


def test_check_after_input_limits():
    # Authorized XTest move to target + click + warp restore to original anchor.
    events = [(7, 17, (160, 120)), (7, 15, None), (7, 16, None)]
    s = fake_screen(events, pos=(100, 100), ref=(100, 100))
    s._check_after_input_locked()
    assert s._pointer_ref == (100, 100), s._pointer_ref

    # Physical jitter around the injected target, with pointer restored after,
    # is accepted without moving the persistent anchor.
    s = fake_screen([(7, 17, (160, 120)), (42, 17, (161, 120))], pos=(100, 100), ref=(100, 100), absolute=(42,))
    s._check_after_input_locked()
    assert s._pointer_ref == (100, 100)

    # Physical intentional movement (including out-and-back) still fails.
    s = fake_screen([(42, 17, (190, 120)), (42, 17, (160, 120))], pos=(160, 120), ref=(160, 120), absolute=(42,))
    expect_intervention(s._check_after_input_locked)
    s = fake_screen([], pos=(164, 120), ref=(160, 120))
    expect_intervention(s._check_after_input_locked)

    # Physical button and held button still fail after authorized input.
    s = fake_screen([(42, 15, None)], pos=(160, 120), ref=(160, 120))
    expect_intervention(s._check_after_input_locked)
    s = fake_screen([], pos=(160, 120), ref=(160, 120), mask=0x200)
    expect_intervention(s._check_after_input_locked)

    # Relative +1px jitter during an authorized move, restored afterward.
    s = fake_screen([(7, 17, (160, 120)), (42, 17, (1, 1))], pos=(100, 100), ref=(100, 100))
    s._check_after_input_locked()
    assert s._pointer_ref == (100, 100), s._pointer_ref

    # Authorized button-only call must not commit physical displacement.
    s = fake_screen([(7, 15, None), (7, 16, None), (42, 17, (103, 100))], pos=(103, 100), absolute=(42,))
    s._check_after_input_locked()
    assert s._pointer_ref == (100, 100), s._pointer_ref
    s._drain_raw_events_locked = lambda ignore_sources=None: [(42, 17, (106, 100))]
    s._query_pointer_state_locked = lambda: (106, 100, 0)
    expect_intervention(s._check_locked)

    # G3: an authorized motion event must not swallow undecodable physical motion.
    s = fake_screen([(5, 17, None), (9, 17, None)], pos=(560, 100), ref=(500, 100), xtest=5)
    expect_intervention(s._check_after_input_locked)

    # Physical movement beyond jitter after an authorized move still fails.
    s = fake_screen([(7, 17, (160, 120)), (42, 17, (4, 0))], pos=(100, 100), ref=(100, 100))
    expect_intervention(s._check_after_input_locked)

    # Relative excursion near the origin after an authorized move is not
    # misclassified as absolute jitter.
    e = [(7, 17, (1, 1))] + [(42, 17, (2, 2))] * 10 + [(42, 17, (-2, -2))] * 10
    s = fake_screen(e, pos=(100, 100), ref=(100, 100), xtest=7)
    expect_intervention(s._check_after_input_locked)

    # Unknown source is not trusted during an authorized call.
    s = fake_screen([(-1, 17, (160, 120))], pos=(160, 120), ref=(160, 120))
    expect_intervention(s._check_after_input_locked)


def test_relative_cumulative_and_multi_device():
    for delta in (.4, .45, .5):
        events = [(42, 17, sx._read_motion_axes(1, [d])) for d in [delta]*10 + [-delta]*10]
        expect_intervention(fake_screen(events)._check_locked)
    for delta in (1, 20):
        events = [(7, 17, (20, 600)), (42, 17, (delta, None))]
        screen = fake_screen(events, ref=(8, 600), pos=(8, 600))
        if delta == 1:
            screen._check_after_input_locked()
        else:
            expect_intervention(screen._check_after_input_locked)
    edge = fake_screen([(42, 17, (2, None))], ref=(0, 100), pos=(2, 100))
    edge._check_locked()
    edge._drain_raw_events_locked = lambda: [(42, 17, (2, None)), (42, 17, (-2, None))]
    expect_intervention(edge._check_locked)
    mixed = fake_screen([(42, 17, (1, None)), (43, 17, (101, 100))], pos=(101, 100), absolute=(43,))
    mixed._check_locked()
    expect_intervention(fake_screen([(55, 17, (1, None))])._check_locked)

    # Relative displacement from an earlier check must carry into the next.
    s = fake_screen([(42, 17, (2, 2))], ref=(5, 5), pos=(7, 7))
    s._check_locked()
    s._drain_raw_events_locked = lambda *a: [(42, 17, (2, 2)), (42, 17, (-2, -2))]
    s._query_pointer_state_locked = lambda: (7, 7, 0)
    expect_intervention(s._check_locked)

    # Two physical devices share one pointer; their excursions accumulate.
    e = [(i, 17, (d, d)) for d in (3, -3) for i in (42, 43)]
    s = fake_screen(e, pos=(100, 100), ref=(100, 100))
    expect_intervention(s._check_locked)


GTK_HELPER = r"""
import sys, gi
gi.require_version("Gtk", "3.0")
from gi.repository import Gtk, GLib
title = sys.argv[1]
x, y, w, h = (int(v) for v in sys.argv[2:6])
win = Gtk.Window(title=title)
win.move(x, y)
win.set_default_size(w, h)
da = Gtk.DrawingArea()
da.set_size_request(w, h)
def draw(widget, cr):
    cr.set_source_rgb(0.18, 0.24, 0.32)
    cr.paint()
    for i in range(0, w, 24):
        cr.set_source_rgb((i % 48) / 96 + 0.2, 0.45, 0.7)
        cr.rectangle(i, 0, 12, h)
        cr.fill()
    cr.set_source_rgb(0.95, 0.95, 0.95)
    cr.rectangle(60, 60, 120, 60)
    cr.fill()
    return False
da.connect("draw", draw)
win.add(da)
win.show_all()
GLib.timeout_add(150, lambda: print("ready", flush=True))
Gtk.main()
"""


def xdo(env, *args):
    return subprocess.run(["xdotool", *args], env=env, check=True, capture_output=True, text=True).stdout.strip()


def wait_window(env, title, timeout=5.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        out = subprocess.run(["xdotool", "search", "--onlyvisible", "--name", f"^{title}$"],
                             env=env, capture_output=True, text=True)
        ids = [line for line in out.stdout.splitlines() if line.strip()]
        if ids:
            return ids[-1]
        time.sleep(0.05)
    raise AssertionError(f"window {title} did not appear")


def start_window(env, title, geom):
    proc = subprocess.Popen(["/usr/bin/python3", "-u", "-c", GTK_HELPER, title, *map(str, geom)],
                            env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    wait_window(env, title)
    time.sleep(0.1)
    return proc


def test_x11_integration():
    # Only the Bun wrapper may authorize pointer injection, and only on its
    # own isolated Xvfb display. Standalone runs keep to the pure unit checks.
    if os.environ.get("SCREEN_X11_GUARD_ISOLATED") != "1" or not os.environ.get("DISPLAY"):
        print("skipping X11 integration: isolated display marker not set")
        return
    env = dict(os.environ)
    target = start_window(env, "GuardTarget", (40, 30, 320, 220))
    cover = None
    try:
        xid = int(wait_window(env, "GuardTarget"))
        xdo(env, "windowfocus", str(xid))
        xdo(env, "mousemove", "8", "600")
        time.sleep(0.05)

        with sx.Screen(xid, clicking=True) as screen:
            gx, gy, w, h = screen.geometry()
            rect = (0, 0, w, h)
            frame = screen.capture(rect)
            cx, cy = 120, 90  # inside the white target rectangle

            # Codec-like noise around the captured target is accepted.
            rng = np.random.default_rng(3)
            noisy = np.clip(frame.astype(np.int16) + rng.integers(-3, 4, frame.shape), 0, 255).astype(np.uint8)
            tx, ty = screen.click(cx, cy, rect, noisy)
            assert (tx, ty) == (gx + cx, gy + cy), (tx, ty)

            # Unrelated blinking caret far from the click point is tolerated.
            caret = frame.copy()
            caret[5:25, w - 6:w - 4] ^= 255
            screen.click(cx, cy, rect, caret)

            # Small change at the actual click target is rejected.
            local = frame.copy()
            local[cy - 5:cy + 5, cx - 5:cx + 5] = 255 - local[cy - 5:cy + 5, cx - 5:cx + 5]
            expect_intervention(lambda: screen.click(cx, cy, rect, local), "pixels")

            # Focus guard preserved (root focus is not the target window).
            xdo(env, "windowfocus", "root")
            expect_intervention(lambda: screen.click(cx, cy, rect, frame), "focus")
            xdo(env, "windowfocus", str(xid))

            # Occlusion guard preserved: another viewable window on top at point.
            cover = start_window(env, "GuardCover", (40, 30, 320, 220))
            xdo(env, "windowfocus", str(xid))
            expect_intervention(lambda: screen.click(cx, cy, rect, frame), "topmost")
            cover.terminate()
            cover.wait(timeout=3)
            cover = None
            time.sleep(0.1)
            xdo(env, "windowfocus", str(xid))

            # Authorized XTest motion/click drains through check_after_input and
            # rebases the anchor; subsequent strict check() sees no intervention.
            probe = sx._XOpenDisplay(None)
            sx._XTestFakeMotionEvent(probe, 0, 180, 400, 0)
            sx._XSync(probe, 0)
            sx._XCloseDisplay(probe)
            time.sleep(0.05)
            xdo(env, "click", "1")
            time.sleep(0.05)
            # Real computer.click restores via warp to the original anchor.
            xdo(env, "mousemove", "8", "600")
            time.sleep(0.05)
            screen.check_after_input()
            screen.check()
            assert screen._pointer_ref == (8, 600), screen._pointer_ref

        # Untrusted XTest motion seen by check() still raises "intervention".
        with sx.Screen(xid, clicking=True) as screen:
            xdo(env, "mousemove", "200", "420")
            expect_intervention(screen.check)
    finally:
        if cover is not None:
            cover.terminate()
            cover.wait(timeout=3)
        target.terminate()
        target.wait(timeout=3)


if __name__ == "__main__":
    test_target_matches()
    test_frame_matches_local_and_caret()
    test_read_motion_axes()
    test_check_physical_limits()
    test_check_after_input_limits()
    test_relative_cumulative_and_multi_device()
    test_x11_integration()
    print("screen_x11 guard tests passed")
