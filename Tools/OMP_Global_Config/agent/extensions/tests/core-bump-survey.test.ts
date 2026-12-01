import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { diffExports, diffSettings, exportSurfaces, parseHunks, readImports, readSettings, resolveExport, selectHunks, staleSettingReferences } from "../../../patches/core-bump-survey";

test("selects overlapping and nearest upstream hunks in old-source coordinates", () => {
  const hunks = parseHunks(`--- a/src/example.ts
+++ b/src/example.ts
@@ -3,2 +3,3 @@ function first()
 old start
-old line
+new line
+new next
@@ -20,0 +22,1 @@ function next()
+inserted here
@@ -35 +37 @@
-before
+after
`);
  expect(hunks.map(({ oldStart, oldCount, newStart, newCount }) => [oldStart, oldCount, newStart, newCount])).toEqual([[3, 2, 3, 3], [20, 0, 22, 1], [35, 1, 37, 1]]);
  expect(selectHunks(hunks, [{ start: 4, end: 21 }])).toEqual(hunks.slice(0, 2));
  expect(selectHunks(hunks, [{ start: 29, end: 30 }])).toEqual(hunks.slice(2));
  expect(selectHunks(hunks, [{ start: 3, end: 3 }, { start: 34, end: 34 }])).toEqual([hunks[0], hunks[2]]);
  expect(selectHunks(hunks, [])).toEqual([]);
  expect(hunks[0].text).toContain("-old line\n+new line");
});

test("diffs setting IDs and defaults without executing upstream modules", () => {
  const before = readSettings("src/tools/settings.ts", `import { register as define } from "../config/registry";
    export const cfgRenamed = define({ id: "tools.before", type: "boolean", default: true });
    export const cfgBehavior = define({ id: "tools.behavior", default: false });
    export const cfgStable = define({ id: "tools.stable", default: { one: [0, 1] } });
    export const cfgRemoved = define({ id: "tools.removed", default: undefined });
    function unrelated() { return { id: "tools.notASetting", default: true }; }
  `);
  const after = readSettings("src/tools/settings.ts", `import { register } from "../config/registry";
    export const cfgRenamed = register({ id: "tools.after", default: true });
    export const cfgBehavior = register({ id: "tools.behavior", default: true });
    export const cfgStable = register({ id: "tools.stable", default: {one:[0,1]} });
    export const cfgNew = register({ id: "tools.new", default: ["a", "b"] });
  `);
  const notes = "## [1.0.0]\n- Renamed the `tools.older` setting to `tools.before`; legacy.\n- Renamed `tools.historical` to `tools.after`.";
  const delta = diffSettings(before, after, notes);
  expect(delta.added.map(row => row.id)).toEqual(["tools.after", "tools.new"]);
  expect(delta.removed.map(row => row.id)).toEqual(["tools.before", "tools.removed"]);
  expect(delta.defaults.map(row => [row.after.id, row.before.defaultValue, row.after.defaultValue])).toEqual([["tools.behavior", "false", "true"]]);
  expect(delta.renamed.map(row => [row.from, row.to, row.historical])).toEqual([["tools.historical", "tools.after", true], ["tools.before", "tools.after", false]]);
  expect(before[0]).toMatchObject({ file: "src/tools/settings.ts", line: 2, symbol: "cfgRenamed" });
});

test("resolves settings definition aliases and finite generated IDs, rejecting unknown calls", () => {
  const file = "src/modes/settings.ts";
  const imports = 'import { register } from "../config/registry";';
  const old = readSettings(file, `${imports} const FLAG = true; const row = { id: "tools.same", default: FLAG }; register(row);`);
  const next = readSettings(file, `${imports} const FLAG = false; register({ id: "tools.same", default: FLAG });`);
  expect(diffSettings(old, next)).toMatchObject({ added: [], removed: [], defaults: [{ before: { defaultValue: "true" }, after: { defaultValue: "false" } }] });
  expect(() => readSettings(file, `${imports} register(getDefinition());`)).toThrow("unsupported settings registration");
  const mapped = readSettings(file, `${imports}
    import { KEYWORDS } from "./keywords";
    KEYWORDS.map(key => register({ id: \`magicKeywords.\${key.id}\`, default: true }));
  `, path => {
    expect(path).toBe("src/modes/keywords.ts");
    return 'export const KEYWORDS = [{ id: "a" }, { id: "b" }] as const;';
  });
  expect(mapped.map(row => row.id)).toEqual(["magicKeywords.a", "magicKeywords.b"]);
  const factory = readSettings(file, `${imports}
    function define(id: string) { return register({ id, default: true }); }
    export const cfgFactory = define("tools.alias");
  `);
  expect(factory).toMatchObject([{ id: "tools.alias", symbol: "cfgFactory", defaultValue: "true" }]);
});

