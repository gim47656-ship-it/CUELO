import { afterAll, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { authorizeOpened, openAllowedPath, readOpened, statAllowedPath } from "./open";
import { watchFile } from "./watch";

const base = fs.mkdtempSync(path.join(os.tmpdir(), "files-open-"));
const root = path.join(base, "root");
const outside = path.join(base, "outside");
fs.mkdirSync(root);
fs.mkdirSync(outside);
fs.writeFileSync(path.join(root, "inside.txt"), "inside");
fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
const roots = new Set([root]);
afterAll(() => fs.rmSync(base, { recursive: true, force: true }));

test("a file inside the roots opens and reads through the descriptor", () => {
  const opened = openAllowedPath(path.join(root, "inside.txt"), roots);
  if (typeof opened === "string") throw new Error(opened);
  try {
    expect(opened.realPath).toBe(fs.realpathSync(path.join(root, "inside.txt")));
    expect(fs.readFileSync(opened.fd, "utf8")).toBe("inside");
  } finally {
    fs.closeSync(opened.fd);
  }
});

test("a symlink inside the roots that points outside is denied, a missing path is not found", () => {
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
  expect(openAllowedPath(path.join(root, "link.txt"), roots)).toBe("denied");
  expect(openAllowedPath(path.join(root, "missing.txt"), roots)).toBe("not-found");
});

test("a path swapped to an allowed file after the outside file was opened is denied", () => {
  // The race: the request path pointed outside when it was opened, then was swapped to an allowed file before the check.
  const swapped = path.join(root, "swapped.txt");
  fs.symlinkSync(path.join(outside, "secret.txt"), swapped);
  const fd = fs.openSync(swapped, "r");
  try {
    fs.rmSync(swapped);
    fs.symlinkSync(path.join(root, "inside.txt"), swapped);
    expect(authorizeOpened(fd, fs.fstatSync(fd), swapped, roots)).toBeNull();
  } finally {
    fs.closeSync(fd);
  }
});

test("a session-referenced path opens outside the roots only as written, never through a symlink", () => {
  const realOutside = fs.realpathSync(outside);
  const opened = openAllowedPath(path.join(realOutside, "secret.txt"), "exact");
  if (typeof opened === "string") throw new Error(opened);
  expect(opened.realPath).toBe(path.join(realOutside, "secret.txt"));
  fs.closeSync(opened.fd);

  // The session mentioned out.txt; it was a symlink, or became one, to a file the session never named.
  const referenced = path.join(realOutside, "out.txt");
  fs.symlinkSync(path.join(realOutside, "secret.txt"), referenced);
  expect(openAllowedPath(referenced, "exact")).toBe("denied");
  // A symlinked directory along the path redirects the same way.
  fs.symlinkSync(fs.realpathSync(root), path.join(realOutside, "dirlink"));
  expect(openAllowedPath(path.join(realOutside, "dirlink", "inside.txt"), "exact")).toBe("denied");
  // A hard link is a second name for the same file: the session named the link, not the file behind it.
  fs.writeFileSync(path.join(realOutside, "key.txt"), "key");
  fs.linkSync(path.join(realOutside, "key.txt"), path.join(realOutside, "hard.txt"));
  expect(openAllowedPath(path.join(realOutside, "hard.txt"), "exact")).toBe("denied");
  // A real single-name file whose name happens to end like the kernel's deleted marker still opens.
  const report = path.join(realOutside, "report (deleted)");
  fs.writeFileSync(report, "report");
  const reportOpened = openAllowedPath(report, "exact");
  if (typeof reportOpened === "string") throw new Error(reportOpened);
  fs.closeSync(reportOpened.fd);
});

test("a watched path re-checks each change: stats when allowed, denied once it names an outside file", () => {
  const watched = path.join(root, "watched.txt");
  fs.writeFileSync(watched, "abc");
  const stat = statAllowedPath(watched, roots);
  expect(typeof stat === "string" ? stat : stat.size).toBe(3);
  fs.rmSync(watched);
  expect(statAllowedPath(watched, roots)).toBe("not-found");
  fs.symlinkSync(path.join(outside, "secret.txt"), watched);
  expect(statAllowedPath(watched, roots)).toBe("denied");
  expect(statAllowedPath(watched, "exact")).toBe("denied");
});

test("a watch ends without a change event once the path fails the check", async () => {
  const watched = path.join(root, "watch-end.txt");
  fs.writeFileSync(watched, "abc");
  const response = watchFile(watched, fs.statSync(watched), () => "denied");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  expect(decoder.decode((await reader.read()).value)).toContain("event: connected");
  fs.appendFileSync(watched, "d");
  const next = await reader.read();
  expect(next.done).toBe(true);
});

test("a watched file that goes missing and comes back with the same size and time is reported again", async () => {
  const watched = path.join(root, "watch-back.txt");
  fs.writeFileSync(watched, "abc");
  const original = fs.statSync(watched);
  let calls = 0;
  // The first event sees the path missing; every later one sees a file with the original size and time.
  const response = watchFile(watched, original, () => (calls++ === 0 ? "not-found" : original));
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  expect(decoder.decode((await reader.read()).value)).toContain("event: connected");
  fs.appendFileSync(watched, "d");
  expect(decoder.decode((await reader.read()).value)).toContain('"size":0');
  // A separate event: fs.watch folds events that arrive close together into one.
  await new Promise((resolve) => setTimeout(resolve, 150));
  fs.appendFileSync(watched, "e");
  expect(decoder.decode((await reader.read()).value)).toContain(`"size":${original.size}`);
  await reader.cancel();
});

test("reads stop at the size the check saw even if the file grew afterwards", () => {
  const growing = path.join(root, "growing.txt");
  fs.writeFileSync(growing, "1234");
  const opened = openAllowedPath(growing, roots);
  if (typeof opened === "string") throw new Error(opened);
  try {
    fs.appendFileSync(growing, "5678");
    expect(readOpened(opened.fd, opened.stat.size).toString()).toBe("1234");
  } finally {
    fs.closeSync(opened.fd);
  }
});
