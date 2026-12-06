import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import ts from "typescript";
import { fingerprint, printState, type BumpState, type Next } from "./core-bump-state";

const scope = "@oh-my-pi";
const codingAgent = `${scope}/pi-coding-agent`;
const packages = ["pi-ai", "pi-tui", "pi-utils", "pi-agent-core", "pi-coding-agent", "omptype", "pi-wire", "omp-stats", "pi-catalog", "pi-mnemopi", "pi-natives", "snapcompact"];
const manifestName = ".survey-cache.json";
const repo = resolve(import.meta.dir, "../../..");
const profile = "Tools/OMP_Global_Config/agent";
const locale = "lib/i18n/settings-ko.json";
const usage = `Usage:
  bun core-bump-survey.ts fetch <version>...
  bun core-bump-survey.ts survey --old <version> --new <version> [--patch <trusted patch.mjs>] [--json <report.json>]
  bun core-bump-survey.ts run --old <version> --new <version> [--patch <trusted patch.mjs>] [--json <report.json>]

Survey fetches missing or incomplete versions before running. Run is offline; fetch both versions first. Cache: CUELO_CORE_CACHE (default /tmp/cuelo-core-cache).
Patch blockers are report data, not a CLI failure. Use --json for full evidence.`;

function version(value: string) {
  if (!/^\d+\.\d+\.\d+(?:-[\da-z-]+(?:\.[\da-z-]+)*)?$/i.test(value)) throw new Error(`Expected an exact npm version: ${value}`);
  return value;
}

