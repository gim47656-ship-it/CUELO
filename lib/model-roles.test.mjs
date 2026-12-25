import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import { Settings } from "@oh-my-pi/pi-coding-agent";
import { getKnownRoleIds } from "@oh-my-pi/pi-coding-agent/config/model-roles";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";

import { harnessRoles } from "./harness-roles.ts";
import { listModelRoles, OPTIONAL_HARNESS_ROLES, readConfiguredModelRoleRefs, readDefaultModelRole, writeModelRole } from "./model-roles.ts";

const MODEL = {
  id: "model-a",
  name: "Model A",
  api: "openai-completions",
  provider: "fixture",
  baseUrl: "http://127.0.0.1:9/v1",
  reasoning: true,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 8192,
};
// Model-kind roles draw from the registry; an empty one proves no provider is consulted.
const REGISTRY = { getAvailable: () => [] };
// Settings keeps each profile's agent.db open for the process; Windows cannot remove the
// folder until it is closed, so the fixtures are removed once every test here has run.
const roots = [];
after(() => {
  AgentStorage.close();
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

/** A throwaway profile outside the repository: `agent/config.yml` plus a project folder. */
async function withProfile(configYml, run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cuelo-model-roles-"));
  roots.push(root);
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  const configPath = path.join(agentDir, "config.yml");
  fs.writeFileSync(configPath, configYml);
  const load = () => Settings.loadIsolated({ agentDir, cwd });
  await run({ load, configPath, cwd });
}

const byRole = (rows) => Object.fromEntries(rows.map((row) => [row.role, row]));

test("a default-only profile lists every harness slot once as unset, without writing", async () => {
  await withProfile("modelRoles:\n  default: fixture/model-a\n", async ({ load, configPath }) => {
    const before = fs.readFileSync(configPath);
    const settings = await load();
    // Only observe the synchronous listing: asynchronous SDK setup or unrelated
    // background work must not be attributed to this operation.
    const realFetch = globalThis.fetch;
    let fetches = 0;
    let rows;
    try {
      globalThis.fetch = async () => {
        fetches += 1;
        throw new Error("model roles must not call a provider");
      };
      rows = listModelRoles(settings, [MODEL], REGISTRY);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.equal(fetches, 0);

    const known = getKnownRoleIds(settings).filter((role) => role !== "advisor");
    const added = [...new Set([...harnessRoles(), ...OPTIONAL_HARNESS_ROLES])].filter((role) => !known.includes(role));
    // Existing core roles keep their order and are not duplicated by the harness.
    assert.deepEqual(rows.map((row) => row.role), [...known, ...added]);
    const toolRoles = ["crossReviewOpenAI", "crossReviewAnthropic", "preflightAnthropic", "skim", "draft", "ocr", "judge"];
    // Optional helper and fallback slots are editable too, though install.mjs does not require them.
    for (const role of new Set([...harnessRoles(), ...toolRoles, ...OPTIONAL_HARNESS_ROLES])) {
      const row = byRole(rows)[role];
      assert.ok(row, `${role} must be selectable without first editing config.yml`);
      assert.equal(row.selector, undefined);
      assert.equal(row.resolved, undefined);
      assert.equal(row.warning, undefined);
      assert.equal(row.source, "default");
      assert.equal(row.builtin, role === "judge");
      assert.equal(row.harness, role !== "judge");
      assert.equal(row.hidden, false);
    }
    assert.equal(byRole(rows).default.selector, "fixture/model-a");

    await settings.flush();
    assert.deepEqual(fs.readFileSync(configPath), before, "listing roles never rewrites config.yml");
  });
});

test("assigned and tagged harness slots keep their place and metadata; only the rest are added", async () => {
  const config = [
    "modelRoles:",
    "  default: fixture/model-a",
    "  implOpus: fixture/model-a:high",
    "  implRetired: fixture/gone-model",
    "  draft: agy/gemini-4-neon-high",
    "  agyAccount: a@example.com, b@example.com",
    "  slopJudge: \"\"",
    "modelTags:",
    "  implSonnet:",
    "    name: My Sonnet maker",
    "",
  ].join("\n");
  await withProfile(config, async ({ load, configPath }) => {
    const before = fs.readFileSync(configPath);
    const settings = await load();
    const rows = listModelRoles(settings, [MODEL], REGISTRY);
    const roles = byRole(rows);

    const known = getKnownRoleIds(settings).filter((role) => role !== "advisor");
    const added = [...new Set([...harnessRoles(), ...OPTIONAL_HARNESS_ROLES])].filter((role) => !known.includes(role));
    assert.deepEqual(rows.map((row) => row.role), [...known, ...added]);
    for (const role of [...harnessRoles(), ...OPTIONAL_HARNESS_ROLES]) assert.equal(rows.filter((row) => row.role === role).length, 1);

    assert.equal(roles.implOpus.selector, "fixture/model-a:high");
    assert.equal(roles.implOpus.source, "global");
    assert.deepEqual(roles.implOpus.resolved, { provider: "fixture", modelId: "model-a", name: "Model A", thinkingLevel: "high" });
    // A saved selector the registry cannot resolve stays as written, with a warning.
    assert.equal(roles.implRetired.selector, "fixture/gone-model");
    assert.equal(roles.implRetired.resolved, undefined);
    assert.match(roles.implRetired.warning, /gone-model/);
    assert.equal(roles.implRetired.harness, false);
    assert.equal(roles.implOpus.harness, true);
    // agy subprocess slots and the agy account list are not registry models: kept as written, no warning.
    // An emptied slot (the mirror's slopJudge since 2026-12-18) reads as unset, also without a warning.
    for (const role of ["draft", "agyAccount", "slopJudge"]) {
      assert.equal(roles[role].resolved, undefined);
      assert.equal(roles[role].warning, undefined);
    }
    assert.ok(!roles.slopJudge.selector);
    assert.equal(roles.draft.selector, "agy/gemini-4-neon-high");
    assert.equal(roles.agyAccount.selector, "a@example.com, b@example.com");
    assert.equal(roles.implSonnet.name, "My Sonnet maker");
    assert.equal(roles.implSonnet.selector, undefined);

    await settings.flush();
    assert.deepEqual(fs.readFileSync(configPath), before);
  });
});

test("an explicit save writes only the chosen slot to the chosen scope and reads back once", async () => {
  await withProfile("modelRoles:\n  default: fixture/model-a\n", async ({ load, configPath, cwd }) => {
    const settings = await load();
    writeModelRole(settings, "makerHardCodeOpus", "fixture/model-a:xhigh", "global");
    writeModelRole(settings, "implSonnet", "fixture/model-a", "project");
    await settings.flush();

    const reloaded = await load();
    const rows = listModelRoles(reloaded, [MODEL], REGISTRY);
    const roles = byRole(rows);
    for (const role of harnessRoles()) assert.equal(rows.filter((row) => row.role === role).length, 1);
    assert.equal(roles.makerHardCodeOpus.selector, "fixture/model-a:xhigh");
    assert.equal(roles.makerHardCodeOpus.source, "global");
    assert.equal(roles.implSonnet.selector, "fixture/model-a");
    assert.equal(roles.implSonnet.source, "project");
    assert.equal(roles.default.selector, "fixture/model-a");
    for (const role of ["implOpus", "makerHardUiOpus", "makerHardCodeSonnet"]) {
      assert.equal(roles[role].selector, undefined);
    }

    const global = fs.readFileSync(configPath, "utf8");
    assert.match(global, /makerHardCodeOpus: fixture\/model-a:xhigh/);
    assert.doesNotMatch(global, /implSonnet|implOpus|makerHardUiOpus|makerHardCodeSonnet/);
    const project = fs.readFileSync(path.join(cwd, ".omp", "config.yml"), "utf8");
    assert.match(project, /implSonnet: fixture\/model-a/);
    assert.doesNotMatch(project, /makerHardCodeOpus/);
  });
});

test("recovery refs name only models a registry can hold", async () => {
  await withProfile([
    "modelRoles:",
    "  default: fixture/qwen3:8b:high",
    "  smol: fixture/model-a:auto, other/model-b:low",
    "  task: pi/smol",
    "  slow: \"@smol\"",
    "  slopJudge: agy/gemini-4-neon",
    "  judge: typesafe/jev-latest",
    "  memory: reseller/typesafe/jev-1.14, fixture/model-a",
    "",
  ].join("\n"), async ({ load }) => {
    const refs = readConfiguredModelRoleRefs(await load()).map((ref) => `${ref.provider}/${ref.modelId}`);
    assert.deepEqual(refs.sort(), ["fixture/model-a", "fixture/qwen3:8b", "other/model-b"]);
  });
});

test("a retired judge is shown as a saved assignment, never a working candidate", async () => {
  await withProfile("modelRoles:\n  judge: reseller/jev-1.14\n", async ({ load }) => {
    const judge = { ...MODEL, id: "jev-1.14", provider: "reseller" };
    const roles = listModelRoles(await load(), [MODEL], { getAvailable: () => [MODEL, judge] });
    const saved = byRole(roles).judge;
    assert.equal(saved.selector, "reseller/jev-1.14");
    assert.equal(saved.resolved, undefined);
    assert.ok(saved.warning);
  });
});

test("an :auto default role names the configured model, not an id ending in :auto", async () => {
  await withProfile("modelRoles:\n  default: fixture/model-a:auto\n", async ({ load }) => {
    assert.deepEqual(readDefaultModelRole(await load()), { provider: "fixture", modelId: "model-a" });
  });
});
