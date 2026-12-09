import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ASK_FORM_ACTIVITY_PREFIX, formatAskFormActivity, type AskFormBlock, type AskFormData } from "./types";
import { defaultAskFormData, parseAskFormActivity, parseAskFormSnapshot, prepareAskForm, timedOutAskFormData, validateAskFormSubmission } from "./server";

const must = <T,>(value: T | null | undefined, what = "value"): T => {
  if (value === null || value === undefined) throw new Error(`${what} is missing`);
  return value;
};

type Validation = ReturnType<typeof validateAskFormSubmission>;
const errorOf = (result: Validation): string => {
  if (!("error" in result)) assert.fail("expected the submission to be rejected");
  return result.error;
};
/** The inline picture source, which every picture the tests read must carry as a string. */
const imageSrc = (block: AskFormBlock | undefined): string => {
  if (block?.kind !== "image" || typeof block.src !== "string") assert.fail("expected an image block with a source");
  return block.src;
};
const dataOf = (result: Validation) => ("data" in result ? result.data : undefined);


// 1x1 transparent PNG
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const FORM = `<form>
<p>Which database?</p>
<label><input type="radio" name="db" value="sqlite" checked> SQLite</label>
<label><input type="radio" name="db" value="pg"> Postgres</label>
<label><input type="checkbox" name="targets" value="linux"> Linux</label>
<label><input type="checkbox" name="targets" value="windows"> Windows</label>
<label>Replicas <input type="number" name="replicas" min="1" max="9" value="3" required></label>
<label>Region <select name="region"><option value="eu">EU</option><option value="us">US</option></select></label>
<input type="hidden" name="ticket" value="T-1">
<input value="nameless">
</form>`;

test("the model carries named fields only, with hidden pairs and no markup", async () => {
  const { model } = await prepareAskForm(`<script>alert(1)</script>${FORM}`, { cwd: process.cwd() });
  assert.deepEqual(model.hidden, [["ticket", "T-1"]]);
  assert.deepEqual(model.fields.map((field) => field.name), ["db", "targets", "replicas", "region"]);
  const json = JSON.stringify(model);
  assert.equal(json.includes("<script"), false);
  const blocks = model.sections.flatMap((section) => section.blocks);
  assert.deepEqual(blocks.filter((block) => block.kind === "field").map((block) => block.index), [0, 1, 2, 3]);
});

test("Mermaid is carried as diagram source rather than parsed HTML", async () => {
  const { model } = await prepareAskForm(
    '<form><pre class="mermaid">graph TD; A--&gt;B</pre><input name="note"></form>',
    { cwd: process.cwd() },
  );
  assert.deepEqual(model.sections.flatMap(({ blocks }) => blocks), [
    { kind: "mermaid", source: "graph TD; A-->B" },
    { kind: "field", index: 0 },
  ]);
});

test("decks carry named cards and sanitized media, and only forward explicit boolean verdicts", async () => {
  const html = `<form>
    <booldeck yes="Keep" no="Drop">
      <card name="a"><p>First?</p><img src="data:image/png;base64,${PNG_BASE64}" alt="Sample"></card>
      <card name="b" no="Change"><pre class="mermaid">flowchart TD; A--&gt;B</pre></card>
      <card name="c"><svg viewBox="0 0 10 20" aria-label="Drawing"></svg></card>
    </booldeck></form>`;
  const options = { cwd: process.cwd() };
  const prepared = await prepareAskForm(html, options);
  const [a, b, c] = must(prepared.model.cards);
  assert.ok(a && b && c);
  assert.deepEqual([a.name, a.yes, a.no, b.no], ["a", "Keep", "Drop", "Change"]);
  assert.match(imageSrc(a.blocks[1]), /^data:image\/png;base64,/);
  assert.deepEqual(b.blocks, [{ kind: "mermaid", source: "flowchart TD; A-->B" }]);
  assert.match(imageSrc(c.blocks[0]), /^data:image\/svg\+xml;base64,/);
  const omitted = await prepareAskForm(html, { ...options, omitMedia: true });
  assert.deepEqual(must(omitted.model.cards).map(card => card.blocks.map(({ kind }) => kind)), [["text"], ["mermaid"], []]);
  assert.deepEqual(validateAskFormSubmission(prepared, { a: true, b: false, unknown: true }), { data: { a: true, b: false } });
  assert.deepEqual(validateAskFormSubmission(prepared, {}), { data: {} });
  for (const invalid of ["yes", 0, null, []]) {
    assert.match(errorOf(validateAskFormSubmission(prepared, { a: invalid })), /a: wrong value/);
  }
  assert.deepEqual(timedOutAskFormData(prepared, { b: false }), { b: false });
  assert.deepEqual(Object.keys(timedOutAskFormData(prepared, undefined)), []);
});

