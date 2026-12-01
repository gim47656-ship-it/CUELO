// Static pre-push checks for two CI failures that only showed after a push (2026-12-01).
// - evals/*.test.mjs run under `node --test` in the private CI job; a bun:test import fails there.
// - Public CI runs on a one-commit mirror: a core test that reads a git revision from history
//   (git show|archive|cat-file|log <sha>) must skip when absent and say so with `// mirror-safe: <reason>`.
// CLI: node .github/scripts/pre-push-scan.mjs [harnessDir]   (default Tools/OMP_Global_Config)
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Heuristic, deliberately narrow. Rule: the arguments of an executed git command (argv `"git", [...]` / `["git", ...]`, a
// `git(...)` helper call, or a string passed straight to exec/execSync/spawn/run/sh/$) whose subcommand is
// show|archive|cat-file|log and which contain, option values skipped, a 4-40 digit hex revision (also before `:path`, `^`, `~`,
// `..`), or a `${...}` argument in a file that pins a 7-40 digit hex literal, need `// mirror-safe: <reason>` on the line
// where the git call starts or the line directly above. Accepted false negatives: a revision quoted inside a larger shell
// string, a revision held in a variable or property (`["show", rev]`) in a file with no pinned literal, 1-3 digit
// abbreviations, a differently named wrapper, `sh -c "git ..."`, and comment text.
const SUBCOMMANDS = new Set(["show", "archive", "cat-file", "log"]);
const VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "-n", "--max-count", "--format", "--pretty", "--grep", "--since", "--until", "--author", "--committer", "-S", "-G"]);
const REVISION = /^[0-9a-f]{4,40}(?:$|[:^~]|\.\.)/i;
const HEX_LITERAL = /["'`][0-9a-f]{7,40}["'`]/i;
// The only exemption: a reviewed reason.
const MARKER = /\/\/\s*mirror-safe:\s*\S/;
const CALLS = [
  /(?:["'`]git["'`]\s*,\s*\[|\[\s*["'`]git["'`]\s*,)([\s\S]*?)\]/g, // argv forms
  /\bgit\s*\(([^)]*)\)/g, // helper: git("show", rev)
  /(?:\b(?:exec|execSync|execa|spawn|spawnSync|run|sh|shell|bash)\s*\(\s*|\$)["'`]git[ \t]+([^\n"'`;|&)]*)/g, // string handed to an exec-like call
];

function tokens(argumentList, shell) {
  // Shell text: every blank-separated word is a literal argument.
  if (shell) return argumentList.split(/\s+/).filter(Boolean);
  const out = [];
  for (const match of argumentList.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`|([^\s,"'`]+)/g)) {
    out.push(match[4] === undefined ? (match[1] ?? match[2] ?? match[3]) : null);
  }
  return out;
}

function readsRevision(argumentList, pinned, shell) {
  const list = tokens(argumentList, shell);
  let i = 0;
  while (i < list.length && typeof list[i] === "string" && list[i].startsWith("-")) i += VALUE_OPTIONS.has(list[i]) ? 2 : 1;
  if (!SUBCOMMANDS.has(list[i])) return false;
  for (i += 1; i < list.length; i += 1) {
    const token = list[i];
    if (token === "--") return false;
    if (token === null || token.startsWith("-")) { if (VALUE_OPTIONS.has(token)) i += 1; continue; }
    if (REVISION.test(token) || (pinned && token.includes("${") && !/\bHEAD\b/.test(token))) return true;
  }
  return false;
}

/** Code without comments (line and block); newlines are kept so line numbers stay valid. */
export function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, "")).split("\n")
    .map((line) => (/^\s*(?:\/\/|#)/.test(line) ? "" : line.replace(/(^|\s)\/\/.*$/, "$1"))).join("\n");
}

export function scanHistoryReads(file, text) {
  const code = stripComments(text);
  const lines = text.split("\n");
  const pinned = HEX_LITERAL.test(code);
  const lineOf = (offset) => code.slice(0, offset).split("\n").length;
  const seen = new Set();
  const hits = [];
  for (const [index, pattern] of CALLS.entries()) {
    for (const match of code.matchAll(pattern)) {
      if (!readsRevision(match[1], pinned, index === 2)) continue;
      const first = lineOf(match.index + match[0].indexOf("git"));
      if (seen.has(first)) continue;
      seen.add(first);
      // The marker counts only on the line where the git call starts or the line directly above.
      if (MARKER.test(lines[first - 1] ?? "") || MARKER.test(lines[first - 2] ?? "")) continue;
      hits.push(`${file}:${first}: reads a git revision from history, which the public mirror (one commit) does not have. If the test skips or falls back when the revision is absent, add \`// mirror-safe: <reason>\` above the call; otherwise guard the test so it does not need that revision`);
    }
  }
  return hits.sort();
}

export function scanEvalImports(file, text) {
  // Comments are removed first, so prose quoting an import does not count; `from` may follow a line break.
  const code = stripComments(text);
  const pattern = /(?:^[ \t]*(?:import\b[^;'"]*?\bfrom\s*|import\s*)|\brequire\(\s*|\bimport\(\s*)["']bun:test["']/gm;
  return [...code.matchAll(pattern)].map((match) => `${file}:${code.slice(0, match.index).split("\n").length}: bun:test import in a test CI runs with \`node --test evals/*.test.mjs\``);
}

export function scanHarness(harness) {
  const hits = [];
  const read = (rel) => [rel, readFileSync(join(harness, rel), "utf8")];
  for (const rel of globSync("evals/*.test.mjs", { cwd: harness })) hits.push(...scanEvalImports(...read(rel)));
  const tests = ["patches/**/*test*.{ts,mjs,js,cjs}", "agent/**/tests/**/*.{ts,mjs,js,cjs}"].flatMap((pattern) => globSync(pattern, { cwd: harness }));
  for (const rel of tests.filter((rel) => !rel.includes("node_modules/"))) {
    hits.push(...scanHistoryReads(...read(rel)));
  }
  return hits;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const harness = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), "../../Tools/OMP_Global_Config"));
  if (!existsSync(harness)) { console.error(`No harness directory: ${harness}`); process.exit(2); }
  const hits = scanHarness(harness);
  if (hits.length) { console.error(`Refusing to push:\n${hits.join("\n")}`); process.exit(1); }
  console.log("PRE-PUSH SCAN OK");
}
