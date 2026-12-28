import { parseJsonlLenient } from "@oh-my-pi/pi-utils";
import { expect, spyOn, test } from "bun:test";
import { SearchRecords } from "./index";

/** What the search reads of a file, delivered in chunks of `size` bytes. */
function scan(file: Buffer, size = file.length) {
  const entries: unknown[] = [];
  const malformed: string[] = [];
  const records = new SearchRecords((line) => malformed.push(line));
  for (let at = 0; at < file.length; at += size) records.consume(file.subarray(at, at + size), (entry) => entries.push(entry), () => false);
  const last = records.finish();
  if (last !== null) entries.push(last);
  return { entries, malformed };
}

function original(file: Buffer) {
  const entries: unknown[] = [];
  const malformed: string[] = [];
  const lines = file.toString("utf8").split("\n");
  for (const [at, line] of lines.entries()) {
    try {
      entries.push(JSON.parse(line));
    } catch {
      if (/[^\t\r ]/.test(line)) malformed.push(line);
      // An empty or damaged last line reports no entry.
      if (at < lines.length - 1) entries.push(null);
    }
  }
  return { entries, malformed };
}

const empty = (value: unknown) => typeof value === "string" ? "" : Array.isArray(value) ? [] : value && typeof value === "object" ? {} : value;

/** The values a scan may empty; only their kind counts. */
function reduced({ entries, malformed }: ReturnType<typeof scan>) {
  return {
    malformed,
    entries: entries.map((entry) => {
      const copy = structuredClone(entry) as { type?: unknown; data?: unknown; message?: { role?: unknown; content?: unknown; details?: unknown } } | null;
      if (copy?.type === "custom" && "data" in copy) copy.data = empty(copy.data);
      if (copy?.type === "message" && copy.message?.role === "toolResult") {
        if ("content" in copy.message) copy.message.content = empty(copy.message.content);
        if ("details" in copy.message) copy.message.details = empty(copy.message.details);
      }
      return copy;
    }),
  };
}

const LONG = "출력 \"x\"\\\n\t\u0001😀 ".repeat(900);
const NESTED = { a: [1, -0.5e-7, 1e21, true, false, null, [], {}, [[{ "키\"": LONG }]]], "": { b: LONG } };
const BLOCKS = [{ type: "text", text: LONG }, { type: "image", data: "A".repeat(70_000), mimeType: "image/png" }, { type: "text", text: "끝" }];
const tool = (content: unknown, details?: unknown) => JSON.stringify({
  type: "message", id: "t", parentId: "p", message: { role: "toolResult", toolCallId: "c", toolName: "bash", content, details, isError: false, timestamp: 1 },
});
const custom = (data: unknown) => JSON.stringify({ type: "custom", customType: "k", data, id: "c", parentId: "t" });

test("large content, details and custom data never reach JSON.parse, and every other field does", () => {
  const lines = [tool(BLOCKS, NESTED), tool(LONG, LONG), tool("짧음", [NESTED]), tool([{ type: "text", text: "짧음" }], NESTED), custom(NESTED), custom([LONG]), custom(LONG)];
  const file = Buffer.from(`${lines.join("\n")}\n`);
  const parse = spyOn(JSON, "parse");
  let longest = 0;
  try {
    for (const size of [file.length, 65_536, 30_011]) scan(file, size);
    longest = Math.max(...parse.mock.calls.map(([text]) => String(text).length));
  } finally {
    parse.mockRestore();
  }
  expect(longest).toBeLessThan(400);
  expect(reduced(scan(file))).toEqual(reduced(original(file)));
  expect(scan(Buffer.from(tool({ a: LONG }, NESTED))).entries).toMatchObject([{ message: { content: {}, details: {} } }]);
});

