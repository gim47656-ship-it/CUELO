import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import ts from "typescript";

const scope = "@oh-my-pi";
const codingAgent = `${scope}/pi-coding-agent`;
const packages = ["pi-ai", "pi-tui", "pi-utils", "pi-agent-core", "pi-coding-agent", "omptype", "pi-wire", "omp-stats", "pi-catalog", "pi-mnemopi", "pi-natives", "snapcompact"];
const manifestName = ".survey-cache.json";
const repo = resolve(import.meta.dir, "../../..");
const profile = "Tools/OMP_Global_Config/agent";
const locale = "lib/i18n/settings-ko.json";
const usage = `Usage:
  bun core-bump-survey.ts fetch <version>...
  bun core-bump-survey.ts survey --old <version> --new <version> [--json <report.json>]
  bun core-bump-survey.ts run --old <version> --new <version> [--json <report.json>]

Compares two official npm releases: settings, exports CUELO imports, and the CHANGELOG range. Use --json for full evidence.
Survey fetches missing or incomplete versions before running. Run is offline; fetch both versions first. Cache: CUELO_CORE_CACHE (default /tmp/cuelo-core-cache).`;

function version(value: string) {
  if (!/^\d+\.\d+\.\d+(?:-[\da-z-]+(?:\.[\da-z-]+)*)?$/i.test(value)) throw new Error(`Expected an exact npm version: ${value}`);
  return value;
}