function json<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function command(args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; ok?: number[]; rejectStderr?: boolean } = {}) {
  const [program, ...argv] = args;
  const { cwd, env, ok = [0], rejectStderr } = options;
  const result = spawnSync(program, argv, { cwd, env, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status === null || !ok.includes(result.status) || rejectStderr && result.stderr.trim()) {
    throw new Error(`${program} ${argv.join(" ")} failed (${result.signal ?? result.status}): ${result.stderr.trim() || result.stdout.trim()}`);
  }
  return result.stdout;
}

async function npm(args: string[], cwd: string) {
  const process = Bun.spawn(["npm", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([process.exited, new Response(process.stdout).text(), new Response(process.stderr).text()]);
  if (code !== 0) throw new Error(`npm ${args.join(" ")} failed (${code}): ${err.trim() || out.trim()}`);
  return out;
}

type Packed = { name: string; version: string; filename: string };
type Cached = { name: string; integrity: string; treeDigest: string };
const scopeDir = (root: string) => join(root, "node_modules", scope);
const codingDir = (root: string) => join(scopeDir(root), "pi-coding-agent");
const pristineDir = (cache: string, v: string) => join(cache, v, "pristine");

function childPath(root: string, path: string) {
  const absolute = resolve(root, path);
  const rel = relative(root, absolute);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error(`Path escapes ${root}: ${path}`);
  return absolute;
}

function packageDigest(root: string) {
  const hash = createHash("sha256");
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const path = join(dir, entry.name);
      const key = prefix + entry.name;
      if (entry.isDirectory()) {
        hash.update(JSON.stringify(["dir", key]));
        walk(path, `${key}/`);
      } else if (entry.isFile()) {
        const bytes = readFileSync(path);
        hash.update(JSON.stringify(["file", key, bytes.length])).update(bytes);
      } else {
        throw new Error(`Unexpected non-regular entry: ${path}`);
      }
    }
  };
  if (!lstatSync(root).isDirectory()) throw new Error(`Not a package directory: ${root}`);
  walk(root, "");
  return hash.digest("hex");
}

function complete(root: string, v: string) {
  try {
    const manifest = json<Cached[]>(join(root, manifestName));
    if (readdirSync(scopeDir(root)).length !== packages.length) return false;
    return manifest.length === packages.length && packages.every(pkg => {
      const dir = join(scopeDir(root), pkg);
      const row = manifest.find(item => item.name === `${scope}/${pkg}`);
      const meta = json<{ name: string; version: string }>(join(dir, "package.json"));
      return !!row && meta.name === row.name && meta.version === v && /^sha512-/.test(row.integrity) &&
        typeof row.treeDigest === "string" && row.treeDigest === packageDigest(dir);
    });
  } catch {
    return false;
  }
}

async function fetchVersion(cache: string, v: string) {
  const root = pristineDir(cache, v);
  if (complete(root, v)) return `${v}: cached (${packages.length} packages)`;
  const parent = dirname(root);
  mkdirSync(parent, { recursive: true });
  // Kernel-held lock: closing our stdin pipe releases it even if Bun is killed.
  const lock = Bun.spawn(["flock", "-x", join(parent, ".survey-fetch.flock"), "sh", "-c", "printf ready; cat >/dev/null"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  let stage: string | undefined;
  try {
    const reader = lock.stdout.getReader();
    const ready = await reader.read();
    reader.releaseLock();
    if (ready.done || new TextDecoder().decode(ready.value) !== "ready") throw new Error(`Could not lock survey cache for ${v}`);
    if (complete(root, v)) return `${v}: cached (${packages.length} packages)`;
    const staging = mkdtempSync(join(parent, ".survey-fetch-"));
    stage = staging;
    const specs = packages.map(pkg => `${scope}/${pkg}@${v}`);
    const packed = JSON.parse(await npm(["pack", "--ignore-scripts", "--json", ...specs], staging)) as Packed[];
    if (packed.length !== packages.length) throw new Error(`npm pack ${v}: expected ${packages.length} packages, got ${packed.length}`);
    const output = join(staging, "pristine");
    const outcomes = await Promise.allSettled(packages.map(async (pkg, index): Promise<Cached> => {
      const expectedName = `${scope}/${pkg}`;
      const item = packed.find(row => row.name === expectedName && row.version === v);
      if (!item) throw new Error(`npm pack did not return ${specs[index]}`);
      const tarball = childPath(staging, item.filename);
      const integrity = JSON.parse(await npm(["view", specs[index], "dist.integrity", "--json"], staging)) as string;
      const hash = createHash("sha512");
      for await (const chunk of createReadStream(tarball)) hash.update(chunk);
      if (integrity !== `sha512-${hash.digest("base64")}`) throw new Error(`npm dist.integrity mismatch for ${specs[index]}`);
      const dir = join(scopeDir(output), pkg);
      mkdirSync(dir, { recursive: true });
      command(["tar", "-xzf", tarball, "--strip-components=1", "-C", dir]);
      return { name: expectedName, integrity, treeDigest: packageDigest(dir) };
    }));
    const manifest = outcomes.map(outcome => {
      if (outcome.status === "rejected") throw outcome.reason;
      return outcome.value;
    });
    writeFileSync(join(output, manifestName), JSON.stringify(manifest));
    if (!complete(output, v)) throw new Error(`Extracted cache is incomplete for ${v}`);
    // Keep an incomplete pre-existing tree rather than deleting someone else's data.
    const displaced = existsSync(root) ? join(mkdtempSync(join(parent, "incomplete-")), "pristine") : undefined;
    if (displaced) renameSync(root, displaced);
    try {
      renameSync(output, root);
    } catch (error) {
      if (displaced && !existsSync(root)) renameSync(displaced, root);
      throw error;
    }
    return `${v}: fetched and verified (${packages.length} packages)`;
  } finally {
    try {
      if (stage) rmSync(stage, { recursive: true, force: true });
    } finally {
      lock.stdin.end();
      await lock.exited;
    }
  }
}

type Hunk = { oldStart: number; oldCount: number; newStart: number; newCount: number; text: string };
type Span = { start: number; end: number };

export function parseHunks(diff: string): Hunk[] {
  const headers = [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@[^\n]*/gm)];
  return headers.map((m, i) => ({ oldStart: Number(m[1]), oldCount: Number(m[2] ?? 1), newStart: Number(m[3]), newCount: Number(m[4] ?? 1), text: diff.slice(m.index, headers[i + 1]?.index).replace(/\n$/, "") }));
}

export function selectHunks(hunks: Hunk[], spans: Span[]) {
  if (!spans.length) return [];
  const distance = (h: Hunk, span: Span) => Math.max(0, span.start - (h.oldStart + Math.max(h.oldCount - 1, 0)), h.oldStart - span.end);
  const nearest = new Set<Hunk>();
  for (const span of spans) {
    const distances = hunks.map(h => distance(h, span));
    const best = Math.min(...distances);
    hunks.forEach((h, i) => { if (distances[i] === best) nearest.add(h); });
  }
  return hunks.filter(h => nearest.has(h));
}

function anchorSpans(source: string, anchor: string): Span[] {
  const needle = anchor.trim();
  if (!needle) return [];
  const exact = source.includes(needle);
  const fragment = exact ? needle : needle.split("\n").map(line => line.trim()).find(line => line.length > 12 && source.includes(line));
  if (!fragment) return [];
  const width = fragment.split("\n").length - 1;
  const spans: Span[] = [];
  let cursor = 0;
  let line = 1;
  for (let hit = source.indexOf(fragment); hit >= 0; hit = source.indexOf(fragment, hit + fragment.length)) {
    while ((cursor = source.indexOf("\n", cursor)) >= 0 && cursor < hit) { line++; cursor++; }
    if (cursor < 0) cursor = source.length;
    spans.push({ start: line, end: line + width });
  }
  return spans;
}

type Candidate = { file: string; marker: string; anchor: string; patched: string };
type PatchState = Candidate & { status: string; engineStatus?: string };
type Shift = { index: number; file: string; from: number; to: number; oldStatus: string; status: string; oldRequires: string | null; requires: string | null; fromAnchorLine: string; toAnchorLine: string };
type Trial = { rows: { index: number; current: PatchState; old: PatchState; original: Candidate }[]; shifts: Shift[]; files: string[] };

function patchTrial(oldRoot: string, newRoot: string, patch: string, work: string) {
  const copied = join(work, "pristine");
  command(["cp", "-a", "--reflink=auto", newRoot, copied]);
  const home = join(work, "home");
  mkdirSync(home);
  const diagnostic = join(work, "patch-state.json");
  const scratchPatch = join(work, "apply-core-patch.mjs");
  const source = readFileSync(patch, "utf8");
  const hook = "const state = EDITS.map(entry => resolveEdit(entry, TARGET, preflightText));";
  if (source.split(hook).length !== 2) throw new Error("Unknown patch preflight layout; cannot identify entries without adapting the survey hook");
  // Preserve main and the upstream-compatible resolver. Only the temporary script emits IDs.
  writeFileSync(scratchPatch, source.replace(hook, () => `${hook}
  const survey = (s) => ({ file: s.file, anchor: s.anchor, marker: s.marker, status: s.status });
  const oldText = new Map();
  const statuses = ["anchor-lost", "ambiguous", "missing-file", "applied", "appliable", "legacy"];
  if (state.some(s => !statuses.includes(s.status))) throw new Error("Unknown patch resolver state");
  const rows = state.flatMap((s, index) => {
    const collision = s.status === "applied" && s.anchor !== s.patched;
    return collision || ["anchor-lost", "ambiguous", "missing-file"].includes(s.status)
      ? [{ index, current: collision ? { ...survey(s), status: "marker-in-pristine", engineStatus: s.status } : survey(s), original: survey(EDITS[index]), old: survey(resolveEdit(EDITS[index], process.env.SURVEY_OLD, oldText)) }]
      : [];
  });
  // An entry live on both trees whose new tree resolves to an EARLIER candidate than the old tree: the discriminator
  // moved and an older candidate is picked silently, which the lost/ambiguous rows above cannot show (19.4.6 #581).
  // Alternates are appended oldest first, so a later candidate on the new tree is a normal port and is not reported.
  const live = ["applied", "appliable", "legacy"];
  const pick = (entry, s) => [entry, ...(entry.alternates ?? [])].findIndex(c => c.file === s.file && c.anchor === s.anchor && c.marker === s.marker && c.patched === s.patched && c.requires === s.requires);
  const firstLine = (text) => text.trim().split("\\n", 1)[0].slice(0, 160);
  const shifts = state.flatMap((s, index) => {
    if (!live.includes(s.status)) return [];
    const before = resolveEdit(EDITS[index], process.env.SURVEY_OLD, oldText);
    if (!live.includes(before.status)) return [];
    const from = pick(EDITS[index], before), to = pick(EDITS[index], s);
    return to < from ? [{ index, file: s.file, from, to, oldStatus: before.status, status: s.status, oldRequires: before.requires ?? null, requires: s.requires ?? null, fromAnchorLine: firstLine(before.anchor), toAnchorLine: firstLine(s.anchor) }] : [];
  });
  const files = [...new Set(EDITS.flatMap(entry => [entry.file, ...(entry.alternates ?? []).map(candidate => candidate.file)]))];
  writeFileSync(process.env.SURVEY_DIAGNOSTIC, JSON.stringify({ rows, shifts, files }));`));
  const output = command(["node", scratchPatch, "--check"], {
    cwd: work, ok: [0, 1], rejectStderr: true, env: { ...process.env, HOME: home, USERPROFILE: home, NODE_OPTIONS: "", OMP_CORE_PATCH_TARGET: codingDir(copied), SURVEY_OLD: codingDir(oldRoot), SURVEY_DIAGNOSTIC: diagnostic },
  });
  if (!existsSync(diagnostic) || !/^(?:APPLIED  전부 적용됨|MISSING  적용 필요)$/.test(output.trimEnd().split("\n").at(-1) ?? "")) {
    throw new Error("Patch check did not complete with recognized preflight diagnostics");
  }
  const { rows, shifts, files } = json<Trial>(diagnostic);
  const location = (root: string, file: string) => childPath(scopeDir(root), resolve(codingDir(root), file));
  const missingFiles = files.filter(file => existsSync(location(oldRoot, file)) && !existsSync(location(newRoot, file)));
  const diffs = new Map<string, { oldText: string; hunks: Hunk[] }>();
  const issues = rows.map(({ index, current, original, old }) => {
    const file = old.file;
    let delta = diffs.get(file);
    if (!delta) {
      const before = location(oldRoot, file);
      const after = location(newRoot, file);
      delta = { oldText: existsSync(before) ? readFileSync(before, "utf8") : "", hunks: parseHunks(command([
        "diff", "-U", "3", "--label", `a/${file}`, "--label", `b/${file}`, "--",
        existsSync(before) ? before : "/dev/null", existsSync(after) ? after : "/dev/null",
      ], { ok: [0, 1] })) };
      diffs.set(file, delta);
    }
    const spans = anchorSpans(delta.oldText, old.anchor);
    const hunks = selectHunks(delta.hunks, spans);
    const knownType = file.endsWith("pi-catalog/src/compat/rules.json") && /anthropic\.kdl:\d+/.test(old.anchor)
      ? "catalog-source-line-move" : file === "dist/cli.js" && old.anchor.includes('.includes(".bak")||') ? "minified-advisor-identifier" : undefined;
    return { index, status: current.status, engineStatus: current.engineStatus, file: current.file, oldFile: file, identity: original.marker, firstAnchorLine: old.anchor.trim().split("\n", 1)[0], oldAnchorExcerpt: old.anchor.slice(0, 1400), oldStatus: old.status, spans, knownType, hunks };
  });
  return { issues, missingFiles, shifts };
}

type Setting = { id: string; symbol?: string; defaultValue?: string; file: string; line: number };
const printer = ts.createPrinter({ removeComments: true });
const sourceFile = (file: string, text: string) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
const lineAt = (file: ts.SourceFile, node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

export function readSettings(file: string, text: string, loadRelative?: (path: string) => string): Setting[] {
  const source = sourceFile(file, text);
  const register = new Set<string>();
  const constants = new Map<string, ts.Expression>();
  const imported = new Map<string, { file: string; name: string }>();
  const collect = (file: ts.SourceFile) => file.statements.flatMap(node => ts.isVariableStatement(node) && (node.declarationList.flags & ts.NodeFlags.Const) ? [...node.declarationList.declarations] : []);
  for (const decl of collect(source)) if (ts.isIdentifier(decl.name) && decl.initializer) constants.set(decl.name.text, decl.initializer);
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || !node.moduleSpecifier.text.startsWith(".")) continue;
    const bindings = node.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) continue;
    const target = join(dirname(file), node.moduleSpecifier.text).replace(/\.ts$/, "") + ".ts";
    for (const spec of bindings.elements) {
      const name = (spec.propertyName ?? spec.name).text;
      if (target === "src/config/registry.ts" && name === "register") register.add(spec.name.text);
      else imported.set(spec.name.text, { file: target, name });
    }
  }
  const field = (obj: ts.ObjectLiteralExpression, name: string) => obj.properties.find((p): p is ts.PropertyAssignment | ts.ShorthandPropertyAssignment => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
    (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name);
  const initializer = (p?: ts.PropertyAssignment | ts.ShorthandPropertyAssignment) => p && (ts.isPropertyAssignment(p) ? p.initializer : p.name);
  const unwrap = (input: ts.Expression | undefined) => {
    let expr = input;
    const seen = new Set<string>();
    while (expr) {
      if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isParenthesizedExpression(expr)) expr = expr.expression;
      else if (ts.isIdentifier(expr) && constants.has(expr.text) && !seen.has(expr.text)) {
        seen.add(expr.text);
        expr = constants.get(expr.text);
      } else break;
    }
    return expr;
  };
  // Expand the literal-array map used for generated settings without loading any upstream modules.
  const expandMapped = (key: ts.TemplateExpression, node: ts.Node) => {
    if (key.templateSpans.length !== 1) return;
    const [span] = key.templateSpans;
    const prop = span.expression;
    if (!ts.isPropertyAccessExpression(prop) || !ts.isIdentifier(prop.expression)) return;
    let owner = node.parent;
    while (owner !== source && !ts.isArrowFunction(owner)) owner = owner.parent;
    if (!ts.isArrowFunction(owner) || !owner.parameters[0] || !ts.isIdentifier(owner.parameters[0].name) || owner.parameters[0].name.text !== prop.expression.text) return;
    const call = owner.parent;
    if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression) || call.expression.name.text !== "map") return;
    const receiver = call.expression.expression;
    let array = unwrap(receiver);
    if (array && ts.isIdentifier(array) && loadRelative) {
      const binding = imported.get(array.text);
      if (!binding) return;
      const module = sourceFile(binding.file, loadRelative(binding.file));
      array = unwrap(collect(module).find(decl => ts.isIdentifier(decl.name) && decl.name.text === binding.name)?.initializer);
    }
    if (!array || !ts.isArrayLiteralExpression(array)) return;
    const result = [];
    for (const row of array.elements) {
      const value = ts.isObjectLiteralExpression(row) && initializer(field(row, prop.name.text));
      if (!value || !ts.isStringLiteralLike(value)) return;
      result.push(key.head.text + value.text + span.literal.text);
    }
    return result;
  };
  // A local registration factory may take the ID as a parameter.
  const factoryCalls = (key: ts.Identifier, node: ts.Node) => {
    let owner = node.parent;
    while (owner !== source && !ts.isFunctionDeclaration(owner)) owner = owner.parent;
    if (!ts.isFunctionDeclaration(owner) || !owner.name || !ts.isReturnStatement(node.parent) || node.parent.parent !== owner.body) return;
    const index = owner.parameters.findIndex(param => ts.isIdentifier(param.name) && param.name.text === key.text);
    if (index < 0) return;
    const name = owner.name.text;
    const ids: { id: string; location: ts.Node }[] = [];
    const collectCalls = (current: ts.Node) => {
      if (ts.isCallExpression(current) && ts.isIdentifier(current.expression) && current.expression.text === name) {
        const value = unwrap(current.arguments[index]);
        if (!value || !ts.isStringLiteralLike(value)) throw new Error(`${file}:${lineAt(source, current)}: unsupported settings factory call`);
        ids.push({ id: value.text, location: current });
      }
      ts.forEachChild(current, collectCalls);
    };
    ts.forEachChild(source, collectCalls);
    return ids.length ? ids : undefined;
  };
  const settings: Setting[] = [];
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && register.has(node.expression.text)) {
      const obj = unwrap(node.arguments[0]);
      const unsupported = () => new Error(`${file}:${lineAt(source, node)}: unsupported settings registration`);
      if (!obj || !ts.isObjectLiteralExpression(obj) || obj.properties.some(ts.isSpreadAssignment)) throw unsupported();
      const id = field(obj, "id");
      const key = unwrap(initializer(id));
      const ids = !id || !key ? undefined
        : ts.isStringLiteralLike(key) ? [{ id: key.text, location: id }]
        : ts.isTemplateExpression(key) ? expandMapped(key, node)?.map(value => ({ id: value, location: id }))
        : ts.isIdentifier(key) ? factoryCalls(key, node) : undefined;
      if (!ids) throw unsupported();
      const value = unwrap(initializer(field(obj, "default")));
      const defaultValue = value && printer.printNode(ts.EmitHint.Expression, value, source);
      for (const { id: key, location } of ids) {
        const parent = (location === id ? node : location).parent;
        const symbol = ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name) ? parent.name.text : undefined;
        settings.push({ id: key, symbol, defaultValue, file, line: lineAt(source, location) });
      }
    }
    ts.forEachChild(node, visit);
  }
  ts.forEachChild(source, visit);
  return settings;
}