test("damaged, duplicated and unusual records read as the original parser reads them", () => {
  const big = tool(BLOCKS, NESTED);
  const data = custom(NESTED);
  const deep = (levels: number) => `${"[".repeat(levels)}"${"x".repeat(9000)}"${"]".repeat(levels)}`;
  const raw = (details: string) => tool("짧음", 0).replace('"details":0', `"details":${details}`);
  const long = "x".repeat(9000);
  const cases = [
    big.replace('"isError"', '"role":"user","isError"'),
    `${big.slice(0, -1)},"message":{"role":"user","content":"다른 말"}}`,
    `${big.slice(0, -1)},"type":"custom"}`,
    big.replace('"details":', '"details":{"first":1},"details":'),
    big.replace('"content":', '"content":"먼저","content":'),
    // The same names in another object keep their values.
    JSON.stringify({ type: "custom", metadata: { data: "keep" }, data: long }),
    JSON.stringify({ type: "custom", metadata: { data: LONG }, data: "x" }),
    JSON.stringify({ type: "message", meta: { role: "toolResult", content: LONG, details: [1] }, message: { role: "toolResult", content: "x", details: {} } }),
    JSON.stringify({ type: "message", message: { role: "toolResult", meta: { content: ["keep"] }, content: LONG } }),
    `${data.slice(0, -1)},"type":"message","message":{"role":"user","content":"말"}}`,
    `${data.slice(0, -1)},"data":"나중"}`,
    data.replace('"data":', '"data" : '),
    raw(deep(1000)), raw(deep(1500)), raw(`${deep(1000)}]`), raw(deep(1000).slice(0, -1)),
    ...["01", "1.", "-", "+1", ".5", "1e", "1e+", "tru", "nulll", "NaN", "'a'", "a", "1 2", '"\\x"', '"\\u12G4"', '"\\u12"', '"\t"', "[1,]", "[,1]", "{,}", '{"a"}', '{"a":}', '{"a":1,}', "{1:2}", '{"a" 1}', "[1}", "]", ""]
      .flatMap((bad) => [raw(`["${long}",${bad}]`), raw(`{"a":"${long}","b":${bad}}`)]),
    raw(`[ "${long}" ,\r\t{ "a" : -0.0E+1 , "b" : [ ] , "c" : { } } ]`),
    // Numbers, literals and escapes across the scanner's first and later pages.
    ...[4090, 4091, 4092, 4093, 4094, 4095, 69_630, 69_632].flatMap((pad) => ["-12.5e+10", "false", '"\\uD83D\\uDE00\\\\"'].map((value) => raw(`["${"x".repeat(pad)}",${value},"${long}"]`))),
    raw(`[${"1".repeat(70_000)}]`),
    big.slice(0, -3), data.slice(0, 9000),
  ];
  for (const line of cases) {
    const file = Buffer.from(`${line}\n{"type":"label","id":"after"}\n`);
    expect(reduced(scan(file))).toEqual(reduced(original(file)));
  }
  const invalid = Buffer.from(`${big}\n`);
  invalid[invalid.indexOf("출")] = 0xff;
  expect(reduced(scan(invalid))).toEqual(reduced(original(invalid)));
});

test("random damage never changes what is read", () => {
  let seed = 20261228;
  const random = (below: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * below);
  };
  const bytes = Buffer.from('"\\{}[],:0-1.eEtfn \t\r\u0001ux한');
  const value = (depth: number): unknown => {
    const pick = random(depth ? 8 : 5);
    if (pick < 2) return "가\"\\\n x".repeat(random(400));
    if (pick < 5) return [random(1e6) / 7, true, null][pick - 2];
    if (pick < 7) return Object.fromEntries(Array.from({ length: random(5) }, (_, n) => [`k${n}\n`, value(depth - 1)]));
    return Array.from({ length: random(5) }, () => value(depth - 1));
  };
  let damaged = 0;
  for (let run = 0; run < 1500; run++) {
    const pad = "p".repeat(random(9000));
    const line = Buffer.from([tool([{ type: "text", text: pad }], [value(4), pad]), tool(pad, { v: value(4), pad }), custom({ v: value(4), pad })][run % 3]);
    // Damage lands anywhere, but half of the time in or next to the envelope.
    for (let hits = random(3); hits > 0; hits--) line[random(2) ? random(line.length) : random(Math.min(220, line.length))] = bytes[random(bytes.length)];
    const cut = random(8) ? line : line.subarray(0, random(line.length));
    const file = Buffer.concat([cut, Buffer.from('\n{"type":"label","id":"after"}\n')]);
    const expected = original(file);
    const got = scan(file, 1 + random(file.length));
    damaged += expected.malformed.length;
    expect(reduced(got)).toEqual(reduced(expected));
    // session_recall hands each damaged line to the core's lenient parser.
    const lenient = (lines: string[]) => lines.map((text) => {
      let errors = 0;
      return [parseJsonlLenient(`${text}\n`, { onMalformedRecord: () => { errors++; } }), errors];
    });
    expect(lenient(got.malformed)).toEqual(lenient(expected.malformed));
  }
  expect(damaged).toBeGreaterThan(300);
});
