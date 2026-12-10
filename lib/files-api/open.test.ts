import { afterAll, expect, test } from "bun:test";
import fs from "fs";
import os from "os";
import path from "path";
import { authorizeOpened, openAllowedPath, readOpened, statAllowedPath } from "./open";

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

test("the session-reference rule opens without a root check", () => {
  const opened = openAllowedPath(path.join(outside, "secret.txt"), null);
  if (typeof opened === "string") throw new Error(opened);
  expect(opened.realPath).toBeNull();
  fs.closeSync(opened.fd);
});

test("a watched path re-checks each change: stats when allowed, null once it names an outside file", () => {
  const watched = path.join(root, "watched.txt");
  fs.writeFileSync(watched, "abc");
  expect(statAllowedPath(watched, roots)?.size).toBe(3);
  fs.rmSync(watched);
  fs.symlinkSync(path.join(outside, "secret.txt"), watched);
  expect(statAllowedPath(watched, roots)).toBeNull();
  expect(statAllowedPath(watched, null)?.size).toBe(6);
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