test("flags historical aliases still referenced against the new settings schema", () => {
  const lines = [
    'lib/i18n/settings-ko.json:8: "tools.xdev": {',
    'lib/i18n/settings-ko.json:9: "tools.xdevDocs": {',
    "profile/config.yml:12:  hideToolActivity: true [display.hideToolActivity]",
    'lib/settings.ts:5: value("tools.commands");',
    'lib/settings.ts:6: value("nested.tools.xdev.other");',
  ];
  expect(staleSettingReferences(lines, ["tools.xdev", "tools.xdevDocs", "display.hideToolActivity", "tools.commands"], new Set(["tools.commands"]))).toEqual(lines.slice(0, 3));
});

test("resolves package export precedence and reports actual broken import sites", () => {
  const map = {
    "./*": { types: "./types/*.d.ts", import: "./src/*.ts" },
    "./internal/*": null,
    "./cli/*.js": { types: "./types/cli/*.d.ts", import: "./src/cli/*.ts" },
    "./cli/*": "./legacy/*",
    "./internal/index": "./src/internal/index.ts",
    "./conditional": { import: null, default: "./src/conditional.ts" },
  };
  expect(resolveExport(map, "./cli/parse.js")).toBe("./src/cli/parse.ts");
  expect(resolveExport(map, "./cli/parse.js", "types")).toBe("./types/cli/parse.d.ts");
  expect(resolveExport(map, "./internal/index")).toBe("./src/internal/index.ts");
  expect(resolveExport(map, "./internal/private")).toBeNull();
  expect(resolveExport({ "./cli/*": "./legacy/*" }, "./cli/")).toBeNull();
  expect(resolveExport(map, "./conditional")).toBeNull();
  const before = new Map([
    ["./api", { path: "./src/api.ts", symbols: new Set(["keep", "gone", "move"]) }],
    ["./removed", { path: "./src/removed.ts", symbols: new Set(["used"]) }],
  ]);
  const after = new Map([
    ["./api", { path: "./src/api.ts", symbols: new Set(["keep"]) }],
    ["./new", { path: "./src/new.ts", symbols: new Set(["move"]) }],
  ]);
  const use = (subpath: string, line: number, ...names: string[]) => ({ subpath, file: "lib/example.ts", line, text: "import…", names: names.map(name => ({ name, line })) });
  const deltas = diffExports(before, after, [use("./api", 2, "keep", "gone"), use("./api", 5, "keep"), use("./removed", 8, "used"), use("./new", 9, "move")]);
  expect(deltas[0]).toMatchObject({ subpath: "./api", missingSubpath: false, removedSymbols: ["gone", "move"], availableElsewhere: [{ symbol: "move", subpaths: ["./new"] }], affected: [use("./api", 2, "gone")] });
  expect(deltas[1]).toMatchObject({ subpath: "./removed", missingSubpath: true, affected: [use("./removed", 8, "used")] });
});

