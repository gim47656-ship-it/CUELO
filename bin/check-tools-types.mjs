// `bun run typecheck:tools`: type-checks Tools/ apart from the app (tsconfig.tools.json). Tools carried type errors before
// this check existed, so it is a ratchet like eslint-suppressions.json: tools-typecheck-baseline.json records the error
// count per file and TS code, and a count above it fails. tsc also reports errors inside the SDK sources under
// node_modules that Tools imports; those are counted but not judged. An error anywhere else (tsconfig.tools.json, app
// code) fails. `--update` rewrites the baseline from the current result.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const baselineFile = join(root, "tools-typecheck-baseline.json");
const tsc = spawnSync(join(root, "node_modules/.bin/tsc"), ["--noEmit", "--pretty", "false", "-p", "tsconfig.tools.json"], {
  cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024,
  // This program needs about 2 GB of heap, which is also Node's default limit on an 8 GB CI runner, so tsc ran out of
  // memory there by chance. A limit already in NODE_OPTIONS comes later and wins.
  env: { ...process.env, NODE_OPTIONS: `--max-old-space-size=4096 ${process.env.NODE_OPTIONS ?? ""}`.trim() },
});
if (tsc.error) throw tsc.error;

const tools = [];
const unjudged = [];
const broken = [];
for (const line of tsc.stdout.split("\n")) {
  const match = /^(.+?)\(\d+,\d+\): error (TS\d+): /.exec(line);
  if (match?.[1].startsWith("Tools/")) tools.push({ file: match[1], code: match[2], line });
  else if (match?.[1].startsWith("node_modules/")) unjudged.push(line);
  else if (match || /^error TS\d+:/.test(line)) broken.push(line);
}
// A configuration error, an error outside Tools and the SDK, a crash (tsc writes diagnostics to stdout, so anything on
// stderr) or a signal is not a type result.
if (broken.length || tsc.stderr.trim() || ![0, 1, 2].includes(tsc.status) || (tsc.status !== 0 && tools.length + unjudged.length === 0)) {
  console.error([...broken, tsc.stderr.trim(), `tsc exited with ${tsc.status ?? tsc.signal}`].filter(Boolean).join("\n"));
  process.exit(1);
}

const counts = {};
for (const { file, code } of tools) {
  counts[file] ??= {};
  counts[file][code] = { count: (counts[file][code]?.count ?? 0) + 1 };
}
const summary = `Tools type errors: ${tools.length} in ${Object.keys(counts).length} files; SDK sources: ${unjudged.length} (not judged)`;

if (process.argv.includes("--update")) {
  const sorted = Object.fromEntries(Object.keys(counts).sort().map((file) =>
    [file, Object.fromEntries(Object.keys(counts[file]).sort().map((code) => [code, counts[file][code]]))]));
  writeFileSync(baselineFile, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(`${summary}\nWrote ${baselineFile}`);
  process.exit(0);
}

const baseline = existsSync(baselineFile) ? JSON.parse(readFileSync(baselineFile, "utf8")) : {};
// Files absent from this checkout (the public mirror omits private Tools) only leave unused baseline entries.
const over = new Set();
let below = 0;
let baselineTotal = 0;
for (const [file, codes] of Object.entries(baseline)) {
  for (const [code, { count }] of Object.entries(codes)) {
    baselineTotal += count;
    if ((counts[file]?.[code]?.count ?? 0) < count) below++;
  }
}
for (const [file, codes] of Object.entries(counts)) {
  for (const [code, { count }] of Object.entries(codes)) {
    if (count > (baseline[file]?.[code]?.count ?? 0)) over.add(`${file}\0${code}`);
  }
}
console.log(`${summary}; baseline ${baselineTotal}`);
if (below) console.log(`${below} baseline entries are above the current count; \`bun bin/check-tools-types.mjs --update\` lowers them.`);
if (over.size) {
  console.error(`New Tools type errors (file and code above ${baselineFile.slice(root.length)}):`);
  for (const error of tools) if (over.has(`${error.file}\0${error.code}`)) console.error(error.line);
  process.exit(1);
}
