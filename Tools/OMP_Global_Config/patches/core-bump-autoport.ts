import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import ts from "typescript";
import { fingerprint, printState, type BumpState, type Next } from "./core-bump-state";

const usage = "Usage: bun core-bump-autoport.ts --old <v> --new <v> --survey <survey.json> [--patch <input.mjs>] --out <output.mjs> [--json <report.json>]";
const defaultPatch = join(import.meta.dir, "apply-core-patch.mjs");
const directRun = "if (isDirectRun()) main();";
const versionBlockEnd = "/** All possible targets, including files reached only by a version alternate. */";
const scopeDir = (root: string) => join(root, "node_modules", "@oh-my-pi");
const targetDir = (root: string) => join(scopeDir(root), "pi-coding-agent");
const unresolved = new Set(["anchor-lost", "ambiguous", "missing-file"]);
const issueStatus = (state: State) => state.status === "applied" && state.anchor !== state.patched ? "marker-in-pristine" : unresolved.has(state.status) ? state.status : undefined;

type Candidate = { file: string; marker: string; anchor: string; patched: string; requires?: string };
type State = Candidate & { status: string; selection: number };
type Issue = { index: number; file: string; oldFile: string; status: string; identity: string; hunks: { text: string }[] };
type Survey = { old: string; new: string; state?: BumpState; inputs?: { patch: string; versions: string[] }; anchors: { issues: Issue[] } };
type Snapshot = { entries: Candidate[]; files: string[]; state: State[] };
type Proposal = { candidate: Candidate; discriminator: string; method: "merge" | "catalog-source-line-move" | "minified-advisor-identifier" | "template-syntax" };
type Result = Issue & ({ status: "manual"; reason: string; detail: string } | { status: "auto" } & Proposal);