function settings(root: string) {
  const rows = [...new Bun.Glob("src/**/*.ts").scanSync({ cwd: root })].sort().flatMap(file => {
    const text = readFileSync(join(root, file), "utf8");
    return text.includes("register") && text.includes("registry") ? readSettings(file, text, path => readFileSync(childPath(root, path), "utf8")) : [];
  });
  if (!rows.length) throw new Error(`No settings registrations found in ${root}`);
  if (new Set(rows.map(row => row.id)).size !== rows.length) throw new Error(`Duplicate settings registration in ${root}`);
  return rows;
}

type Rename = { from: string; to: string; evidence: string };
const idsOn = (line: string) => [...line.matchAll(/`([\w-]+(?:\.[\w-]+)+)`/g)].map(m => m[1]);

export function diffSettings(before: Setting[], after: Setting[], changelog = "") {
  const old = new Map(before.map(row => [row.id, row]));
  const next = new Map(after.map(row => [row.id, row]));
  const added = after.filter(row => !old.has(row.id));
  const removed = before.filter(row => !next.has(row.id));
  const defaults = after.flatMap(row => {
    const prev = old.get(row.id);
    return prev && prev.defaultValue !== row.defaultValue ? [{ before: prev, after: row }] : [];
  });
  const renames = new Map<string, Rename>();
  const addRename = (from: string, to: string, evidence: string) => {
    if (!next.has(from) && next.has(to) && !renames.has(from)) renames.set(from, { from, to, evidence });
  };
  let heading = "";
  for (const line of changelog.split("\n")) {
    if (line.startsWith("## ")) heading = line.slice(3);
    const parts = /\b(?:renamed|replace|replaced)\b(.+?)\b(?:settings? to|with|to)\b(.+)/i.exec(line);
    if (!parts) continue;
    const lhs = idsOn(parts[1]);
    const rhs = idsOn(parts[2]);
    if (lhs.length === rhs.length) lhs.forEach((from, i) => addRename(from, rhs[i], `${heading}: ${line.trim()}`));
  }
  for (const item of removed) {
    if (!item.symbol) continue;
    const matches = added.filter(row => row.symbol === item.symbol);
    if (matches.length === 1) addRename(item.id, matches[0].id, `retained registration binding ${item.symbol}`);
  }
  return { added, removed, defaults, renamed: [...renames.values()].map(row => ({ ...row, historical: !old.has(row.from) })) };
}

