import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "../../tools/cp949-edit/cp949_edit.py");
const HANGUL = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]); // 한글
const DDOM = Buffer.from([0x8c, 0x63]); // 똠, only in the CP949 extension of EUC-KR
const bytes = (...parts: Array<string | Buffer>) => Buffer.concat(parts.map((part) => Buffer.from(part as string)));

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "cp949-edit-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function file(name: string, content: Buffer) {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}
function run(args: string[], stdin = "") {
  const result = Bun.spawnSync(["python3", script, ...args], { stdin: Buffer.from(stdin) });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}
const block = (path: string, old: string, next: string) => `FILE ${path}\n<<<<<<<\n${old}\n=======\n${next}${next && "\n"}>>>>>>>\n`;

test("replaces whole lines and leaves every other byte, ending and missing final newline alone", () => {
  const path = file("a.vb", bytes("' ", DDOM, "\r\nA = 1\nB = 2\r\n' ", HANGUL));
  expect(run(["apply"], block(path, "A = 1\nB = 2", "A = 1 ' 한글\nC = 3\nB = 2") + block(path, "' 한글", "' 똠")).code).toBe(0);
  expect(readFileSync(path)).toEqual(bytes("' ", DDOM, "\r\nA = 1 ' ", HANGUL, "\nC = 3\nB = 2\r\n' ", DDOM));
  expect(run(["show", path, "2-2"]).out).toBe("2:A = 1 ' 한글\n");
});

test("deletes only the matched lines, and a final newline is not a blank line", () => {
  const path = file("a.vb", bytes("' ", HANGUL, "\r\n\r\nB"));
  expect(run(["apply"], block(path, "B", "")).code).toBe(0);
  expect(readFileSync(path)).toEqual(bytes("' ", HANGUL, "\r\n\r\n"));
  expect(run(["apply"], block(path, "", "X")).code).toBe(0);
  expect(readFileSync(path)).toEqual(bytes("' ", HANGUL, "\r\nX\r\n"));
  expect(run(["apply"], block(path, "", "Y")).err).toContain("matches 0 places");
  expect(run(["show", path]).out).toBe("1:' 한글\n2:X\n");
});

test("accepts a result whose CP949 bytes also happen to be valid UTF-8", () => {
  const path = file("a.vb", bytes(HANGUL, "\n"));
  const char = new TextDecoder("euc-kr").decode(Buffer.from([0xc2, 0xa1]));
  expect(run(["apply"], block(path, "한글", char)).code).toBe(0);
  expect(readFileSync(path)).toEqual(Buffer.from([0xc2, 0xa1, 0x0a]));
});

test("a file that cannot be written leaves the others as they were", () => {
  const good = file("good.vb", bytes(HANGUL, "\nA\n"));
  mkdirSync(join(dir, "locked"));
  const locked = file("locked/b.vb", bytes(HANGUL, "\nA\n"));
  chmodSync(join(dir, "locked"), 0o555);
  try {
    expect(run(["apply"], block(good, "A", "B") + block(locked, "A", "B")).code).toBe(1);
  } finally {
    chmodSync(join(dir, "locked"), 0o755);
  }
  expect(readFileSync(good)).toEqual(bytes(HANGUL, "\nA\n"));
  expect(readdirSync(dir).sort()).toEqual(["good.vb", "locked"]);
});

/** Runs an apply with `patch` (Python) applied to the module first, to land another program's save at an exact moment. */
function applyPatched(patch: string, stdin: string) {
  const probe = `import os, sys; sys.path.insert(0, ${JSON.stringify(join(script, ".."))})\nimport cp949_edit as c\n${patch}\nc.apply(sys.stdin.read(), False)\n`;
  const result = Bun.spawnSync(["python3", "-B", "-c", probe], { stdin: Buffer.from(stdin) });
  return { code: result.exitCode, err: result.stderr.toString() };
}

test("a save that lands just before the replacement is kept, and files already replaced go back", () => {
  const first = file("first.vb", bytes(HANGUL, "\nA\n"));
  const second = file("second.vb", bytes(HANGUL, "\nA\n"));
  const { code } = applyPatched(`
real = c.swap
def swap(path, expected, source):
    if path.endswith("second.vb"):
        open(path, "ab").write(b"OTHER\\n")
    real(path, expected, source)
c.swap = swap`, block(first, "A", "B") + block(second, "A", "B"));
  expect(code).not.toBe(0);
  expect(readFileSync(first)).toEqual(bytes(HANGUL, "\nA\n"));
  expect(readFileSync(second)).toEqual(bytes(HANGUL, "\nA\nOTHER\n"));
  expect(readdirSync(dir).sort()).toEqual(["first.vb", "second.vb"]);
});