function command(args: string[], env?: NodeJS.ProcessEnv, ok = [0]) {
  const p = spawnSync(args[0], args.slice(1), { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (p.error) throw p.error;
  if (p.status === null || !ok.includes(p.status) || p.stderr) throw new Error(`${args[0]} ${args.slice(1).join(" ")}: ${p.stderr || p.stdout || p.signal || p.status}`);
  return { output: p.stdout, status: p.status };
}

function pathIn(root: string, file: string) {
  const path = resolve(targetDir(root), file);
  const rel = relative(scopeDir(root), path);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || isAbsolute(file) || /[\\\0]/.test(file)) throw new Error(`Patch file outside the cached packages: ${file}`);
  if (existsSync(path) && realpathSync(path) !== path) throw new Error(`Unexpected symlink in cached target: ${path}`);
  return path;
}

function instrument(source: string, code: string) {
  const at = source.lastIndexOf(directRun);
  if (at < 0 || source.slice(at + directRun.length).trim() || source.indexOf(directRun) !== at) throw new Error("Unknown patch engine entry point; cannot instrument a temporary copy");
  return source.slice(0, at) + code + "\n";
}

function snapshot(source: string, root: string, work: string): Snapshot {
  const probe = join(work, "inspect.mjs");
  writeFileSync(probe, instrument(source, `
const target = process.env.OMP_CORE_PATCH_TARGET;
const text = new Map();
const state = EDITS.map(entry => {
  const s = resolveEdit(entry, target, text);
  const candidates = [entry, ...(entry.alternates ?? [])];
  const selection = candidates.findIndex(c => c.file === s.file && c.anchor === s.anchor && c.marker === s.marker && c.patched === s.patched && c.requires === s.requires);
  return { file: s.file, anchor: s.anchor, marker: s.marker, patched: s.patched, requires: s.requires, status: s.status, selection };
});
console.log(JSON.stringify({ entries: EDITS.map(({file,marker,anchor,patched}) => ({file,marker,anchor,patched})), files: corePatchTargetFiles(), state }));`));
  return JSON.parse(command(["node", probe], engineEnv(root, work)).output) as Snapshot;
}

function engineEnv(root: string, home: string) {
  return { ...process.env, HOME: home, USERPROFILE: home, NODE_OPTIONS: "", OMP_CORE_PATCH_TARGET: targetDir(root) };
}

function runEngine(script: string, root: string, home: string, ...args: string[]) {
  mkdirSync(home, { recursive: true });
  command(["node", script, ...args], engineEnv(root, home));
}

function copyTargets(source: string, dest: string, files: string[]) {
  for (const file of files) {
    const from = pathIn(source, file);
    if (!existsSync(from)) continue;
    const to = pathIn(dest, file);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
  }
}

function sameTargets(left: string, right: string, files: string[]) {
  return files.every(file => {
    const a = pathIn(left, file), b = pathIn(right, file);
    return existsSync(a) === existsSync(b) && (!existsSync(a) || readFileSync(a).equals(readFileSync(b)));
  });
}

function once(text: string, needle: string) {
  const at = needle ? text.indexOf(needle) : -1;
  return at >= 0 && text.indexOf(needle, at + 1) < 0;
}

function delta(before: string, after: string) {
  let start = 0, end = before.length, nextEnd = after.length;
  while (start < end && start < nextEnd && before[start] === after[start]) start++;
  while (end > start && nextEnd > start && before[end - 1] === after[nextEnd - 1]) { end--; nextEnd--; }
  return { start, end, added: after.slice(start, nextEnd) };
}

function escapeRegex(s: string) { return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

function bindsAdvisor(text: string, gate: string, callee: string) {
  const body = 'e){return e==="__advisor.jsonl"||e.startsWith("__advisor.")&&e.endsWith(".jsonl")}';
  const declaration = `function ${callee}(${body}`;
  if (!once(text, declaration)) return false;
  const name = "bundle.js";
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const options = { noLib: true, noResolve: true, allowJs: true };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = path => path === name ? file : undefined;
  const typeChecker = ts.createProgram([name], options, host).getTypeChecker();
  const offset = text.indexOf(gate) + gate.indexOf(`&&${callee}(`) + 2;
  const at = (node: ts.Node): ts.Identifier | undefined => {
    if (offset < node.pos || offset >= node.end) return;
    if (ts.isIdentifier(node) && node.getStart(file) === offset) return node;
    return ts.forEachChild(node, at);
  };
  const use = at(file);
  if (!use || !ts.isCallExpression(use.parent) || use.parent.expression !== use) return false;
  const symbol = typeChecker.getSymbolAtLocation(use);
  const declarations = symbol?.declarations;
  if (declarations?.length !== 1) return false;
  const declared = declarations[0];
  if (!ts.isFunctionDeclaration(declared) || declared.getText(file) !== declaration) return false;
  // Other direct calls are fine; assignments or uses as a value are not
  // sufficient evidence that this binding keeps calling the same function.
  const unsafe = (node: ts.Node): true | undefined => {
    if (ts.isIdentifier(node) && node.escapedText === use.escapedText && node !== declared.name &&
        !(ts.isCallExpression(node.parent) && node.parent.expression === node)) {
      const binding = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? typeChecker.getShorthandAssignmentValueSymbol(node.parent)
        : typeChecker.getSymbolAtLocation(node);
      if (binding === symbol) return true;
    }
    return ts.forEachChild(node, unsafe);
  };
  return !unsafe(file);
}

function recurringNoop(entry: State, oldText: string, next: string): { text: string; method: Proposal["method"] } | undefined {
  if (entry.anchor !== entry.patched || !once(oldText, entry.anchor)) return;
  const match = (pattern: RegExp) => {
    const first = pattern.exec(next);
    return first && !pattern.exec(next) ? first : undefined;
  };
  if (entry.file === "../pi-catalog/src/compat/rules.json") {
    const token = entry.anchor.match(/classes\/anthropic\.kdl:\d+/)?.[0];
    if (!token || !once(entry.anchor, token)) return;
    const found = match(new RegExp(escapeRegex(entry.anchor).replace(escapeRegex(token), "classes/anthropic\\.kdl:\\d+"), "g"));
    if (found) return { text: found[0], method: "catalog-source-line-move" };
  }
  if (entry.file === "dist/cli.js") {
    const callee = entry.anchor.match(/\.includes\("\.bak"\)\|\|!\w+\.includeAdvisors&&([\w$]+)\(/)?.[1];
    if (!callee) return;
    const found = match(new RegExp(escapeRegex(entry.anchor).replace(`&&${escapeRegex(callee)}\\(`, "&&([\\w$]+)\\("), "g"));
    if (found && once(next, found[0]) && bindsAdvisor(oldText, entry.anchor, callee) && bindsAdvisor(next, found[0], found[1])) {
      return { text: found[0], method: "minified-advisor-identifier" };
    }
  }
}

function translateTemplate(text: string, acceptHelper: (expression: string) => boolean) {
  let unsupported = false;
  const path = /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/;
  const translated = text.replace(/\{\{\{[\s\S]*?\}\}\}|\{\{([\s\S]*?)\}\}|\{\{/g, (tag: string, body: string | undefined, offset: number) => {
    const expression = body?.trim();
    if (expression && text[offset - 1] !== "\\" && text[offset - 1] !== "{") {
      if (["/if", "/unless", "/ifAll", "/has"].includes(expression)) return "{% endif %}";
      if (expression === "else") return "{% else %}";
      const condition = /^(#if|#unless|else[ \t]+if)[ \t]+(.+)$/.exec(expression);
      if (condition && path.test(condition[2])) {
        const keyword = condition[1] === "#if" ? "if" : condition[1] === "#unless" ? "if not" : "elif";
        return `{% ${keyword} ${condition[2]} %}`;
      }
      const all = /^#ifAll[ \t]+(.+)$/.exec(expression)?.[1].split(/[ \t]+/);
      if (all && all.length >= 2 && all.every(arg => path.test(arg)) && acceptHelper(expression)) return `{% if ${all.join(" and ")} %}`;
      const literalCall = /^(#has|join)[ \t]+(\S+)[ \t]+("[^"\\{}\r\n]*")$/.exec(expression);
      if (literalCall && path.test(literalCall[2]) && acceptHelper(expression)) {
        const [, helper, value, literal] = literalCall;
        return helper === "#has" ? `{% if ${literal} in ${value} %}` : `{{ ${value} | join(${literal}) }}`;
      }
      if (path.test(expression)) return tag;
    }
    unsupported = true;
    return tag;
  });
  return unsupported ? undefined : translated;
}

function pickDiscriminator(text: string, old: string, oldApplied: string, merged: string, anchor: string, oldNoop?: string) {
  const acceptable = (line: string) => line.length >= 8 && line.length <= 160 && once(text, line) &&
    !old.includes(line) && !oldApplied.includes(line) && once(merged, line);
  // Prefer a stable nearby line; the exact no-op region is also suitable for minified bundles.
  const offset = text.indexOf(anchor);
  const lines = text.split("\n");
  let pos = 0;
  const nearby: { line: string; distance: number }[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    const distance = offset < pos ? pos - offset : Math.max(0, offset - pos - raw.length);
    if (distance <= 4096) nearby.push({ line, distance });
    pos += raw.length + 1;
  }
  const changed = oldNoop ? delta(oldNoop, anchor) : undefined;
  const fragment = changed ? anchor.slice(Math.max(0, changed.start - 60), changed.start + changed.added.length + 60) : "";
  return nearby.sort((a, b) => a.distance - b.distance || a.line.length - b.line.length).find(row => acceptable(row.line))?.line ??
    ([anchor, fragment, ...lines.map(line => line.trim())].find(acceptable));
}

function propose(issue: Issue, entry: State, base: string, oldApplied: string, next: string, work: string): Result {
  const manual = (reason: string, detail: string): Result => ({ ...issue, status: "manual", reason, detail });
  if (!once(base, entry.anchor) || !once(oldApplied, entry.patched)) return manual("not unique", "Old anchor or old applied region does not occur exactly once");
  const noop = recurringNoop(entry, base, next);
  let method: Proposal["method"] = noop?.method ?? "merge";
  let anchor: string, patched: string, merged: string;
  if (noop) {
    anchor = patched = noop.text;
    merged = next;
  } else {
    if (entry.status !== "appliable" || entry.anchor === entry.patched) return manual("conflict", "No verified port for this old no-op or legacy candidate");
    // Isolate only this entry's verified old change. This is the same three-way merge
    // in its region, without conflicts or changes from unrelated old edits in the file.
    const at = base.indexOf(entry.anchor);
    const ours = base.slice(0, at) + entry.patched + base.slice(at + entry.anchor.length);
    const paths = ["ours", "base", "theirs"].map(name => join(work, name));
    [ours, base, next].forEach((text, i) => writeFileSync(paths[i], text));
    const merge = command(["git", "merge-file", "-p", "--", ...paths], undefined, Array.from({ length: 128 }, (_, i) => i));
    if (merge.status) {
      if (!entry.file.startsWith("src/prompts/") || !entry.file.endsWith(".md") || entry.file.split("/").includes("..")) {
        return manual("conflict", "Three-way merge conflicts in the isolated entry");
      }
      // Reuse only helpers already migrated in the exact upstream anchor: the two
      // template engines differ on inputs such as empty arrays and missing values.
      const helpers = new Set<string>();
      const translatedAnchor = translateTemplate(entry.anchor, expression => { helpers.add(expression); return true; });
      const translatedPatch = translateTemplate(entry.patched, expression => helpers.has(expression));
      if (translatedAnchor === undefined || translatedPatch === undefined) return manual("unsupported template syntax", "Unsupported Handlebars tag or a helper not witnessed in the old anchor");
      if (translatedAnchor === entry.anchor) return manual("conflict", "No supported template tags changed in the old anchor");
      if (!next.includes(translatedAnchor)) return manual("translated anchor missing", "The new prompt does not contain the exact translated anchor");
      if (!once(next, translatedAnchor)) return manual("not unique", "The translated template anchor occurs more than once");
      if (next.includes(translatedPatch)) return manual("engine rejected", "The translated patched text is already present");
      anchor = translatedAnchor;
      patched = translatedPatch;
      merged = next.replace(anchor, () => patched);
      method = "template-syntax";
    } else {
      merged = merge.output;
      const change = delta(entry.anchor, entry.patched);
      // Re-identify the verbatim delta with bounded context in the old anchor; never
      // infer a new replacement from a clean merge alone (e.g. an absorbed sub-edit).
      const start = Math.max(0, change.start - 40), end = Math.min(entry.anchor.length, change.end + 40);
      anchor = entry.anchor.slice(start, end);
      patched = entry.anchor.slice(start, change.start) + change.added + entry.anchor.slice(change.end, end);
      if (!once(next, anchor) || !once(merged, patched)) return manual("not unique", "Verbatim old delta with context or its merged result does not occur exactly once");
      if (next.replace(anchor, () => patched) !== merged || merged === next) return manual("conflict", "Merged result is not exactly the uniquely located old byte delta");
      if (next.includes(patched)) return manual("engine rejected", "The engine's applied marker is already present outside the intended edit");
    }
  }
  const discriminator = pickDiscriminator(next, base, oldApplied, merged, anchor, noop && entry.anchor) ??
    (method === "template-syntax" ? anchor.match(/\{% (?:if |elif )[^%{}]+ %\}|\{\{ [^{}]+ \| join\("[^"\\{}]*"\) \}\}/g)?.find(tag =>
      once(next, tag) && !base.includes(tag) && !oldApplied.includes(tag) && once(merged, tag)) : undefined);
  if (!discriminator) return manual("no discriminator", "No stable new-only discriminator occurs exactly once before and after the edit");
  return { ...issue, status: "auto", discriminator, method, candidate: { file: entry.file, marker: patched, anchor, patched } };
}

type Auto = Extract<Result, { status: "auto" }>;
function generated(source: string, version: string, ports: Auto[]) {
  if (!ports.length) return source;
  const rows = ports.map(({ index, file, identity, discriminator, candidate: c }) => {
    const args = [index, file, identity].map(value => JSON.stringify(value)).join(", ");
    const change = delta(c.anchor, c.patched);
    const patch = c.patched === c.anchor ? "anchor" : `swap(anchor, ${change.start}, ${change.end}, ${JSON.stringify(change.added)})`;
    return `\t{\n\t\tconst anchor = ${JSON.stringify(c.anchor)};\n\t\talternate(entryFor(${args}), ${JSON.stringify(c.file)}, ${JSON.stringify(discriminator)}, anchor, ${patch});\n\t}`;
  });
  const block = `// ${version}: autoport (generated by core-bump-autoport.ts; review before commit)
{
\tconst entryFor = (index, file, marker) => {
\t\tconst entry = EDITS[index];
\t\tif (!entry || entry.file !== file || entry.marker !== marker) throw new Error("Autoport entry moved: " + index);
\t\treturn entry;
\t};
\tconst swap = (text, start, end, replacement) => text.slice(0, start) + replacement + text.slice(end);
\tconst alternate = (entry, file, discriminator, anchor, patched) => {
\t\tfor (const old of [entry, ...(entry.alternates ?? [])]) {
\t\t\tif (old.file === file) old.excludes = [...[old.excludes ?? []].flat(), discriminator];
\t\t}
\t\t(entry.alternates ??= []).push({ file, requires: discriminator, anchor, patched, marker: patched });
\t};
${rows.join("\n")}
}
`;
  const at = source.indexOf(versionBlockEnd);
  if (at < 0 || source.indexOf(versionBlockEnd, at + 1) >= 0) throw new Error("Unknown patch version-block boundary");
  return source.slice(0, at) + block + "\n" + source.slice(at);
}

function validate(output: string, ports: Auto[], oldRoot: string, newRoot: string, oldApplied: string, old: Snapshot, next: Snapshot, work: string) {
  const oldCheck = snapshot(output, oldRoot, work);
  const newCheck = snapshot(output, newRoot, work);
  const expected = new Map(ports.map(port => [port.index, port]));
  if (JSON.stringify(oldCheck.state) !== JSON.stringify(old.state)) throw new Error("Old candidate selection changed");
  if (newCheck.state.length !== next.state.length) throw new Error("Entry count changed");
  for (const [index, state] of newCheck.state.entries()) {
    const port = expected.get(index);
    if (port) {
      if (state.file !== port.candidate.file || state.anchor !== port.candidate.anchor || state.patched !== port.candidate.patched ||
          state.requires !== port.discriminator || state.status !== (state.anchor === state.patched ? "applied" : "appliable")) {
        throw new Error(`Generated candidate was not selected: ${index} (${state.status})`);
      }
    } else if (JSON.stringify(state) !== JSON.stringify(next.state[index])) throw new Error(`Unrelated candidate selection changed: ${index}`);
  }
  const files = [...new Set(ports.map(port => relative(targetDir(newRoot), resolve(targetDir(newRoot), port.candidate.file))))];
  const trial = mkdtempSync(join(work, "roundtrip-"));
  try {
    const script = join(trial, "trial.mjs");
    for (const [tag, root, state] of [["old", oldRoot, oldCheck.state], ["new", newRoot, newCheck.state]] as const) {
      const target = join(trial, tag);
      const scope = targetDir(root);
      const touched = new Set(files.map(file => resolve(scope, file)));
      copyTargets(root, target, [...files, "src/registry/agent-registry.ts"]);
      const selected = state.flatMap((s, i) => touched.has(resolve(scope, s.file)) && !unresolved.has(s.status) ? [i] : []);
      // Replay all resolved edits sharing the proposed files, not just the new alternates.
      // Unrelated pre-existing round-trip failures must not veto those proposals.
      writeFileSync(script, instrument(output, `const selected = ${JSON.stringify(selected)}.map(i => EDITS[i]);\nEDITS.splice(0, EDITS.length, ...selected);\n${directRun}`));
      runEngine(script, target, join(trial, `home-${tag}`));
      runEngine(script, target, join(trial, `home-${tag}`), "--check");
      if (tag === "old" && !sameTargets(oldApplied, target, files)) throw new Error("Old patched bytes changed");
      if (tag === "new") for (const { candidate } of ports) {
        if (!once(readFileSync(pathIn(target, candidate.file), "utf8"), candidate.patched)) throw new Error(`Generated patch missing or non-unique after apply: ${candidate.file}`);
      }
      runEngine(script, target, join(trial, `empty-${tag}`), "--revert");
      if (!sameTargets(root, target, files)) throw new Error(`${tag} roundtrip changed pristine bytes`);
    }
  } finally {
    rmSync(trial, { recursive: true, force: true });
  }
}

function generate(source: string, report: Survey, oldRoot: string, newRoot: string, work: string) {
  const old = snapshot(source, oldRoot, work), next = snapshot(source, newRoot, work);
  if (old.state.some(s => unresolved.has(s.status))) throw new Error(`Input patch does not resolve on the old pristine tree: ${oldRoot}`);
  const issues = [...report.anchors.issues].sort((a, b) => a.index - b.index);
  const blockers = next.state.flatMap((s, i) => issueStatus(s) ? [i] : []);
  if (issues.length !== blockers.length || issues.some((row, i) => row.index !== blockers[i] ||
      row.identity !== next.entries[row.index]?.marker || row.file !== next.entries[row.index]?.file ||
      row.status !== issueStatus(next.state[row.index]) || row.oldFile !== old.state[row.index]?.file ||
      !Array.isArray(row.hunks) || row.hunks.some(hunk => typeof hunk?.text !== "string"))) {
    throw new Error("Survey does not match these pristine trees and the input patch; rerun the survey");
  }
  if (!issues.length) return { output: source, results: [] as Result[] };
  const oldApplied = join(work, "old-applied");
  const script = join(work, "original.mjs");
  copyTargets(oldRoot, oldApplied, [...old.files, "src/registry/agent-registry.ts"]);
  writeFileSync(script, source);
  runEngine(script, oldApplied, join(work, "old-home"));
  const results = issues.map((row): Result => {
    if (row.status === "marker-in-pristine") return { ...row, status: "manual", reason: row.status, detail: "The resolver says applied on pristine source for a non-noop candidate; inspect before porting or reverting" };
    const entry = old.state[row.index];
    const before = pathIn(oldRoot, entry.file), after = pathIn(newRoot, entry.file);
    if (!existsSync(before) || !existsSync(after)) return { ...row, status: "manual", reason: "conflict", detail: "Target file moved or disappeared" };
    return propose(row, entry, readFileSync(before, "utf8"), readFileSync(pathIn(oldApplied, entry.file), "utf8"), readFileSync(after, "utf8"), work);
  });
  const ports = results.filter((r): r is Auto => r.status === "auto");
  let output = generated(source, report.new, ports);
  if (!ports.length) return { output, results };
  try {
    validate(output, ports, oldRoot, newRoot, oldApplied, old, next, work);
  } catch {
    // Prefer one batch. If ports interact, retain only additions that pass engine
    // validation together with the candidates already accepted in stable order.
    const accepted: Auto[] = [];
    for (const port of ports) {
      const trial = [...accepted, port];
      const candidate = generated(source, report.new, trial);
      try {
        validate(candidate, trial, oldRoot, newRoot, oldApplied, old, next, work);
        accepted.push(port);
      } catch (rejected) {
        const issue = issues.find(row => row.index === port.index)!;
        results[results.indexOf(port)] = { ...issue, status: "manual", reason: "engine rejected", detail: rejected instanceof Error ? rejected.message : String(rejected) };
      }
    }
    output = generated(source, report.new, accepted);
  }
  return { output, results };
}

function canonicalPath(p: string) {
  return existsSync(p) ? realpathSync(p) : join(realpathSync(dirname(p)), basename(p));
}

function samePath(a: string, b: string) {
  if (canonicalPath(a) === canonicalPath(b)) return true;
  if (!existsSync(a) || !existsSync(b)) return false;
  const left = statSync(a), right = statSync(b);
  return left.dev === right.dev && left.ino === right.ino;
}

function checkDestination(path: string, protectedPaths: string[]) {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() || protectedPaths.some(other => samePath(path, other))) {
    throw new Error(`Output is a symbolic link or aliases a protected path: ${path}`);
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(`Output is not a regular file: ${path}`);
}

function publish(artifacts: { path: string; content: string }[], protectedPaths: string[]) {
  const staged: { dir: string; file: string; path: string }[] = [];
  try {
    for (const { path, content } of artifacts) {
      const dir = mkdtempSync(join(dirname(path), ".autoport-output-"));
      const file = join(dir, "artifact");
      staged.push({ dir, file, path });
      writeFileSync(file, content, { flag: "wx", mode: 0o600 });
    }
    for (const { path } of staged) {
      checkDestination(path, [...protectedPaths, ...staged.filter(other => other.path !== path).map(other => other.path)]);
    }
    // Rename each directory entry rather than following a link or truncating
    // a relinked inode. Publish the patch last; the report digest detects an
    // incomplete two-file publication if the last rename fails.
    for (const { file, path } of staged) renameSync(file, path);
  } finally {
    for (const { dir } of staged) rmSync(dir, { recursive: true, force: true });
  }
}

function main() {
  const { values } = parseArgs({ options: { old: { type: "string" }, new: { type: "string" }, survey: { type: "string" }, patch: { type: "string" }, out: { type: "string" }, json: { type: "string" }, help: { type: "boolean" } } });
  if (values.help) { console.log(usage); return; }
  const { old, new: next, survey, out, json } = values;
  if (!old || !next || old === next || !survey || !out || ![old, next].every(v => /^\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/i.test(v))) throw new Error(usage);
  const input = resolve(values.patch ?? defaultPatch);
  const destinationPath = (p: string) => {
    const abs = resolve(p);
    return join(realpathSync(dirname(abs)), basename(abs));
  };
  const destination = destinationPath(out), jsonPath = json && destinationPath(json);
  const protectedPaths = [input, defaultPatch, resolve(survey)];
  checkDestination(destination, [...protectedPaths, ...(jsonPath ? [jsonPath] : [])]);
  if (jsonPath) checkDestination(jsonPath, [...protectedPaths, destination]);
  const report: Survey = JSON.parse(readFileSync(survey, "utf8"));
  const inputs = { patch: fingerprint(input), versions: [old, next] };
  const cachePath = resolve(process.env.CUELO_CORE_CACHE || "/tmp/cuelo-core-cache");
  const versionArgs = ["--old", old, "--new", next];
  const stop = (state: "STALE" | "BLOCKED", action: Next) => {
    if (jsonPath) publish([{ path: jsonPath, content: JSON.stringify({ old, new: next, state, next: action, inputs }, null, 2) + "\n" }], [...protectedPaths, destination]);
    console.error(`core-bump-autoport: ${action.reason}`);
    printState(state, action);
    process.exitCode = 1;
  };
  if (report?.old !== old || report.new !== next || report.inputs?.patch !== inputs.patch ||
      !Array.isArray(report.inputs.versions) || report.inputs.versions.length !== 2 ||
      report.inputs.versions[0] !== old || report.inputs.versions[1] !== next) {
    // Use a different report path so a survey rerun cannot overwrite the consumed report.
    const refreshed = join(mkdtempSync(join(tmpdir(), "core-bump-next-")), "survey.json");
    stop("STALE", { reason: "Survey patch fingerprint or versions changed; regenerate the survey", command: [
      "env", `CUELO_CORE_CACHE=${cachePath}`, "bun", join(import.meta.dir, "core-bump-survey.ts"), "survey", ...versionArgs, "--patch", input, "--json", refreshed,
    ] });
    return;
  }
  const cache = existsSync(cachePath) ? realpathSync(cachePath) : cachePath;
  const root = (version: string) => join(cache, version, "pristine");
  for (const version of [old, next]) {
    const pristine = root(version);
    if (!existsSync(pathIn(pristine, "src/registry/agent-registry.ts"))) {
      stop("BLOCKED", { reason: `Missing pristine coding-agent tree: ${pristine}; fetch both versions with core-bump-survey.ts fetch`, command: null });
      return;
    }
  }
  if (!Array.isArray(report.anchors?.issues)) throw new Error("Survey issue list is missing; rerun the survey");
  for (const [i, issue] of report.anchors.issues.entries()) {
    const field = !Number.isSafeInteger(issue?.index) || issue.index < 0 ? "index"
      : !unresolved.has(issue.status) && issue.status !== "marker-in-pristine" ? "status"
      : (["file", "oldFile", "identity"] as const).find(key => typeof issue[key] !== "string")
        ?? (!Array.isArray(issue.hunks) || issue.hunks.some(h => typeof h?.text !== "string") ? "hunks" : undefined);
    if (field) throw new Error(`Invalid survey anchors.issues[${i}].${field}; rerun the survey`);
  }
  const bytes = readFileSync(input);
  const source = bytes.toString("utf8");
  if (!Buffer.from(source, "utf8").equals(bytes)) throw new Error("Input patch must be UTF-8");
  const work = mkdtempSync(join(tmpdir(), "core-bump-autoport-"));
  try {
    const { output, results } = generate(source, report, root(old), root(next), work);
    const manual = results.filter(r => r.status === "manual");
    const state: BumpState = manual.length ? "MANUAL" : "PASS";
    const action: Next = {
      reason: `${manual.length ? "Resolve manual entries and review" : "Review"} the generated patch at ${destination}. Then integrate it into ${defaultPatch} before running verify (which checks the canonical patch).`,
      command: ["bun", join(import.meta.dir, "core-bump-verify.ts"), ...versionArgs, "--cache", cache],
      ...(manual.length ? { manual: manual.map(({ index, file, reason }) => ({ index, file, reason })) } : {}),
    };
    const entries = results.map(r => {
      if (r.status === "manual") return r;
      const shared = manual.filter(m => m.oldFile === r.candidate.file || m.file === r.candidate.file);
      return { ...r, manualSameFile: shared.map(m => m.index),
        discriminatorInManualHunks: shared.filter(m => m.hunks.some(h => h.text.includes(r.discriminator))).map(m => m.index) };
    });
    const artifacts = [];
    if (jsonPath) {
      const patchSha256 = createHash("sha256").update(output).digest("hex");
      artifacts.push({ path: jsonPath, content: JSON.stringify({ old, new: next, auto: results.length - manual.length, manual: manual.length, patchSha256, entries, state, next: action, inputs }, null, 2) + "\n" });
    }
    artifacts.push({ path: destination, content: output });
    publish(artifacts, protectedPaths);
    console.log(`auto ${results.length - manual.length} / manual ${manual.length}`);
    for (const r of manual) console.log(`manual ${r.index} ${r.file}: ${r.reason} — ${r.detail.replace(/\s+/g, " ")}`);
    printState(state, action);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try { main(); } catch (error) {
    console.error(`core-bump-autoport: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