type ExportTarget = string | null | ExportTarget[] | { [condition: string]: ExportTarget };
type ExportMap = Record<string, ExportTarget>;
type ImportMode = "import" | "require";
function exportTarget(target: ExportTarget, mode: ImportMode, types: boolean): string | null | undefined {
  if (typeof target === "string" || target === null) return target;
  for (const [key, value] of Object.entries(target)) {
    if (Array.isArray(target) || key === "default" || key === "node" || key === mode || key === "types" && types) {
      const found = exportTarget(value, mode, types);
      if (typeof found === "string" || found === null && !Array.isArray(target)) return found;
    }
  }
  return Array.isArray(target) ? null : undefined;
}

export function resolveExport(map: ExportMap, subpath: string, condition: ImportMode | "types" = "import", mode: ImportMode = condition === "require" ? "require" : "import") {
  const target = (entry: ExportTarget) => exportTarget(entry, mode, condition === "types");
  if (Object.hasOwn(map, subpath)) return target(map[subpath]) ?? null;
  const matches = Object.keys(map).flatMap(key => {
    const star = key.indexOf("*");
    if (star < 0) return [];
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    return subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length > prefix.length + suffix.length
      ? [{ key, prefix, suffix }] : [];
  }).sort((a, b) => b.prefix.length - a.prefix.length || b.key.length - a.key.length);
  const best = matches[0];
  return best ? target(map[best.key])?.replaceAll("*", subpath.slice(best.prefix.length, subpath.length - best.suffix.length)) ?? null : null;
}