function json<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function command(args: string[], options: { cwd?: string; ok?: number[] } = {}) {
  const [program, ...argv] = args;
  const { cwd, ok = [0] } = options;
  const result = spawnSync(program, argv, { cwd, encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status === null || !ok.includes(result.status)) {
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

type Setting = { id: string; symbol?: string; defaultValue?: string; file: string; line: number };
const printer = ts.createPrinter({ removeComments: true });
const sourceFile = (file: string, text: string, kind?: ts.ScriptKind) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
const lineAt = (file: ts.SourceFile, node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;

// Reads a file by its path relative to the coding-agent package (a sibling package starts with "../"); undefined when absent.
type Loader = (path: string) => string | undefined;
type Declared = ts.Expression | ts.FunctionDeclaration;
type Module = { file: string; source: ts.SourceFile; constants: Map<string, Declared>; links: Map<string, { from: string; name: string }>; stars: string[] };

function readModule(file: string, text: string): Module {
  // A JSON module is its own default export.
  const source = file.endsWith(".json") ? sourceFile(file, `export default (${text});`, ts.ScriptKind.TS) : sourceFile(file, text);
  const module: Module = { file, source, constants: new Map(), links: new Map(), stars: [] };
  const { constants, links, stars } = module;
  for (const node of source.statements) {
    if (ts.isVariableStatement(node) && node.declarationList.flags & ts.NodeFlags.Const) {
      for (const decl of node.declarationList.declarations) if (ts.isIdentifier(decl.name) && decl.initializer) constants.set(decl.name.text, decl.initializer);
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) constants.set(node.name.text, node);
    else if (ts.isExportAssignment(node)) constants.set("default", node.expression);
    else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const from = node.moduleSpecifier.text;
      if (node.importClause?.name) links.set(node.importClause.name.text, { from, name: "default" });
      const bindings = node.importClause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) links.set(bindings.name.text, { from, name: "*" });
      else if (bindings) for (const spec of bindings.elements) links.set(spec.name.text, { from, name: (spec.propertyName ?? spec.name).text });
    } else if (ts.isExportDeclaration(node)) {
      const from = node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) ? node.moduleSpecifier.text : undefined;
      if (node.exportClause && ts.isNamedExports(node.exportClause)) for (const spec of node.exportClause.elements) {
        const name = (spec.propertyName ?? spec.name).text;
        if (from || name !== spec.name.text) links.set(spec.name.text, { from: from ?? "", name });
      } else if (from && node.exportClause && ts.isNamespaceExport(node.exportClause)) links.set(node.exportClause.name.text, { from, name: "*" });
      else if (from && !node.exportClause) stars.push(from);
    }
  }
  return module;
}

export function readSettings(file: string, text: string, load?: Loader): Setting[] {
  const main = readModule(file, text);
  const { source } = main;
  const register = new Set<string>();
  const modules = new Map<string, Module | undefined>([[file, main]]);
  const candidates = (from: string, specifier: string) => {
    if (specifier.startsWith(".")) {
      const path = join(dirname(from), specifier);
      if (path.endsWith(".json")) return [path];
      const base = path.replace(/\.[jt]sx?$/, "");
      return [`${base}.ts`, `${base}.tsx`, join(base, "index.ts")];
    }
    const [, pkg, rest] = /^@oh-my-pi\/([^/]+)(\/.+)?$/.exec(specifier) ?? [];
    const manifest = pkg && load?.(`../${pkg}/package.json`);
    const target = manifest && resolveExport((JSON.parse(manifest) as { exports: ExportMap }).exports, `.${rest ?? ""}`);
    return target ? [join("..", pkg, target)] : [];
  };
  const open = (from: Module, specifier: string) => {
    for (const path of specifier ? candidates(from.file, specifier) : [from.file]) {
      if (!modules.has(path)) {
        const loaded = load?.(path);
        modules.set(path, loaded === undefined ? undefined : readModule(path, loaded));
      }
      const module = modules.get(path);
      if (module) return module;
    }
  };
  const lookup = (module: Module, name: string, seen = new Set<string>()): Declared | undefined => {
    const key = `${module.file}#${name}`;
    if (seen.has(key)) return;
    seen.add(key);
    const local = module.constants.get(name);
    if (local) return local;
    const link = module.links.get(name);
    const target = link && open(module, link.from);
    if (target) return lookup(target, link.name, seen);
    if (link) return;
    for (const from of module.stars) {
      const next = open(module, from);
      const found = next && lookup(next, name, seen);
      if (found) return found;
    }
  };
  // The module a name stands for: `import * as name`, also through a named re-export.
  const namespace = (module: Module, name: string, seen = new Set<string>()): Module | undefined => {
    const key = `${module.file}#${name}`;
    const link = seen.has(key) ? undefined : module.links.get(name);
    const target = link && open(module, link.from);
    return target && link.name !== "*" ? namespace(target, link.name, seen.add(key)) : target;
  };
  const scopeOf = (node: ts.Expression): Module | undefined => {
    const module = ts.isIdentifier(node) ? modules.get(node.getSourceFile().fileName) : ts.isPropertyAccessExpression(node) ? scopeOf(node.expression) : undefined;
    return module && namespace(module, ts.isIdentifier(node) ? node.text : (node as ts.PropertyAccessExpression).name.text);
  };
  const declared = (node: ts.Identifier | ts.PropertyAccessExpression) => {
    const module = ts.isIdentifier(node) ? modules.get(node.getSourceFile().fileName) : scopeOf(node.expression);
    return module && lookup(module, ts.isIdentifier(node) ? node.text : node.name.text);
  };
  for (const [name, link] of main.links) if (link.name === "register" && candidates(file, link.from).includes("src/config/registry.ts")) register.add(name);
  const field = (obj: ts.ObjectLiteralExpression, name: string) => obj.properties.find((p): p is ts.PropertyAssignment | ts.ShorthandPropertyAssignment => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
    (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name);
  const initializer = (p?: ts.PropertyAssignment | ts.ShorthandPropertyAssignment) => p && (ts.isPropertyAssignment(p) ? p.initializer : p.name);
  // Follows casts, constants (also imported ones) and constant object fields to the expression that holds the value.
  const unwrap = (input: ts.Expression | undefined, seen = new Set<ts.Node>()): ts.Expression | undefined => {
    let expr = input;
    while (expr && !seen.has(expr)) {
      seen.add(expr);
      let next: Declared | undefined;
      if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr) || ts.isParenthesizedExpression(expr)) next = expr.expression;
      else if (ts.isIdentifier(expr)) next = declared(expr);
      else if (ts.isPropertyAccessExpression(expr)) {
        next = declared(expr);
        const owner = next ? undefined : unwrap(expr.expression, seen);
        if (owner && ts.isObjectLiteralExpression(owner)) next = initializer(field(owner, expr.name.text));
      } else if (ts.isElementAccessExpression(expr) && ts.isNumericLiteral(expr.argumentExpression)) {
        const owner = unwrap(expr.expression, seen);
        const items = owner && ts.isArrayLiteralExpression(owner) && !owner.elements.some(ts.isSpreadElement) ? owner.elements : undefined;
        next = items?.[Number(expr.argumentExpression.text)];
      }
      if (!next || ts.isFunctionDeclaration(next)) break;
      expr = next;
    }
    return expr;
  };
  const print = (node: ts.Node) => printer.printNode(ts.EmitHint.Unspecified, node, node.getSourceFile());
  // The default as text with every constant replaced by its value, so a change behind a name shows. Code that has to run
  // (a call, a function) is kept as written, followed by the declarations it uses.
  const render = (input: ts.Expression, active: ReadonlySet<ts.Node> = new Set()): string => {
    const expr = unwrap(input) ?? input;
    if (active.has(expr)) return print(input);
    const within = new Set(active).add(expr);
    if (ts.isArrayLiteralExpression(expr)) {
      return `[${expr.elements.flatMap(item => {
        const list = ts.isSpreadElement(item) ? unwrap(item.expression) : undefined;
        if (list && ts.isArrayLiteralExpression(list)) return list.elements.length ? render(list, within).slice(1, -1) : [];
        return ts.isSpreadElement(item) ? `...${render(item.expression, within)}` : render(item, within);
      }).join(", ")}]`;
    }
    if (ts.isObjectLiteralExpression(expr) && expr.properties.every(prop => ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop) || ts.isSpreadAssignment(prop))) {
      const properties = expr.properties as ts.NodeArray<ts.PropertyAssignment | ts.ShorthandPropertyAssignment | ts.SpreadAssignment>;
      return properties.length ? `{ ${properties.map(prop => ts.isSpreadAssignment(prop) ? `...${render(prop.expression, within)}` : `${print(prop.name)}: ${render(initializer(prop)!, within)}`).join(", ")} }` : "{}";
    }
    const uses = new Map<string, string>();
    const collect = (node: ts.Node): void => {
      if (ts.isTypeNode(node)) return;
      if (ts.isPropertyAccessExpression(node) && !declared(node)) return collect(node.expression);
      if (ts.isPropertyAssignment(node)) return collect(node.initializer);
      if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
        const value = declared(node);
        const name = print(node);
        if (!value || within.has(value) || uses.has(name)) return;
        // A function that looks something up in a data file: the whole catalog changes every release, so it is not evidence.
        if (value.getSourceFile().fileName.endsWith(".json") && ts.findAncestor(node, ts.isFunctionDeclaration)) return;
        // render() marks the constant itself as active, which ends a cycle.
        if (!ts.isFunctionDeclaration(value)) uses.set(name, render(value, within));
        else {
          within.add(value);
          uses.set(name, print(value));
          if (value.body) collect(value.body);
        }
        return;
      }
      ts.forEachChild(node, collect);
    };
    collect(expr);
    return [print(expr), ...[...uses].map(([name, value]) => `${name} = ${value}`)].join("; ");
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
    const array = unwrap(receiver);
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
      const value = initializer(field(obj, "default"));
      const defaultValue = value && render(value);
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
  const load: Loader = path => {
    const absolute = childPath(dirname(root), join(basename(root), path));
    return existsSync(absolute) ? readFileSync(absolute, "utf8") : undefined;
  };
  const rows = [...new Bun.Glob("src/**/*.ts").scanSync({ cwd: root })].sort().flatMap(file => {
    const text = readFileSync(join(root, file), "utf8");
    return text.includes("register") && text.includes("registry") ? readSettings(file, text, load) : [];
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

function run(cache: string, old: string, next: string) {
  const oldAgent = codingDir(pristineDir(cache, old));
  const newAgent = codingDir(pristineDir(cache, next));
  const history = readFileSync(join(newAgent, "CHANGELOG.md"), "utf8");
  const changelog = changelogSlice(history, old, next);
  const after = settings(newAgent);
  const delta = diffSettings(settings(oldAgent), after, history);
  const behaviorNotes = changelog.text.split("\n").filter(line => /\bdefault\b/i.test(line) && idsOn(line).some(id => id.startsWith("compaction.")));
  return { old, new: next, settings: { ...delta, behaviorNotes, impact: settingImpacts(delta, after, behaviorNotes) }, exports: exportsReport(oldAgent, newAgent), changelog };
}

function summary(report: ReturnType<typeof run>, output?: string) {
  const { settings, exports, changelog } = report;
  const lines = [`OMP core ${report.old} → ${report.new}`,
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

async function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (!mode || mode === "--help" || mode === "-h") { console.log(usage); return; }
  const cache = resolve(process.env.CUELO_CORE_CACHE || "/tmp/cuelo-core-cache");
  if (mode === "fetch" && args.length) return fetchVersions(cache, args.map(version));
  if (mode !== "run" && mode !== "survey") throw new Error(usage);
  const { values } = parseArgs({ args, options: { old: { type: "string" }, new: { type: "string" }, json: { type: "string" } } });
  if (!values.old || !values.new) throw new Error(usage);
  const old = version(values.old), next = version(values.new);
  if (mode === "survey") await fetchVersions(cache, [old, next]);
  else for (const v of new Set([old, next])) {
    const root = pristineDir(cache, v);
    if (!complete(root, v)) throw new Error(`Pristine cache missing or incomplete: ${root}; offline run does not fetch packages. Use survey with the same options to fetch and continue.`);
  }
  const report = run(cache, old, next);
  if (values.json) writeFileSync(values.json, JSON.stringify(report, null, 2) + "\n");
  summary(report, values.json);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`core-bump-survey: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