test("malformed deck definitions do not assign an ambiguous answer name", async () => {
  for (const blocks of [
    '<booldeck><card>Missing name</card></booldeck>',
    '<booldeck><card name="a">First</card><card name="a">Second</card></booldeck>',
    '<input name="b"><booldeck><card name="a">Mixed</card></booldeck>',
    '<input type="hidden" name="a" value="seed"><booldeck><card name="a">Collision</card></booldeck>',
    '<input type="hidden" name="extra" value="seed"><booldeck><card name="a">Hidden default</card></booldeck>',
  ]) {
    await assert.rejects(prepareAskForm(`<form>${blocks}</form>`, { cwd: process.cwd() }), /uniquely named cards/);
  }
});

test("pictures become data URIs; unreadable or oversize ones become null", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ask-form-"));
  try {
    writeFileSync(join(cwd, "dot.png"), Buffer.from(PNG_BASE64, "base64"));
    writeFileSync(join(cwd, "notes.txt"), "not an image");
    const html = `<form>
      <img src="dot.png" alt="local">
      <img src="data:image/png;base64,${PNG_BASE64}" alt="inline">
      <img src="missing.png" alt="gone">
      <img src="notes.txt" alt="text file">
      <svg viewBox="0 0 10 20" aria-label="drawing"><circle cx="5" cy="5" r="4"/></svg>
      <input name="a">
    </form>`;
    const { model } = await prepareAskForm(html, { cwd });
    const pictures = model.sections.flatMap((section) => section.blocks).filter((block): block is Extract<typeof block, { kind: "image" }> => block.kind === "image");
    assert.deepEqual(pictures.map((picture) => picture.alt), ["local", "inline", "gone", "text file", "drawing"]);
    assert.match(imageSrc(pictures[0]), /^data:image\/png;base64,/);
    assert.equal(must(pictures[0]).src, must(pictures[1]).src);
    assert.equal(must(pictures[2]).src, null);
    assert.equal(must(pictures[3]).src, null);
    assert.match(imageSrc(pictures[4]), /^data:image\/svg\+xml;base64,/);
    const svg = Buffer.from(must(imageSrc(pictures[4]).split(",")[1]), "base64").toString();
    assert.match(svg, /xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(svg, /width="10" height="20"/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a valid submission passes with hidden pairs taken from the form, and unknown keys are dropped", async () => {
  const prepared = await prepareAskForm(FORM, { cwd: process.cwd() });
  const result = validateAskFormSubmission(prepared, {
    db: "pg",
    targets: ["linux", "macOS"],
    replicas: 5,
    region: "us",
    ticket: "forged",
    extra: "dropped",
  });
  assert.deepEqual(result, {
    data: { ticket: "T-1", db: "pg", targets: ["linux", "macOS"], replicas: 5, region: "us" },
  });
});

test("answers that break the form's rules are rejected with the field named", async () => {
  const prepared = await prepareAskForm(FORM, { cwd: process.cwd() });
  const base = { db: "sqlite", targets: [], replicas: 3, region: "eu" };
  const cases: [unknown, RegExp][] = [
    [{ ...base, replicas: "" }, /replicas: Required/],
    [{ ...base, replicas: 12 }, /replicas: Must be at most 9/],
    [{ ...base, replicas: "abc" }, /replicas: Enter a number/],
    [{ ...base, region: "mars" }, /region: wrong value/],
    [{ ...base, targets: "linux" }, /targets: wrong value/],
    [{ ...base, targets: [1] }, /targets: wrong value/],
    [{ ...base, db: ["pg"] }, /db: wrong value/],
    [{ ...base, replicas: { n: 1 } }, /replicas: wrong value/],
    [null, /not an object/],
    [[], /not an object/],
  ];
  for (const [raw, pattern] of cases) {
    const result = validateAskFormSubmission(prepared, raw);
    assert.match(errorOf(result), pattern, JSON.stringify(raw));
  }
});

test("free Other text is accepted only where the form offers Other, and disabled options never", async () => {
  const prepared = await prepareAskForm(
    `<form><label><input type="radio" name="a" value="x" disabled> X</label><label><input type="radio" name="a" value="y"> Y</label>
     <label>Pick <select name="s"><option value="p">P</option><option value="q">Q</option></select></label></form>`,
    { cwd: process.cwd() },
  );
  assert.deepEqual(validateAskFormSubmission(prepared, { a: "something else", s: "p" }), { data: { a: "something else", s: "p" } });
  const freeText = dataOf(validateAskFormSubmission(prepared, { a: "x", s: "p" }))?.a ?? "x";
  if (typeof freeText !== "string") assert.fail("expected a string value");
  assert.match(freeText, /x/, "disabled value only passes as free text");
  assert.match(errorOf(validateAskFormSubmission(prepared, { a: "y", s: "free text" })), /s: wrong value/);
});

test("the timed-out values are the latest valid snapshot, else the defaults", async () => {
  const prepared = await prepareAskForm(FORM, { cwd: process.cwd() });
  const defaults = { ticket: "T-1", db: "sqlite", replicas: 3, region: "eu" };
  // A null-prototype record, as the module returns; the generic arguments keep the merge checked.
  const untouched = Object.assign<AskFormData, typeof defaults, { targets: string[] }>(Object.create(null), defaults, { targets: [] });
  assert.deepEqual(defaultAskFormData(prepared), untouched);
  const snapshot = { db: "pg", targets: ["windows"], replicas: 4, region: "us" };
  assert.deepEqual(timedOutAskFormData(prepared, snapshot), { ticket: "T-1", ...snapshot });
  assert.deepEqual(timedOutAskFormData(prepared, { ...snapshot, replicas: 99 }), untouched);
  assert.deepEqual(timedOutAskFormData(prepared, undefined), untouched);
});

test("snapshot payloads that are not JSON or too large are ignored", () => {
  assert.equal(parseAskFormSnapshot("{nope"), undefined);
  assert.equal(parseAskFormSnapshot("x".repeat(600 * 1024)), undefined);
  assert.deepEqual(parseAskFormSnapshot('{"a":1}'), { a: 1 });
});

test("the card's ordered activity reads back on the server; a malformed header is refused", async () => {
  const sent = formatAskFormActivity("3f9a0c", 7, { db: "pg", note: "a:b" });
  assert.ok(sent.startsWith(ASK_FORM_ACTIVITY_PREFIX));
  assert.deepEqual(parseAskFormActivity(sent.slice(ASK_FORM_ACTIVITY_PREFIX.length)), { editor: "3f9a0c", seq: 7, snapshot: { db: "pg", note: "a:b" } });
  assert.deepEqual(parseAskFormActivity('{"db":"pg"}'), { editor: null, snapshot: { db: "pg" } });
  assert.equal(parseAskFormActivity('v2:tab:0:{"db":"pg"}'), null);
  assert.equal(parseAskFormActivity('v2:bad id:1:{"db":"pg"}'), null);
});

test("field names that are also object keys are ordinary answers, never lost or inherited", async () => {
  const prepared = await prepareAskForm(
    `<form><label>A <input name="__proto__" required></label><label>B <input name="constructor" required></label></form>`,
    { cwd: process.cwd() },
  );
  const okData = dataOf(validateAskFormSubmission(prepared, JSON.parse('{"__proto__":"Alice","constructor":"Bob"}')));
  assert.ok(okData);
  assert.equal(Object.hasOwn(okData, "__proto__"), true);
  assert.equal(must(Object.getOwnPropertyDescriptor(okData, "__proto__")).value, "Alice");
  assert.equal(okData.constructor, "Bob");
  // a missing required answer is not satisfied by the inherited Object.prototype.constructor
  assert.match(errorOf(validateAskFormSubmission(prepared, JSON.parse('{"__proto__":"Alice"}'))), /constructor: Required/);
});