type ImportUse = { subpath: string; mode?: ImportMode; file: string; line: number; text: string; names: { name: string; line: number }[] };
const subpathOf = (s: string) => s === codingAgent ? "." : s.startsWith(`${codingAgent}/`) ? `.${s.slice(codingAgent.length)}` : undefined;

function gitGrep(args: string[]) {
  return command(["git", "--no-pager", "grep", "--no-color", ...args], { cwd: repo, ok: [0, 1] });
}

export function readImports(file: string, text: string): ImportUse[] {
  const lines = text.split("\n");
  const src = sourceFile(file, text);
  const uses: ImportUse[] = [];
  const namespaces: { id: ts.Identifier; use: ImportUse }[] = [];
  const add = (specifier: ts.Node, names: ImportUse["names"], mode: ImportMode = "import") => {
    const subpath = ts.isStringLiteralLike(specifier) && subpathOf(specifier.text);
    if (!subpath) return;
    const line = lineAt(src, specifier);
    const use = { subpath, names, mode, file, line, text: lines[line - 1].trim() };
    uses.push(use);
    return use;
  };
  const member = (node?: ts.Node) => node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node))
    ? [{ name: node.text, line: lineAt(src, node) }] : [];
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const named = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
      const names = named && (ts.isNamedImports(named) || ts.isNamedExports(named)) ? named.elements.flatMap(binding => member(binding.propertyName ?? binding.name)) : [];
      if (ts.isImportDeclaration(node) && node.importClause?.name) names.push({ name: "default", line: lineAt(src, node.importClause.name) });
      if (node.moduleSpecifier) {
        const use = add(node.moduleSpecifier, names);
        if (use && named && ts.isNamespaceImport(named)) namespaces.push({ id: named.name, use });
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const use = node.moduleReference.expression && add(node.moduleReference.expression, [], "require");
      if (use) namespaces.push({ id: node.name, use });
    } else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === "require")) {
      if (node.arguments[0]) {
        let carried: ts.Node = node;
        while (ts.isAwaitExpression(carried.parent) || ts.isParenthesizedExpression(carried.parent)) carried = carried.parent;
        const parent = carried.parent;
        const binding = ts.isVariableDeclaration(parent) && parent.initializer === carried ? parent.name : undefined;
        const names = binding && ts.isObjectBindingPattern(binding) ? binding.elements.flatMap(item => item.dotDotDotToken ? [] : member(item.propertyName ?? item.name))
          : ts.isPropertyAccessExpression(parent) ? member(parent.name) : ts.isElementAccessExpression(parent) ? member(ts.isStringLiteralLike(parent.argumentExpression) ? parent.argumentExpression : undefined) : [];
        const use = add(node.arguments[0], names, node.expression.kind === ts.SyntaxKind.ImportKeyword ? "import" : "require");
        if (use && binding && ts.isIdentifier(binding)) namespaces.push({ id: binding, use });
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      let name = node.qualifier;
      while (name && ts.isQualifiedName(name)) name = name.left;
      add(node.argument.literal, member(name));
    }
    ts.forEachChild(node, visit);
  };
  visit(src);
  if (!namespaces.length) return uses;
  const options = { noLib: true, noResolve: true, types: [], allowJs: true };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = name => name === file ? src : undefined;
  const checker = ts.createProgram([file], options, host).getTypeChecker();
  const bindings = new Map(namespaces.map(({ id, use }) => [checker.getSymbolAtLocation(id), use]));
  bindings.delete(undefined);
  const visitMembers = (node: ts.Node) => {
    const base = ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node) ? node.expression : ts.isQualifiedName(node) ? node.left : undefined;
    const use = base && ts.isIdentifier(base) ? bindings.get(checker.getSymbolAtLocation(base)) : undefined;
    if (use) {
      if (ts.isPropertyAccessExpression(node)) use.names.push(...member(node.name));
      else if (ts.isQualifiedName(node)) use.names.push(...member(node.right));
      else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) use.names.push(...member(node.argumentExpression));
    }
    ts.forEachChild(node, visitMembers);
  };
  visitMembers(src);
  return uses;
}

