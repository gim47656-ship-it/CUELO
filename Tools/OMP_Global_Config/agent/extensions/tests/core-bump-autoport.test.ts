import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../../patches/core-bump-autoport.ts", import.meta.url));
const engine = readFileSync(new URL("../../../patches/apply-core-patch.mjs", import.meta.url), "utf8");
const tail = engine.slice(engine.indexOf("/** All possible targets"));
const old = "1.0.0", next = "1.1.0";
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

type FixtureReport = { auto: number; manual: number; entries: { reason?: string; method?: string }[] };
type FixtureOptions = { file?: string; prepare?: (paths: { output: string; json: string; oldTarget: string }) => void; beforeSnapshot?: string;
  extra?: { file: string; marker: string; anchor: string; patched: string } };
function fixture(base: string, anchor: string, patched: string, theirs: string, check: (run: (expected?: number) => string, report: () => FixtureReport) => void, { file = "src/fixture.ts", prepare, beforeSnapshot, extra }: FixtureOptions = {}) {
  const work = mkdtempSync(join(tmpdir(), "autoport-test-"));
  try {
    const input = join(work, "input.mjs"), output = join(work, "output.mjs"), json = join(work, "out.json"), survey = join(work, "survey.json");
    const marker = patched;
    const patch = `import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const resolveTarget = () => process.env.OMP_CORE_PATCH_TARGET;
${beforeSnapshot ?? ""}
const EDITS = ${JSON.stringify([{ file, marker, anchor, patched }, ...(extra ? [extra] : [])])};
${tail}`;
    put(input, patch);
    for (const [version, text] of [[old, base], [next, theirs]]) {
      const dir = join(work, version, "pristine/node_modules/@oh-my-pi/pi-coding-agent");
      put(join(dir, file), text);
      if (extra && extra.file !== file) put(join(dir, extra.file), extra.marker);
      put(join(dir, "src/registry/agent-registry.ts"), "");
    }
    put(survey, JSON.stringify({ old, new: next, anchors: { issues: theirs.includes(anchor) ? [] : [{ index: 0, identity: marker, oldFile: file, file, status: "anchor-lost", hunks: [{ text: "upstream changed" }] }] } }));
    prepare?.({ output, json, oldTarget: join(work, old, "pristine/node_modules/@oh-my-pi/pi-coding-agent", file) });
    check((expected = 0) => {
      const p = spawnSync(process.execPath, [cli, "--old", old, "--new", next, "--survey", survey, "--patch", input, "--out", output, "--json", json], { encoding: "utf8", env: { ...process.env, CUELO_CORE_CACHE: work, FIXTURE_INPUT: input, FIXTURE_OUTPUT: output, FIXTURE_JSON: json } });
      expect(p.status).toBe(expected);
      expect(readFileSync(input, "utf8")).toBe(patch);
      if (expected) return p.stderr;
      expect(p.stderr).toBe("");
      return readFileSync(output, "utf8");
    }, () => JSON.parse(readFileSync(json, "utf8")));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const base = "// upstream line before the edit\n";
const latest = "// stable discriminator from the new upstream version\n";
const context = "// invariant context that separates the upstream and downstream lines far enough\n";
const before = "return oldValue;\n", after = "return newValue;\n";
const joinWithEdit = (line: string) => line + context + before;

function expectManual(theirs: string, reason: string, upstream = base) {
  const anchor = joinWithEdit(upstream);
  fixture(anchor, anchor, upstream + context + after, theirs, (run, report) => {
    expect(run()).not.toContain("autoport (generated");
    expect(report()).toMatchObject({ auto: 0, manual: 1, entries: [{ status: "manual", reason, hunks: [{ text: "upstream changed" }] }] });
  });
}

test("ports a clean merge with its verbatim delta and deterministic output", () => {
  const anchor = joinWithEdit(base);
  fixture(anchor, anchor, base + context + after, joinWithEdit(latest), (run, report) => {
    const first = run();
    expect(report()).toMatchObject({ auto: 1, manual: 0 });
    expect(first).toContain("// 1.1.0: autoport (generated");
    expect(first).toContain(latest.trim());
    expect(run()).toBe(first);
  });
});

test("an overlapping change with a non-verbatim result remains manual", () => {
  expectManual(latest + context + "return upstreamValue;\n", "conflict");
});

test("a repeated new anchor remains manual", () => {
  const first = joinWithEdit(latest);
  expectManual(first + "// unrelated\n" + context + before, "not unique");
});

test("a clean merge without a stable discriminator remains manual", () => {
  expectManual(joinWithEdit("// b\n"), "no discriminator", "// a\n");
});

const prompt = { file: "src/prompts/tools/fixture.md" };
const handlebars = "{{#if hasPty}}old {{value}}{{else if ready}}ready{{else}}idle{{/if}}{{#unless hidden}}visible{{/unless}}\n";
const jinja = "{% if hasPty %}old {{value}}{% elif ready %}ready{% else %}idle{% endif %}{% if not hidden %}visible{% endif %}\n";

test("ports exact conditional syntax drift without touching interpolation", () => {
  fixture(handlebars, handlebars, handlebars.replace("old", "new"), jinja, (run, report) => {
    run();
    expect(report()).toMatchObject({ auto: 1, manual: 0, entries: [{ method: "template-syntax",
      candidate: { anchor: jinja, patched: jinja.replace("old", "new") } }] });
  }, prompt);
});

test("an unsupported helper introduced by the old patch remains manual", () => {
  for (const helper of ["{{format value}}", '{{format "{"}}']) {
    fixture(handlebars, handlebars, handlebars.replace("old {{value}}", helper), jinja, (run, report) => {
      expect(run()).not.toContain("autoport (generated");
      expect(report()).toMatchObject({ auto: 0, manual: 1, entries: [{ reason: "unsupported template syntax" }] });
    }, prompt);
  }
});

test("a repeated translated anchor remains manual", () => {
  fixture(handlebars, handlebars, handlebars.replace("old", "new"), jinja + jinja, (run, report) => {
    expect(run()).not.toContain("autoport (generated");
    expect(report()).toMatchObject({ auto: 0, manual: 1, entries: [{ reason: "not unique" }] });
  }, prompt);
});

test("upstream prose drift and a pre-existing translated patch remain manual", () => {
  for (const [target, reason] of [
    [jinja.replace("old", "upstream"), "translated anchor missing"],
    [jinja + jinja.replace("old", "new"), "engine rejected"],
  ]) {
    fixture(handlebars, handlebars, handlebars.replace("old", "new"), target, (run, report) => {
      expect(run()).not.toContain("autoport (generated");
      expect(report()).toMatchObject({ auto: 0, manual: 1, entries: [{ reason }] });
    }, prompt);
  }
});

test("a relative path that escapes src/prompts does not get template proposals", () => {
  fixture(handlebars, handlebars, handlebars.replace("old", "new"), jinja, (run, report) => {
    expect(run()).not.toContain("autoport (generated");
    expect(report()).toMatchObject({ auto: 0, manual: 1, entries: [{ reason: "conflict" }] });
  }, { file: "src/prompts/../other/fixture.md" });
});

test("only a failed round-trip on a touched file rejects the proposal", () => {
  const marker = "marker from an unchanged but non-revertible entry\n";
  const extra = { marker, anchor: "old extra edit", patched: "full extra edit body" };
  for (const [file, auto] of [["src/other.ts", 1], [prompt.file, 0]] as const) {
    const context = auto ? "" : marker;
    fixture(handlebars + context, handlebars, handlebars.replace("old", "new"), jinja + context, (run, report) => {
      run();
      expect(report()).toMatchObject({ auto, manual: 1 - auto,
        entries: [auto ? { method: "template-syntax" } : { reason: "engine rejected" }] });
    }, { ...prompt, extra: { ...extra, file } });
  }
});

test("accepts a catalog no-op only when the source line number changes", () => {
  const previous = '{"source":"classes/anthropic.kdl:248","class":"anthropic","family":"opus"}';
  const moved = previous.replace("248", "252");
  fixture(previous, previous, previous, moved, (run, report) => {
    run();
    expect(report()).toMatchObject({ auto: 1, manual: 0, entries: [{ method: "catalog-source-line-move" }] });
  }, { file: "../pi-catalog/src/compat/rules.json" });
});

test("accepts a minified rename only if the call still binds to the advisor filter", () => {
  const script = (id: string, shadow = "") => {
    const gate = `if(!c.endsWith(".jsonl")||a.includes(".bak")||!r.includeAdvisors&&${id}(c))continue`;
    return { gate, text: `function ${id}(e){return e==="__advisor.jsonl"||e.startsWith("__advisor.")&&e.endsWith(".jsonl")}function scan(){${shadow}for(const c of list){${gate}}}` };
  };
  const previous = script("xee"), renamed = script("ate"), shadowed = script("ate", "const ate = () => false;");
  const reassigned = script("ate", "ate = () => false;");
  const destructured = script("ate", "({ate} = {ate: () => false});");
  for (const [target, auto] of [[renamed, 1], [shadowed, 0], [reassigned, 0], [destructured, 0]] as const) {
    fixture(previous.text, previous.gate, previous.gate, target.text, (run, report) => {
      run();
      expect(report()).toMatchObject({ auto, manual: 1 - auto, entries: [auto ? { method: "minified-advisor-identifier" } : { reason: "conflict" }] });
    }, { file: "dist/cli.js" });
  }
});

test("does not overwrite a protected input relinked during generation", () => {
  fixture(before, before, after, before, run => {
    expect(run(1)).toContain("aliases a protected path");
  }, { beforeSnapshot: `import { linkSync } from "node:fs";
if (!existsSync(process.env.FIXTURE_OUTPUT)) linkSync(process.env.FIXTURE_INPUT, process.env.FIXTURE_OUTPUT);` });
});

test("rejects a dangling report link that points to the patch output", () => {
  fixture(before, before, after, before, run => {
    expect(run(1)).toContain("Output is a symbolic link");
  }, { prepare: ({ output, json }) => symlinkSync(output, json) });
});

test("an empty survey cannot hide a missing old target", () => {
  fixture(before, before, after, before, run => {
    expect(run(1)).toContain("does not resolve on the old pristine tree");
  }, { prepare: ({ oldTarget }) => unlinkSync(oldTarget) });
});

test("preserves private report permissions when replacing an existing report", () => {
  let reportPath = "";
  fixture(before, before, after, before, run => {
    run();
    expect(statSync(reportPath).mode & 0o777).toBe(0o600);
  }, { prepare: ({ json }) => { reportPath = json; writeFileSync(json, "private", { mode: 0o600 }); } });
});

test("a late report alias fails before the patch is published", () => {
  let patchPath = "";
  fixture(before, before, after, before, run => {
    expect(run(1)).toContain("Output is a symbolic link");
    expect(existsSync(patchPath)).toBe(false);
  }, {
    prepare: ({ output }) => { patchPath = output; },
    beforeSnapshot: `import { symlinkSync } from "node:fs";
if (!existsSync(process.env.FIXTURE_JSON)) symlinkSync(process.env.FIXTURE_INPUT, process.env.FIXTURE_JSON);`,
  });
});