test("putting files back never overwrites a save made after the replacement, and says where the original is", () => {
  const first = file("first.vb", bytes(HANGUL, "\nA\n"));
  const second = file("second.vb", bytes(HANGUL, "\nA\n"));
  const { code, err } = applyPatched(`
real, saved = c.swap, []
def swap(path, expected, source):
    real(path, expected, source)
    if not saved:
        saved.append(path)
        for name in ("first.vb", "second.vb"):
            open(os.path.join(os.path.dirname(path), name), "ab").write(b"OTHER\\n")
c.swap = swap`, block(first, "A", "B") + block(second, "A", "B"));
  expect(code).not.toBe(0);
  expect(readFileSync(first)).toEqual(bytes(HANGUL, "\nB\nOTHER\n"));
  expect(readFileSync(second)).toEqual(bytes(HANGUL, "\nA\nOTHER\n"));
  const kept = /its original is (.+)$/m.exec(err)![1]!;
  expect(readFileSync(kept)).toEqual(bytes(HANGUL, "\nA\n"));
});

test.skipIf(process.platform === "win32")("a SIGTERM between two replacements, as a tool timeout sends, leaves every file as it was", () => {
  const first = file("first.vb", bytes(HANGUL, "\nA\n"));
  const second = file("second.vb", bytes(HANGUL, "\nA\n"));
  const { code, err } = applyPatched(`
import signal
real, done = c.swap, []
def swap(path, expected, source):
    real(path, expected, source)
    if not done:
        done.append(path)
        os.kill(os.getpid(), signal.SIGTERM)
c.swap = swap`, block(first, "A", "B") + block(second, "A", "B"));
  expect(code).toBe(1);
  expect(err).toContain("SIGTERM");
  expect(readFileSync(first)).toEqual(bytes(HANGUL, "\nA\n"));
  expect(readFileSync(second)).toEqual(bytes(HANGUL, "\nA\n"));
  expect(readdirSync(dir).sort()).toEqual(["first.vb", "second.vb"]);
});

test("a temporary file that cannot be removed does not turn a finished edit into a failure", () => {
  const path = file("a.vb", bytes(HANGUL, "\nA\n"));
  const { code, err } = applyPatched(`
def unlink(target):
    raise PermissionError("held open")
os.unlink = unlink`, block(path, "A", "B"));
  expect(code).toBe(0);
  expect(err).toContain("leftover");
  expect(readFileSync(path)).toEqual(bytes(HANGUL, "\nB\n"));
});

test("one refused block leaves every file of the call untouched", () => {
  const good = file("good.vb", bytes(HANGUL, "\r\nA\r\n"));
  const twice = file("twice.vb", bytes(HANGUL, "\r\nA\r\nA\r\n"));
  const cases = [
    [block(good, "A", "B") + block(twice, "A", "B"), "matches 2 places (lines 2, 3)"],
    [block(good, "A", "B") + block(twice, "missing", "B"), "matches 0 places"],
    [block(good, "A", "B") + block(twice, "한글", "x\n😀"), "twice.vb:2: CP949 has no"],
    [block(good, "A", "B") + `FILE ${twice}\n<<<<<<<\n한글\n`, "not closed"],
  ];
  for (const [edit, reason] of cases) {
    const result = run(["apply"], edit);
    expect(result.code).toBe(1);
    expect(result.err).toContain(reason);
  }
  expect(readFileSync(good)).toEqual(bytes(HANGUL, "\r\nA\r\n"));
  expect(readFileSync(twice)).toEqual(bytes(HANGUL, "\r\nA\r\nA\r\n"));
  expect(readdirSync(dir).sort()).toEqual(["good.vb", "twice.vb"]);
});

test("refuses UTF-8 files and bytes that are not CP949, and takes an ASCII-only file only when told to", () => {
  expect(run(["show", file("utf8.vb", Buffer.from("한글\n"))]).err).toContain("use `edit`");
  expect(run(["show", file("bom.vb", Buffer.from("\ufeffA\n"))]).err).toContain("use `edit`");
  expect(run(["show", file("broken.vb", Buffer.from([0x41, 0xff, 0x0a]))]).err).toContain("not CP949 at byte 1");
  const ascii = file("ascii.vb", bytes("A\r\n"));
  expect(run(["apply"], block(ascii, "A", "' 한글")).err).toContain("may be UTF-8");
  expect(readFileSync(ascii)).toEqual(bytes("A\r\n"));
  expect(run(["apply", "--ascii"], block(ascii, "A", "' 한글")).code).toBe(0);
  expect(readFileSync(ascii)).toEqual(bytes("' ", HANGUL, "\r\n"));
});