function imports(): ImportUse[] {
  const matchingFiles = gitGrep(["-lzF", codingAgent, "--", "app/", "lib/", `${profile}/`]).split("\0").filter(file => /\.[cm]?[jt]sx?$/.test(file));
  return matchingFiles.flatMap(file => readImports(file, readFileSync(join(repo, file), "utf8")));
}

type Surface = { path: string; symbols: Set<string> };
export function exportSurfaces(root: string, map: ExportMap, subpaths: string[], mode: ImportMode = "import") {
  const files = new Map<string, { path: string; types?: string }>();
  for (const subpath of subpaths) {
    const path = resolveExport(map, subpath, mode);
    if (!path || !existsSync(childPath(root, path))) continue;
    const types = resolveExport(map, subpath, "types", mode);
    files.set(subpath, { path, types: types && existsSync(childPath(root, types)) ? join(root, types) : undefined });
  }
  const options: ts.CompilerOptions = { noLib: true, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true };
  const host = ts.createCompilerHost(options);
  const cache = ts.createModuleResolutionCache(root, s => s, options);
  host.resolveModuleNameLiterals = (literals, from) => literals.map(({ text: name }) => {
    if (!name.startsWith(".")) return { resolvedModule: undefined };
    const { resolvedModule } = ts.resolveModuleName(name, from, options, host, cache);
    return { resolvedModule: resolvedModule?.resolvedFileName.startsWith(root + sep) ? resolvedModule : undefined };
  });
  const roots = [...new Set([...files.values()].map(row => row.types ?? join(root, row.path)))];
  const program = ts.createProgram(roots, options, host);
  const checker = program.getTypeChecker();
  return new Map([...files].map(([subpath, row]): [string, Surface] => {
    const src = program.getSourceFile(row.types ?? join(root, row.path));
    const symbol = src && checker.getSymbolAtLocation(src);
    return [subpath, { path: row.path, symbols: new Set(symbol ? checker.getExportsOfModule(symbol).map(item => item.getName()) : []) }];
  }));
}

export function diffExports(old: Map<string, Surface>, next: Map<string, Surface>, uses: ImportUse[]) {
  const deltas = [...old].flatMap(([subpath, before]) => {
    const after = next.get(subpath);
    const removedSymbols = after ? [...before.symbols].filter(name => !after.symbols.has(name)).sort() : [];
    if (after && !removedSymbols.length) return [];
    const affected = uses.filter(use => use.subpath === subpath).flatMap(use => {
      const symbols = after ? use.names.filter(binding => removedSymbols.includes(binding.name)) : use.names;
      return !after || symbols.length ? [{ ...use, names: symbols }] : [];
    });
    const availableElsewhere = removedSymbols.flatMap(symbol => {
      const subpaths = [...next].filter(([key, row]) => key !== subpath && row.symbols.has(symbol)).map(([key]) => key);
      return subpaths.length ? [{ symbol, subpaths }] : [];
    });
    return [{ subpath, oldPath: before.path, missingSubpath: !after, removedSymbols, availableElsewhere, affected }];
  });
  return deltas;
}

function exportsReport(oldRoot: string, newRoot: string) {
  const old = json<{ exports: ExportMap }>(join(oldRoot, "package.json")).exports;
  const next = json<{ exports: ExportMap }>(join(newRoot, "package.json")).exports;
  const uses = imports();
  const deltas = (["import", "require"] as const).flatMap(mode => {
    const matched = uses.filter(use => use.mode === mode);
    if (!matched.length) return [];
    const subpaths = [...new Set(matched.map(use => use.subpath))].sort();
    return diffExports(exportSurfaces(oldRoot, old, subpaths, mode), exportSurfaces(newRoot, next, subpaths, mode), matched).map(delta => ({ ...delta, mode }));
  });
  return { removedKeys: Object.keys(old).filter(key => !Object.hasOwn(next, key) || next[key] === null).sort(),
    changedKeys: Object.keys(old).filter(key => Object.hasOwn(next, key) && next[key] !== null && JSON.stringify(old[key]) !== JSON.stringify(next[key])).sort(), deltas };
}

