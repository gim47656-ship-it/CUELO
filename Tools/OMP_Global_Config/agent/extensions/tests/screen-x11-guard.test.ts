import { test, expect } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Never touch the caller's desktop: the Python test only gets our Xvfb display.
const python = join(homedir(), ".omp/python-env/bin/python");
const native = process.platform === "linux" && Bun.which("Xvfb") && Bun.which("xdotool")
  && existsSync(python) && existsSync("/usr/bin/python3");
const script = join(import.meta.dir, "screen_x11_guard_test.py");

test.skipIf(process.platform !== "linux" || !existsSync(python))("screen_x11 region and motion limits without a display", () => {
  const out = execFileSync(python, ["-B", script], {
    env: { ...process.env, DISPLAY: "", SCREEN_X11_GUARD_ISOLATED: "" }, encoding: "utf8",
  });
  expect(out).toContain("screen_x11 guard tests passed");
});

test.skipIf(!native)("screen_x11 targets tolerate codec noise/caret and physical control enforces limits", async () => {
  const server = spawn("Xvfb", ["-displayfd", "1", "-screen", "0", "1024x768x24", "-nolisten", "tcp"]);
  try {
    const display = String((await once(server.stdout, "data"))[0]).trim();
    expect(display).toMatch(/^\d+$/);
    const env = {
      ...process.env, DISPLAY: `:${display}`, XDG_SESSION_TYPE: "x11", GDK_BACKEND: "x11",
      SCREEN_X11_GUARD_ISOLATED: "1",
    };
    const out = execFileSync(python, ["-B", script], {
      env, encoding: "utf8", timeout: 25_000,
    });
    expect(out).toContain("screen_x11 guard tests passed");
  } finally {
    server.kill();
  }
}, 30_000);
