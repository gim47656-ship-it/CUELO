import { afterAll, expect, spyOn, test } from "bun:test";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import { openAllowedPath, readOpened, readWithinLimit, statAllowedPath } from "./open";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "files-open-errors-"));
const roots = new Set([root]);
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test("a socket is not a regular file and an unreadable file is denied, not reported missing", async () => {
  const socketPath = path.join(root, "s.sock");
  const server = net.createServer().listen(socketPath);
  await new Promise((resolve) => server.once("listening", resolve));
  try {
    expect(openAllowedPath(socketPath, roots)).toBe("not-regular");
  } finally {
    server.close();
  }
  const locked = path.join(root, "locked.txt");
  fs.writeFileSync(locked, "x");
  fs.chmodSync(locked, 0);
  // root ignores file modes, so only an unprivileged run can see EACCES.
  if (process.getuid?.() !== 0) expect(openAllowedPath(locked, roots)).toBe("denied");
});

test("a failing stat during a watch recheck is denied instead of throwing", () => {
  const file = path.join(root, "watched.txt");
  fs.writeFileSync(file, "abc");
  const spy = spyOn(fs, "fstatSync").mockImplementationOnce(() => {
    throw Object.assign(new Error("stale"), { code: "ESTALE" });
  });
  try {
    expect(statAllowedPath(file, roots)).toBe("denied");
  } finally {
    spy.mockRestore();
  }
});

test("a pseudo-file that reports size 0 is read to end of file, within the limit", () => {
  if (!fs.existsSync("/proc/version")) return;
  const opened = openAllowedPath("/proc/version", "exact");
  if (typeof opened === "string") throw new Error(opened);
  try {
    expect(opened.stat.size).toBe(0);
    expect(readOpened(opened.fd, 1024).toString()).toBe(fs.readFileSync("/proc/version", "utf8").slice(0, 1024));
    expect(readOpened(opened.fd, 5).length).toBe(5);
  } finally {
    fs.closeSync(opened.fd);
  }
});

test("a preview reads exactly the checked size and refuses size-0 content over the limit", () => {
  const file = path.join(root, "grow.txt");
  fs.writeFileSync(file, "1234");
  const opened = openAllowedPath(file, roots);
  if (typeof opened === "string") throw new Error(opened);
  try {
    fs.appendFileSync(file, "5678");
    expect(readWithinLimit(opened.fd, opened.stat, 100)?.toString()).toBe("1234");
    // A pseudo-file reports size 0: its whole content counts, and more than the limit is refused rather than cut.
    const zero = { ...opened.stat, size: 0 } as fs.Stats;
    expect(readWithinLimit(opened.fd, zero, 100)?.toString()).toBe("12345678");
    expect(readWithinLimit(opened.fd, zero, 7)).toBeNull();
    expect(readWithinLimit(opened.fd, opened.stat, 3)).toBeNull();
  } finally {
    fs.closeSync(opened.fd);
  }
});