function changelogSlice(text: string, old: string, next: string) {
  const lines = text.trimEnd().split(/\r?\n/);
  const index = (v: string) => lines.findIndex(line => /^## \[?([^\s\]]+)\]?/.exec(line)?.[1] === v);
  const first = index(next);
  const last = index(old);
  if (first < 0 || last <= first) throw new Error(`CHANGELOG.md has no ordered ${next}…${old} release bounds`);
  const slice = lines.slice(first, last);
  return { path: "pi-coding-agent/CHANGELOG.md", lineCount: slice.length, headings: slice.filter(line => /^#{2,6} /.test(line)), text: slice.join("\n") };
}

export function staleSettingReferences(lines: string[], ids: Iterable<string>, live: ReadonlySet<string>) {
  const staleIds = [...ids].filter(id => !live.has(id));
  if (!staleIds.length) return [];
  const pattern = new RegExp(`(?:^|[^\\w.-])(?:${staleIds.map(id => id.replaceAll(".", "\\.")).join("|")})(?![\\w.-])`);
  return lines.filter(line => pattern.test(line));
}

function settingImpacts(delta: ReturnType<typeof diffSettings>, after: Setting[], behaviorNotes: string[]) {
  const live = new Set(after.map(row => row.id));
  const changed = [...delta.added, ...delta.removed, ...delta.defaults.flatMap(row => [row.before, row.after])];
  const ids = new Set([...changed.map(row => row.id), ...delta.renamed.flatMap(row => [row.from, row.to]), ...behaviorNotes.flatMap(idsOn).filter(id => live.has(id))]);
  const grep = (patterns: string[], paths: string[]) => patterns.length ? gitGrep(["-nIF", ...patterns.flatMap(pattern => ["-e", pattern]), "--", ...paths]).trimEnd().split("\n").filter(Boolean) : [];
  const patterns = [...new Set([...ids, ...changed.flatMap(row => row.symbol ?? [])])];
  const refs = grep(patterns, ["lib/", "app/", `${profile}/config.yml`]);
  const configPath = `${profile}/config.yml`;
  const nesting: { indent: number; key: string }[] = [];
  readFileSync(join(repo, configPath), "utf8").split("\n").forEach((line, index) => {
    const match = /^( *)(?:["']([\w.-]+)["']|([\w.-]+))\s*:/.exec(line);
    if (!match) return;
    const indent = match[1].length;
    while (nesting.length && nesting[nesting.length - 1].indent >= indent) nesting.pop();
    nesting.push({ indent, key: match[2] ?? match[3] });
    const id = nesting.map(row => row.key).join(".");
    if (ids.has(id)) refs.push(`${configPath}:${index + 1}:${line} [${id}]`);
  });
  const lines = [...new Set(refs)].sort();
  return { lines, stale: staleSettingReferences(lines, ids, live) };
}

function run(cache: string, old: string, next: string, patch: string) {
  const oldRoot = pristineDir(cache, old);
  const newRoot = pristineDir(cache, next);
  const work = mkdtempSync(join(tmpdir(), "core-bump-survey-"));
  try {
    const anchors = patchTrial(oldRoot, newRoot, patch, work);
    const oldAgent = codingDir(oldRoot);
    const newAgent = codingDir(newRoot);
    const history = readFileSync(join(newAgent, "CHANGELOG.md"), "utf8");
    const changelog = changelogSlice(history, old, next);
    const after = settings(newAgent);
    const delta = diffSettings(settings(oldAgent), after, history);
    const behaviorNotes = changelog.text.split("\n").filter(line => /\bdefault\b/i.test(line) && idsOn(line).some(id => id.startsWith("compaction.")));
    return { old, new: next, patch, anchors, settings: { ...delta, behaviorNotes, impact: settingImpacts(delta, after, behaviorNotes) }, exports: exportsReport(oldAgent, newAgent), changelog };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function summary(report: ReturnType<typeof run>, output?: string) {
  const { anchors, settings, exports, changelog } = report;
  const count = (status: string) => anchors.issues.filter(row => row.status === status).length;
  const lines = [`OMP core ${report.old} → ${report.new}: ${count("anchor-lost")} lost / ${count("ambiguous")} ambiguous / ${count("missing-file")} missing-file entries / ${count("marker-in-pristine")} pristine marker collisions`,
    `Settings: ${settings.added.length} added, ${settings.removed.length} removed, ${settings.defaults.length} defaults changed, ${settings.impact.lines.length} reference lines (${settings.impact.stale.length} stale)`];
  for (const row of settings.renamed.slice(0, 6)) lines.push(`  ${row.from} → ${row.to}${row.historical ? " (before old version)" : ""}`);
  if (settings.removed.length) lines.push(`  Removed: ${settings.removed.slice(0, 8).map(row => row.id).join(", ")}${settings.removed.length > 8 ? ", …" : ""}`);
  if (settings.added.length) {
    const added = settings.added.toSorted((a, b) => Number(b.id.startsWith("compaction.")) - Number(a.id.startsWith("compaction.")));
    lines.push(`  Added: ${added.slice(0, 8).map(row => row.id).join(", ")}${added.length > 8 ? ", …" : ""}`);
  }
  const defaults = settings.defaults.toSorted((a, b) => Number(b.after.id.startsWith("tools.") || b.after.id.startsWith("compaction.")) - Number(a.after.id.startsWith("tools.") || a.after.id.startsWith("compaction.")));
  if (defaults.length) lines.push(`  Defaults: ${defaults.slice(0, 5).map(row => {
    const before = row.before.defaultValue ?? "(unset)";
    const after = row.after.defaultValue ?? "(unset)";
    return `${row.after.id}: ${before.length + after.length > 60 ? "changed (see JSON)" : `${before} → ${after}`}`;
  }).join("; ").replace(/\s+/g, " ")}${defaults.length > 5 ? "; …" : ""}`);
  if (settings.behaviorNotes.length) lines.push(`  Compaction behavior: ${settings.behaviorNotes[0].replace(/^- /, "").split(". ")[0]}.`);
  const impactExamples = settings.impact.stale.length ? settings.impact.stale : settings.impact.lines.filter(line => line.startsWith(`${locale}:`) || line.startsWith(`${profile}/config.yml:`));
  for (const line of impactExamples.slice(0, 2)) lines.push(`  ${settings.impact.stale.length ? "Stale" : "Impact"}: ${line.replace(/\s+/g, " ").slice(0, 170)}`);
  const broken = exports.deltas.reduce((count, row) => count + row.affected.length, 0);
  lines.push(`Exports: ${exports.removedKeys.length} removed map keys${exports.removedKeys.length ? ` (${exports.removedKeys.slice(0, 6).join(", ")})` : ""}; ${exports.deltas.length} imported subpaths with removals; ${broken} broken import sites`);
  for (const row of exports.deltas.flatMap(row => row.affected).slice(0, 3)) lines.push(`  ${row.file}:${row.line} ${row.subpath}${row.names.length ? ` (${row.names.map(binding => binding.name).join(", ")})` : ""}`);
  lines.push(`${changelog.path}: ${changelog.lineCount} lines; ${changelog.headings.slice(0, 8).join(" / ")}`);
  if (anchors.missingFiles.length) lines.push(`Missing upstream patch files: ${anchors.missingFiles.slice(0, 4).join(", ")}${anchors.missingFiles.length > 4 ? ", …" : ""}`);
  if (anchors.shifts.length) lines.push(`Older candidate selected on the new tree (discriminator moved): ${anchors.shifts.length}`);
  for (const shift of anchors.shifts.slice(0, 8)) lines.push(`  #${shift.index} ${shift.file}: candidate ${shift.from} → ${shift.to} (${shift.oldStatus} → ${shift.status}); new picks: ${shift.toAnchorLine.slice(0, 80)}`);
  if (anchors.shifts.length > 8) lines.push(`  … ${anchors.shifts.length - 8} more older-candidate entries`);
  const available = 58 - lines.length;
  for (const issue of anchors.issues.slice(0, available)) {
    const hunks = issue.hunks.map(h => h.text.split("\n", 1)[0]).slice(0, 2).join(" ");
    const file = issue.file === issue.oldFile ? issue.file : `${issue.oldFile} (old candidate; primary ${issue.file})`;
    lines.push(`  #${issue.index} ${issue.status} ${file}: ${issue.firstAnchorLine.trim().slice(0, 85)}${issue.knownType ? ` [${issue.knownType}]` : ""} ${hunks || "(no located hunk)"}`);
  }
  if (anchors.issues.length > available) lines.push(`  … ${anchors.issues.length - available} more patch entries`);
  lines.push(output ? `Full report: ${output}` : "Use --json for full evidence.");
  console.log(lines.join("\n"));
}

async function fetchVersions(cache: string, versions: string[]) {
  const results = await Promise.allSettled([...new Set(versions)].map(v => fetchVersion(cache, v)));
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
    console.log(result.value);
  }
}

function blocked(error: unknown, report?: { old: string; new: string; patch: string; inputs: { patch: string; versions: string[] } }, output?: string) {
  const reason = error instanceof Error ? error.message : String(error);
  const next: Next = { reason, command: null };
  if (output && report) writeFileSync(output, JSON.stringify({ ...report, state: "BLOCKED", next }, null, 2) + "\n");
  console.error(`core-bump-survey: ${reason}`);
  printState("BLOCKED", next);
  process.exitCode = 1;
}

async function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (!mode || mode === "--help" || mode === "-h") { console.log(usage); return; }
  const cache = resolve(process.env.CUELO_CORE_CACHE || "/tmp/cuelo-core-cache");
  if (mode === "fetch" && args.length) {
    try { await fetchVersions(cache, args.map(version)); } catch (error) { blocked(error); }
    return;
  }
  if (mode !== "run" && mode !== "survey") throw new Error(usage);
  const { values } = parseArgs({ args, options: { old: { type: "string" }, new: { type: "string" }, patch: { type: "string" }, json: { type: "string" } } });
  if (!values.old || !values.new) throw new Error(usage);
  const old = version(values.old), next = version(values.new);
  const patch = resolve(values.patch ?? join(import.meta.dir, "apply-core-patch.mjs"));
  if (values.json && existsSync(values.json)) {
    const output = statSync(values.json);
    for (const path of [patch, join(import.meta.dir, "apply-core-patch.mjs")]) {
      if (!existsSync(path)) continue;
      const input = statSync(path);
      if (input.dev === output.dev && input.ino === output.ino) throw new Error(`Survey --json aliases a patch file: ${values.json}`);
    }
  }
  // A missing patch is reported by the run below; a fetch failure must still surface as BLOCKED first.
  const inputs = { patch: existsSync(patch) ? fingerprint(patch) : null, versions: [old, next] };
  try {
    if (mode === "survey") await fetchVersions(cache, [old, next]);
    else for (const v of new Set([old, next])) {
      const root = pristineDir(cache, v);
      if (!complete(root, v)) throw new Error(`Pristine cache missing or incomplete: ${root}; offline run does not fetch packages. Use survey with the same options to fetch and continue.`);
    }
  } catch (error) {
    blocked(error, { old, new: next, patch, inputs }, values.json);
    return;
  }
  const report = run(cache, old, next, patch);
  const collisions = report.anchors.issues.filter(row => row.status === "marker-in-pristine");
  const shifts = report.anchors.shifts.map(({ index, file }) => ({ index, file, reason: "older-candidate" }));
  const shiftNote = shifts.length ? `; ${shifts.length} entr${shifts.length > 1 ? "ies" : "y"} fell back to an older candidate (#${shifts.map(row => row.index).join(", #")})` : "";
  let state: BumpState;
  let action: Next;
  let output = values.json;
  if (report.anchors.issues.length > collisions.length) {
    const scratch = mkdtempSync(join(tmpdir(), "core-bump-next-"));
    output ??= join(scratch, "survey.json");
    state = "READY";
    action = { reason: `Unresolved anchors need autoport${shiftNote}`, command: [
      "env", `CUELO_CORE_CACHE=${cache}`, "bun", join(import.meta.dir, "core-bump-autoport.ts"), "--old", old, "--new", next,
      "--patch", patch, "--survey", resolve(output), "--out", join(scratch, "ported.mjs"), "--json", join(scratch, "autoport.json"),
    ], ...(shifts.length ? { manual: shifts } : {}) };
  } else if (collisions.length || shifts.length) {
    state = "MANUAL";
    const manual = [...collisions.map(({ index, file, status }) => ({ index, file, reason: status })), ...shifts];
    action = { reason: collisions.length ? `Review marker collisions in pristine source before changing pins${shiftNote}` : `Review older-candidate selections before changing pins${shiftNote}`, command: null, manual };
  } else {
    state = "PASS";
    action = { reason: "No unresolved patch entries; update pins after review", command: ["node", join(repo, "Tools/CUELO_Setup/files/core-bump-pins.mjs"), old, next] };
  }
  if (output) writeFileSync(output, JSON.stringify({ ...report, state, next: action, inputs }, null, 2) + "\n");
  summary(report, output);
  printState(state, action);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`core-bump-survey: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