test("finds destructured and namespace members and checks require-only subpaths", () => {
  const uses = readImports("lib/example.ts", `import * as cfg from "@oh-my-pi/pi-coding-agent/config";
    const { cfgOld: alias } = await import("@oh-my-pi/pi-coding-agent/config");
    const { oldCjs: cjs } = require("@oh-my-pi/pi-coding-agent/legacy");
    cfg.cfgOld();
    cfg["otherOld"]();
    function shadow(cfg: object) { cfg.notAnImport; }
  `);
  expect(uses.map(row => [row.mode, row.names.map(binding => binding.name)])).toEqual([
    ["import", ["cfgOld", "otherOld"]], ["import", ["cfgOld"]], ["require", ["oldCjs"]],
  ]);
  const root = mkdtempSync(join(tmpdir(), "survey-exports-fixture-"));
  try {
    writeFileSync(join(root, "legacy.cjs"), "exports.oldCjs = 1;\n");
    const map = { "./legacy": { require: "./legacy.cjs" } };
    const old = exportSurfaces(root, map, ["./legacy"], "require");
    expect(exportSurfaces(root, map, ["./legacy"]).size).toBe(0);
    expect(diffExports(old, new Map(), uses)).toMatchObject([{ subpath: "./legacy", missingSubpath: true, affected: [{ file: "lib/example.ts", line: 3 }] }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fetch rejects a bad dist digest before publishing and detects modified cached bytes", () => {
  const root = mkdtempSync(join(tmpdir(), "survey-npm-fixture-"));
  const cache = join(root, "cache");
  const version = "1.2.3";
  const names = ["pi-ai", "pi-tui", "pi-utils", "pi-agent-core", "pi-coding-agent", "omptype", "pi-wire", "omp-stats", "pi-catalog", "pi-mnemopi", "pi-natives", "snapcompact"];
  const cli = fileURLToPath(new URL("../../../patches/core-bump-survey.ts", import.meta.url));
  try {
    const archiveInput = join(root, "package");
    mkdirSync(archiveInput);
    writeFileSync(join(archiveInput, "fixture.txt"), "pristine\n");
    const dist: Record<string, string> = {};
    const packed = names.map(short => {
      const name = `@oh-my-pi/${short}`;
      const filename = `${short}.tgz`;
      const archive = join(root, filename);
      writeFileSync(join(archiveInput, "package.json"), JSON.stringify({ name, version }));
      const tar = Bun.spawnSync(["tar", "-czf", archive, "-C", root, "package"]);
      expect(tar.exitCode).toBe(0);
      dist[`${name}@${version}`] = `sha512-${createHash("sha512").update(readFileSync(archive)).digest("base64")}`;
      return { name, version, filename };
    });
    writeFileSync(join(root, "npm"), `#!${process.execPath}
import { copyFileSync } from "node:fs";
import { join } from "node:path";
const packed = ${JSON.stringify(packed)};
const dist = ${JSON.stringify(dist)};
if (process.argv[2] === "pack") {
  for (const row of packed) copyFileSync(join(import.meta.dir, row.filename), row.filename);
  console.log(JSON.stringify(packed));
} else if (process.argv[2] === "view") {
  const spec = process.argv[3];
  console.log(JSON.stringify(process.env.TEST_BAD_DIST === spec ? "sha512-invalid" : dist[spec]));
} else throw new Error("Unexpected npm call");
`, { mode: 0o755 });
    const invoke = (args: string[], bad = "") => Bun.spawnSync([process.execPath, cli, ...args], { env: { ...process.env, PATH: `${root}:${process.env.PATH}`, CUELO_CORE_CACHE: cache, TEST_BAD_DIST: bad } });
    const fetch = () => invoke(["fetch", version]);
    const survey = ["survey", "--old", version, "--new", version, "--patch", join(root, "missing-patch.mjs"), "--json", join(root, "report.json")];
    const pristine = join(cache, version, "pristine");
    const offline = invoke(["run", "--old", version, "--new", version]);
    expect(offline.exitCode).toBe(1);
    expect(offline.stdout.toString()).toContain("STATE BLOCKED:");
    expect(offline.stdout.toString().trim().split("\n").at(-1)).toBe("NEXT none");
    expect(offline.stderr.toString()).toContain("Pristine cache missing or incomplete");
    expect(existsSync(pristine)).toBe(false);
    const rejected = invoke(survey, `@oh-my-pi/pi-coding-agent@${version}`);
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr.toString()).toContain("npm dist.integrity mismatch for @oh-my-pi/pi-coding-agent");
    expect(rejected.stdout.toString()).toContain("STATE BLOCKED:");
    expect(JSON.parse(readFileSync(join(root, "report.json"), "utf8"))).toMatchObject({
      // The fixture's patch file does not exist, so there is no content to fingerprint; autoport then reports STALE.
      state: "BLOCKED", next: { command: null }, inputs: { versions: [version, version], patch: null },
    });
    rmSync(join(root, "report.json"));
    expect(existsSync(pristine)).toBe(false);
    expect(fetch().stdout.toString()).toContain("fetched and verified (12 packages)");
    expect(fetch().stdout.toString()).toContain("cached (12 packages)");
    const warm = invoke(survey);
    expect(warm.stdout.toString().trim()).toBe(`${version}: cached (12 packages)`);
    expect(warm.stderr.toString()).toContain(join(root, "missing-patch.mjs"));
    expect(warm.exitCode).toBe(1);
    expect(existsSync(join(root, "report.json"))).toBe(false);
    const cached = join(pristine, "node_modules", "@oh-my-pi", "pi-coding-agent");
    writeFileSync(join(cached, "fixture.txt"), "tampered\n");
    writeFileSync(join(cached, "extra.ts"), "register({});");
    expect(fetch().stdout.toString()).toContain("fetched and verified (12 packages)");
    expect(readFileSync(join(cached, "fixture.txt"), "utf8")).toBe("pristine\n");
    expect(existsSync(join(cached, "extra.ts"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
