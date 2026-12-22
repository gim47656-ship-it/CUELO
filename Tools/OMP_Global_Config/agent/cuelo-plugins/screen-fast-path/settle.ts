// Loaded inside the eval kernel by a guarded cell (cell.ts): waits after an input until the window has changed and gone
// quiet, never longer than the wait the model wrote.
import { readFile, rm } from "node:fs/promises";
import { inflateSync } from "node:zlib";

type Window = { screenshot(options: { silent: true }): Promise<{ path: string }> };

const POLL_MS = 200;
// No look starts this close to the limit, so one under way there has hung rather than just begun.
const LAST_LOOK_MS = 500;
// A blinking caret, a clock or a moved pointer stays below this; a button or field that reacts does not.
const CHANGED_BYTES = 2_000;

/** Raw (still row-filtered) pixels. A PNG row depends only on itself and the row above, so equal areas stay equal. */
function pixels(png: Buffer): Buffer {
  const parts: Buffer[] = [];
  for (let at = 8; at + 12 <= png.length; at += 12 + png.readUInt32BE(at)) {
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") parts.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)));
  }
  return inflateSync(Buffer.concat(parts));
}

function differs(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return true;
  let count = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && ++count >= CHANGED_BYTES) return true;
  return false;
}

async function look(win: Window): Promise<Buffer> {
  const { path } = await win.screenshot({ silent: true });
  try {
    return await readFile(path);
  } finally {
    await rm(path, { force: true });
  }
}

/** Never throws: the input is already sent. The returned line carries a failed look's reason to the router. */
export async function settle(win: Window, limitMs: number): Promise<string> {
  const start = performance.now();
  const elapsed = () => performance.now() - start;
  const deadline = Bun.sleep(limitMs);
  const expired = deadline.then(() => undefined);
  const quietMs = Math.min(Math.max(limitMs / 4, 800), 3_000);
  let base: Buffer | undefined;
  let last: { png: Buffer; raw: Buffer } | undefined;
  let changed = false;
  // The two latest distinct pictures: a caret flips between them, anything still moving keeps bringing new ones.
  let recent: Buffer[] = [];
  let since = 0;
  try {
    while (elapsed() < limitMs - LAST_LOOK_MS) {
      const png = await Promise.race([look(win), expired]);
      // Whether that look was refused stays unknown, so the router must ask for a fresh read before more input.
      if (!png) return `waited the full ${limitMs / 1000}s; looking at the window timed out`;
      if (!last?.png.equals(png)) {
        const raw = pixels(png);
        if (!recent.some((seen) => seen.equals(png)) || last && differs(last.raw, raw)) since = elapsed();
        recent = [...recent.filter((seen) => !seen.equals(png)).slice(-1), png];
        base ??= raw;
        changed ||= differs(base, raw);
        last = { png, raw };
      }
      if (changed && elapsed() - since >= quietMs) return `settled after ${(elapsed() / 1000).toFixed(1)}s of ${limitMs / 1000}s`;
      await Bun.sleep(Math.min(POLL_MS, Math.max(0, limitMs - elapsed())));
    }
    await deadline;
  } catch (error) {
    await deadline;
    return `waited the full ${limitMs / 1000}s; looking at the window failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  return `waited the full ${limitMs / 1000}s`;
}
