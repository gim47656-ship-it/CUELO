import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const PYTHON = join(homedir(), ".omp/python-env/bin/python");
const MODELS = join(homedir(), ".omp/ocr-models");
const SCRIPT = join(import.meta.dir, "../lib/company_mask.py");
const FIXTURE = join(import.meta.dir, "fixtures/company-drawing.py");
const SECRET = "SecretAuthor-Gaon";
const PATTERNS = {
  PHONE: "(?<!\\d)0\\d{1,2}[-. ]?\\d{3,4}[-. ]?\\d{4}(?!\\d)",
  EMAIL: "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}",
};

interface Reply { image: string; mimeType: string; masked: { kind: string; box: number[] }[]; review: boolean; reasons: string[]; error?: string }
interface Finding {
  sameSize: boolean; changedOutside: number; unread: string[]; leaked: string[]; lost: string[];
  marksLeft: number[][]; clearHidden: number[][];
}

/** A Korean font of this PC, or undefined when the OCR environment, a model or a font is missing. */
function koreanFont(): string | undefined {
  if (process.platform !== "linux" || ![PYTHON, join(MODELS, "korean_PP-OCRv5_rec_mobile.onnx"), join(MODELS, "ppocrv5_korean_dict.txt")].every(existsSync)) return undefined;
  if (spawnSync(PYTHON, ["-c", "import rapidocr_onnxruntime, cv2, numpy, PIL"]).status !== 0) return undefined;
  const fonts = (spawnSync("fc-list", [":lang=ko", "file"], { encoding: "utf8" }).stdout ?? "").split("\n").map((line) => line.replace(/:\s*$/, "").trim());
  return fonts.find((file) => /NanumGothic\.(ttf|otf)$/.test(file)) ?? fonts.find((file) => /Gothic|Sans/.test(file) && /\.tt[fc]$/.test(file));
}

const font = koreanFont();

function mask(image: Buffer): { status: number | null; reply: Reply } {
  const run = spawnSync(PYTHON, [SCRIPT], {
    input: JSON.stringify({ image: image.toString("base64"), words: ["가온정밀", "GAON PRECISION"], patterns: PATTERNS, modelsDir: MODELS }),
    encoding: "utf8", maxBuffer: 64 << 20,
  });
  return { status: run.status, reply: JSON.parse(run.stdout) as Reply };
}

function chunkNames(png: Buffer): Set<string> {
  const names = new Set<string>();
  for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) names.add(png.toString("latin1", at + 4, at + 8));
  return names;
}

describe.skipIf(!font)("company_mask.py", () => {
  const names = ["korean.png", "english.png", "english.jpg", "parts.png", "code.png", "settings.png"];
  const replies: Record<string, Reply> = {};
  let dir = "";
  let findings: Record<string, Finding> = {};

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "company-mask-"));
    execFileSync(PYTHON, [FIXTURE, "draw", dir, font!]);
    for (const name of names) {
      const { status, reply } = mask(readFileSync(join(dir, name)));
      expect(status).toBe(0);
      replies[name] = reply;
      writeFileSync(join(dir, `masked-${name}`), Buffer.from(reply.image, "base64"));
    }
    const boxes = Object.fromEntries(names.map((name) => [name, replies[name].masked.map((item) => item.box)]));
    findings = JSON.parse(execFileSync(PYTHON, [FIXTURE, "check", dir, MODELS], { input: JSON.stringify(boxes), encoding: "utf8" }));
  }, 180_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  for (const name of ["korean.png", "english.png", "english.jpg", "parts.png"]) {
    test(`${name}: company details are gone and technical details are still read`, () => {
      const found = findings[name];
      expect(found.unread).toEqual([]);
      expect(found.leaked).toEqual([]);
      expect(found.marksLeft).toEqual([]);
      expect(found.lost).toEqual([]);
      expect(found.clearHidden).toEqual([]);
      expect(found.sameSize).toBe(true);
      expect(replies[name].review).toBe(false);
    });
  }

  test("PNG pixels outside the boxes are identical", () => {
    for (const name of names.filter((item) => item.endsWith(".png"))) expect(findings[name].changedOutside).toBe(0);
  });

  test("the result carries no metadata of the source", () => {
    for (const name of names) {
      const result = Buffer.from(replies[name].image, "base64");
      expect(readFileSync(join(dir, name)).includes(SECRET)).toBe(true);
      expect(result.includes(SECRET)).toBe(false);
      if (name.endsWith(".png")) expect([...chunkNames(result)].sort()).toEqual(["IDAT", "IEND", "IHDR"]);
      else expect(result.includes("Exif")).toBe(false);
      expect(replies[name].mimeType).toBe(name.endsWith(".png") ? "image/png" : "image/jpeg");
    }
  });

  test("ordinary screenshots come back untouched without a review", () => {
    for (const name of ["code.png", "settings.png"]) {
      expect(replies[name].masked).toEqual([]);
      expect(replies[name].review).toBe(false);
    }
  });

  test("edge cases of names, patterns, labels and 16-bit pictures", () => {
    const script = `
import re, sys
sys.path.insert(0, sys.argv[1])
sys.dont_write_bytecode = True
import cv2
import company_mask as c
import numpy as np
def text(value, x=0, y=0):
    return c.Text(value, np.array([[x + i * 12, y, x + i * 12 + 12, y + 24] for i in range(len(value))], float), 1, [])
assert not c.find_words([text('16')], ['LG'])
assert c.find_words([text('LG')], ['LG']) and c.find_words([text('GA0N')], ['GAON'])
assert c.find_patterns([text('1. 010-1234-5678')], {'PHONE': re.compile(r'(?<!\\S)010-\\d{4}-\\d{4}(?!\\S)')})
labels = [text(value, 0, i * 40) for i, value in enumerate(['TITLE', 'SCALE', 'MATERIAL', 'COMPANY', 'CHECKED', 'APPROVED'])]
assert len(list(c.title_blocks(labels, c.Found()))) == 1
page = np.full((300, 700, 3), 255, np.uint8)
for x in (100, 300):
    cv2.rectangle(page, (x, 100), (x + 200, 160), (0, 0, 0), 3)
found = c.Found()
c.Block(page, [text('DRAWN', 160, 118), text('DATE', 370, 118)], [160, 118, 418, 142], 24, found).hide()
assert 'title block label without a value' in found.reasons, found.reasons
for shape in ((40, 60), (40, 60, 3)):
    deep = np.random.default_rng(1).integers(0, 65536, shape, np.uint16)
    pixels, _, jpeg = c.load(cv2.imencode('.png', deep)[1].tobytes())
    back = cv2.imdecode(np.frombuffer(c.base64.b64decode(c.encode(pixels, jpeg)), np.uint8), cv2.IMREAD_UNCHANGED)
    assert back.dtype == np.uint16 and (back == deep).all()
`;
    const run = spawnSync(PYTHON, ["-B", "-c", script, join(import.meta.dir, "../lib")], { encoding: "utf8" });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
  });

  test("a broken Python environment still answers with a JSON error", () => {
    const run = spawnSync(PYTHON, ["-S", SCRIPT], { input: "{}", encoding: "utf8" });
    expect(run.status).not.toBe(0);
    expect(JSON.parse(run.stdout).error).toBeString();
  });

  test("a file that is not a picture is an error, never a pass-through", () => {
    const { status, reply } = mask(Buffer.from("not a picture"));
    expect(status).not.toBe(0);
    expect(reply.error).toBeString();
    expect(reply.image).toBeUndefined();
  });
});
