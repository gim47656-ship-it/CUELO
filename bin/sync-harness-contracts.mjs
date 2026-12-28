#!/usr/bin/env node

// The app and the OMP harness share a few small contracts (the spawn brief reader, the
// blocking-ask rule). The harness tree is copied to ~/.omp/agent and runs apart from the app, so the
// source stays in Tools/OMP_Global_Config/agent/extensions and the app imports a generated copy in
// lib/harness-contracts. App code never imports from Tools/ (eslint.config.mjs enforces that).
//
//   bun bin/sync-harness-contracts.mjs          rewrite the copies
//   bun bin/sync-harness-contracts.mjs --check  exit 1 when a copy differs from its source
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const sourceDir = "Tools/OMP_Global_Config/agent/extensions";
const targetDir = "lib/harness-contracts";
const contracts = ["lib/spawn-brief.mjs", "lib/super-mode.ts", "lib/interpreter-selector.ts", "lib/company-mask.ts", "lib/retired-providers.mjs", "lib/resumed-head.ts", "ask-autoselect-guard.ts"];

function read(path) {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

function copyOf(contract) {
  const source = `${sourceDir}/${contract}`;
  const text = read(source);
  if (text === undefined) throw new Error(`missing contract source: ${source}`);
  // A copy lives in another folder, so a source that reaches for a sibling file would break there.
  const relative = text.match(/\b(?:from|import)\s*\(?\s*["']\.{1,2}\//);
  if (relative) throw new Error(`${source} has a relative import; a contract must be self-contained`);
  return {
    target: `${targetDir}/${contract.split("/").pop()}`,
    text: `// Generated from ${source} by bin/sync-harness-contracts.mjs. Edit the source, then rerun the script.\n${text}`,
  };
}

const check = process.argv.includes("--check");
const stale = [];
for (const { target, text } of contracts.map(copyOf)) {
  if (read(target) === text) continue;
  stale.push(target);
  if (check) continue;
  mkdirSync(join(root, targetDir), { recursive: true });
  writeFileSync(join(root, target), text);
}
if (check && stale.length > 0) {
  process.stderr.write(`out of date: ${stale.join(", ")}\nrun: bun bin/sync-harness-contracts.mjs\n`);
  process.exit(1);
}
if (!check) process.stdout.write(stale.length > 0 ? `updated: ${stale.join(", ")}\n` : "up to date\n");
