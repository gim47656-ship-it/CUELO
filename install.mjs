#!/usr/bin/env node
// CUELO public installer. Run it explicitly; no npm lifecycle script calls it.
//
//   node install.mjs [setup] [--home <dir>] [--model <provider/model>] [--role <name>=<provider/model[:effort]>]...
//   node install.mjs start [--home <dir>] [--port-base <n>]
//   node install.mjs health [--port-base <n>]
//   node install.mjs harness-diff [--home <dir>] [--json]
//   node install.mjs harness-update [--home <dir>] [--dry-run] [--json]
//
// setup: in a source checkout installs dependencies, builds, applies and checks
// the SDK patches (same steps as ci.yml and bin/prepare-runtime.js); in an
// installed npm package it only checks the prepared runtime. Then it copies the
// public harness into the omp profile without replacing anything already there.
// start: runs the app in the foreground. Usage, side chat and the subagent archive are served by the
// same process.
// health: asks the app whether it answers, without calling a provider.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import crypto from "node:crypto";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(ROOT, "package.json"));

/**
 * Model slots used by the public harness; `--model` sets omp's core `default` separately.
 * The list lives in the shipped harness policy, which `lib/harness-roles.ts` reads too, so the
 * installer and the app's Model roles panel offer the same slots. Plain JSON: the installer runs
 * before dependencies exist.
 */
let harnessRoleList;
/** Read on first use, so commands that take no role (harness-update, sync) do not need the policy file. */
export function harnessRoles() {
  harnessRoleList ??= JSON.parse(
    fs.readFileSync(path.join(ROOT, "Tools/OMP_Global_Config/agent/rules/harness-policy.json"), "utf8"),
  ).harnessModelRoles;
  return harnessRoleList;
}
const SELECTOR = /^[^/\s:]+\/[^\s:]+(?::[a-z]+)?$/;

// The public harness is exactly what package.json `files` ships under this folder, so a
// source checkout and an installed package copy the same set. Personal config, models and
// skills are not listed there.
const HARNESS_PREFIX = "Tools/OMP_Global_Config/agent/";

export const SERVICES = [
  // The app answers its own maintenance status without a session or a provider.
  { name: "web", env: "PORT", port: 30141, method: "GET", path: "/api/update-maintenance", expect: 200 },
];

const MAX_PORT_BASE = 65535 - (SERVICES.length - 1);

function parsePort(value, max) {
  if (typeof value !== "string" || !/^\d{1,5}$/.test(value.trim())) return null;
  const port = Number(value.trim());
  return port >= 1 && port <= max ? port : null;
}

/**
 * The ports of one CUELO set. `--port-base n` puts the app on n; without it the app keeps `PORT`
 * or its default. Nothing is probed or guessed.
 */
export function servicePorts(portBase = null, env = process.env) {
  return SERVICES.map((service, index) => ({
    ...service,
    port: portBase !== null ? portBase + index : parsePort(env[service.env], 65535) ?? service.port,
  }));
}

/** The variables that point the app at its port. */
export function portEnv(services) {
  return Object.fromEntries(services.map((service) => [service.env, String(service.port)]));
}

class UsageError extends Error {}

export function parseArgs(argv) {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith("--") ? args.shift() : "setup";
  if (!["setup", "start", "health", "harness-diff", "harness-update"].includes(command)) throw new UsageError(`unknown command: ${command}`);
  const options = { command, home: null, roles: {}, portBase: null, hostname: "127.0.0.1", json: false, dryRun: false };
  while (args.length > 0) {
    const flag = args.shift();
    if (flag === "--json" && command.startsWith("harness-")) {
      options.json = true;
      continue;
    }
    if (flag === "--dry-run" && command === "harness-update") {
      options.dryRun = true;
      continue;
    }
    const value = args.shift();
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${flag} needs a value`);
    if (flag === "--home" && command !== "health") {
      options.home = path.resolve(value);
    } else if (flag === "--hostname" && command === "start") {
      options.hostname = value;
    } else if (flag === "--port-base" && (command === "start" || command === "health")) {
      options.portBase = parsePort(value, MAX_PORT_BASE);
      if (options.portBase === null) throw new UsageError(`--port-base takes a number from 1 to ${MAX_PORT_BASE}`);
    } else if (flag === "--model" && command === "setup") {
      options.roles.default = value;
    } else if (flag === "--role" && command === "setup") {
      const at = value.indexOf("=");
      const name = value.slice(0, at);
      if (at <= 0 || !harnessRoles().includes(name)) {
        throw new UsageError(`--role takes <name>=<provider/model>, name one of ${harnessRoles().join(", ")}`);
      }
      options.roles[name] = value.slice(at + 1);
    } else {
      throw new UsageError(`unknown option for ${command}: ${flag}`);
    }
  }
  for (const [name, selector] of Object.entries(options.roles)) {
    if (!SELECTOR.test(selector)) throw new UsageError(`${name}: "${selector}" is not <provider>/<model>[:effort]`);
  }
  return options;
}

/**
 * The omp profile a command targets. `--home` points the whole process tree at
 * another home, so the SDK, the app and this installer read the same profile.
 */
export function resolveProfile(home, env = process.env) {
  if (home) {
    const agentDir = path.join(home, ".omp", "agent");
    return {
      agentDir,
      env: {
        ...env, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agentDir,
        CUELO_EXTERNAL_UPDATE_ROOT: path.join(home, ".omp", "external-update"),
      },
    };
  }
  return { agentDir: env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".omp", "agent"), env: { ...env } };
}

/** The harness entries (files or folders, relative to the agent folder) named by package.json `files`. */
export function harnessEntries(packageFiles) {
  return packageFiles.filter((entry) => typeof entry === "string" && entry.startsWith(HARNESS_PREFIX))
    .map((entry) => entry.slice(HARNESS_PREFIX.length));
}

/** Every distributed harness file as a forward-slash path relative to the agent folder, in walk order. */
export function listHarnessFiles(sourceDir, entries) {
  const files = [];
  const walk = (rel) => {
    const name = path.basename(rel);
    // Same exclusions as the `!…/**/tests` and `!…/**/*.test.*` entries of `files`; npm
    // never packs a nested node_modules either.
    if (name === "tests" || name === "node_modules" || /\.test\./.test(name)) return;
    const source = path.join(sourceDir, rel);
    if (fs.statSync(source).isDirectory()) {
      for (const child of fs.readdirSync(source)) walk(path.join(rel, child));
      return;
    }
    files.push(rel.split(path.sep).join("/"));
  };
  for (const entry of entries) walk(entry);
  return files;
}

/** Copies the public harness file by file; an existing profile file is always kept as it is. */
export function copyHarness(sourceDir, agentDir, entries) {
  const report = { created: [], kept: [] };
  for (const rel of listHarnessFiles(sourceDir, entries)) {
    const target = path.join(agentDir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.copyFileSync(path.join(sourceDir, ...rel.split("/")), target, fs.constants.COPYFILE_EXCL);
      report.created.push(rel);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      report.kept.push(rel);
    }
  }
  return report;
}

export const HARNESS_MANIFEST = ".cuelo-harness-installed.json";
const HARNESS_BACKUP_DIR = ".cuelo-harness-backup";
const SHA256 = /^[0-9a-f]{64}$/;

function hashBytes(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function fileHash(file) {
  return hashBytes(fs.readFileSync(file));
}

/**
 * What setup / harness-update installed: relative path -> sha256 of the bytes it copied, or null for a
 * file that already existed and so is not ours to update. Absent file = nothing recorded; an unreadable
 * one throws, because treating it as empty and rewriting it would destroy what it said.
 */
export function readHarnessManifest(agentDir) {
  const file = path.join(agentDir, HARNESS_MANIFEST);
  if (!fs.existsSync(file)) return { cuelo: null, files: Object.create(null) };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file} is not readable (${error.message}). Delete it to treat every harness file as untracked.`);
  }
  const files = Object.create(null);
  for (const [rel, hash] of Object.entries(parsed?.files ?? {})) files[rel] = typeof hash === "string" && SHA256.test(hash) ? hash : null;
  return { cuelo: typeof parsed?.cuelo === "string" ? parsed.cuelo : null, files };
}

export function writeHarnessManifest(agentDir, files, version) {
  fs.mkdirSync(agentDir, { recursive: true });
  const file = path.join(agentDir, HARNESS_MANIFEST);
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ version: 1, cuelo: version, files: sorted }, null, 2)}\n`);
  fs.renameSync(temp, file);
}

/**
 * Records a setup run: files copied now get their hash, files that were already there stay as they were
 * recorded (or null). An existing record that cannot be read is left exactly as it is and nothing is
 * recorded (the returned `skipped` says why); setup prints that as a warning and carries on.
 */
export function recordHarnessInstall(agentDir, report, version) {
  let previous;
  try {
    previous = readHarnessManifest(agentDir).files;
  } catch (error) {
    return { skipped: error.message };
  }
  const files = Object.create(null);
  for (const rel of report.kept) files[rel] = previous[rel] ?? null;
  for (const rel of report.created) files[rel] = fileHash(path.join(agentDir, ...rel.split("/")));
  // A file the distribution dropped keeps its record, so a setup re-run does not forget it before harness-update retires it.
  for (const [rel, hash] of Object.entries(previous)) if (hash !== null && !Object.hasOwn(files, rel) && isPlainProfilePath(rel)) files[rel] = hash;
  writeHarnessManifest(agentDir, files, version);
  return { skipped: null };
}

/** False when a folder between the profile and the file is a link or not a folder; a path that does not exist yet is fine. */
function isProfilePathSafe(agentDir, rel) {
  let dir;
  try {
    dir = fs.realpathSync(agentDir);
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
  for (const part of rel.split("/").slice(0, -1)) {
    dir = path.join(dir, part);
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return true;
    if (!stat.isDirectory()) return false;
  }
  return true;
}

/** Creates a file that must not exist yet with the final permission bits set before any byte is written; a partial file this call made is removed again. */
function writeNewFile(file, bytes, mode) {
  const fd = fs.openSync(file, "wx", mode);
  try {
    fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, bytes);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
    throw error;
  }
  fs.closeSync(fd);
}

/** A record path is only acted on when it is a plain relative path inside the profile that is not CUELO's own bookkeeping. */
function isPlainProfilePath(rel) {
  const parts = rel.split("/");
  if (parts.some((part) => part === "" || part === "." || part === ".." || /[\\\0]/.test(part)) || /^[A-Za-z]:/.test(parts[0])) return false;
  return rel !== HARNESS_MANIFEST && parts[0] !== HARNESS_BACKUP_DIR;
}

/**
 * Files CUELO installed (a recorded hash) that the distribution no longer ships, with what to do about each:
 *   retired        still the bytes we installed: backed up and removed
 *   user-modified  differs from the bytes we installed: left in place
 *   untracked      not a plain file, or behind a link: left in place
 *   gone           already absent: only the record goes
 *   held           unmodified, but a kept (user-modified or untracked) file still needs it: it sits in the same module
 *                  folder (extensions/<name>/...), or a kept code file imports it, directly or through another held
 *                  file. Left in place (set by diffHarness, re-checked by updateHarness)
 *   guarded        the distribution looks empty, so nothing is judged retired and the record stays
 * A file with no record, or a null one (it was there before CUELO), is never listed.
 */
function findRetired(agentDir, manifest, distributed) {
  // Compared without case: on a case-insensitive profile a differently spelled distributed name is the same file.
  const shipped = new Set([...distributed].map((rel) => rel.toLowerCase()));
  const candidates = Object.entries(manifest.files)
    .filter(([rel, hash]) => hash !== null && !shipped.has(rel.toLowerCase()) && isPlainProfilePath(rel))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const empty = distributed.size === 0;
  const retired = candidates.map(([rel, recorded]) => {
    if (empty) return { path: rel, status: "guarded", recorded };
    if (!isProfilePathSafe(agentDir, rel)) return { path: rel, status: "untracked", recorded };
    const stat = fs.lstatSync(path.join(agentDir, ...rel.split("/")), { throwIfNoEntry: false });
    if (!stat) return { path: rel, status: "gone", recorded };
    if (!stat.isFile()) return { path: rel, status: "untracked", recorded };
    return { path: rel, status: fileHash(path.join(agentDir, ...rel.split("/"))) === recorded ? "retired" : "user-modified", recorded };
  });
  return { retired, retiredSkipped: empty && candidates.length > 0 ? "the distribution lists no harness files, so nothing was judged retired" : null };
}

const HARNESS_STATES = ["identical", "missing", "update-available", "user-modified", "untracked"];

/**
 * Compares the profile with the distributed harness and the install record.
 *   missing           not in the profile: would be added
 *   identical         same bytes as the distribution
 *   update-available  still the bytes we installed, the distribution has changed
 *   user-modified     differs from the bytes we installed
 *   untracked         exists with no install record (or is not a plain file): never updated
 */
export function diffHarness(sourceDir, agentDir, entries) {
  const manifest = readHarnessManifest(agentDir);
  const files = listHarnessFiles(sourceDir, entries).sort().map((rel) => {
    const target = path.join(agentDir, ...rel.split("/"));
    const distHash = fileHash(path.join(sourceDir, ...rel.split("/")));
    const recorded = manifest.files[rel] ?? null;
    // The user's own arrangement (a linked folder or file, a folder in place of a file) is never written through:
    // a write could land outside the profile.
    if (!isProfilePathSafe(agentDir, rel)) return { path: rel, status: "untracked", distHash, profileHash: null, recorded };
    const stat = fs.lstatSync(target, { throwIfNoEntry: false });
    if (!stat) return { path: rel, status: "missing", distHash, profileHash: null, recorded };
    if (!stat.isFile()) return { path: rel, status: "untracked", distHash, profileHash: null, recorded };
    const profileHash = fileHash(target);
    const status = profileHash === distHash ? "identical"
      : recorded === null ? "untracked"
      : profileHash === recorded ? "update-available" : "user-modified";
    return { path: rel, status, distHash, profileHash, recorded };
  });
  const counts = Object.fromEntries(HARNESS_STATES.map((state) => [state, files.filter((file) => file.status === state).length]));
  const found = findRetired(agentDir, manifest, new Set(files.map((file) => file.path)));
  const kept = [...files, ...found.retired].filter((file) => file.status === "user-modified" || file.status === "untracked").map((file) => file.path);
  const held = heldRetired(agentDir, kept, found.retired.filter((file) => file.status === "retired").map((file) => file.path));
  const retired = found.retired.map((file) => (held.has(file.path) ? { ...file, status: "held" } : file));
  return { installedVersion: manifest.cuelo, manifest, files, counts, retired, retiredSkipped: found.retiredSkipped };
}

const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
// Whitespace, parentheses and comments may sit between the keyword and the specifier: `import(/* lazy */ "./x")`,
// `import // lazy` + newline + `("./x.js")`. The text is not parsed: an import inside a comment or a string counts as
// live, and every file a specifier may name counts, even one a resolver would shadow. Holding a file that is not
// needed is the safe mistake; deleting one that is needed is not.
const RELATIVE_IMPORT = /(?:\bfrom|\bimport|\brequire)(?:\s|\(|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*(?:\r?\n|$))*["'](\.{1,2}\/[^"']+)["']/g;
// Folders of helpers shared by every extension: a kept file here holds only what it imports, not its neighbours.
const SHARED_FOLDERS = ["extensions/lib", "extensions/tests"];
// TypeScript ESM writes the emitted name: `./x.js` names x.ts on disk.
const TS_SOURCE_FOR = { ".js": [".ts", ".tsx"], ".jsx": [".tsx"], ".mjs": [".mts"], ".cjs": [".cts"] };

/** The profile paths a relative specifier written in `rel` may name. */
function importTargets(rel, specifier) {
  const base = path.posix.join(path.posix.dirname(rel), specifier);
  const ext = path.posix.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  return [
    base,
    ...[".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"].map((suffix) => base + suffix),
    ...(TS_SOURCE_FOR[ext] ?? []).map((suffix) => stem + suffix),
    ...["ts", "tsx", "js", "mjs"].map((suffix) => `${base}/index.${suffix}`),
  ];
}

/** The plain profile file at `rel`, or undefined: a link, a special file, or a name the system cannot look up. */
function plainProfileFile(agentDir, rel) {
  if (!isPlainProfilePath(rel) || !isProfilePathSafe(agentDir, rel)) return undefined;
  const file = path.join(agentDir, ...rel.split("/"));
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    return stat?.isFile() ? { file, stat } : undefined;
  } catch {
    // A candidate name too long for the file system (ENAMETOOLONG) or otherwise unreadable is no file.
    return undefined;
  }
}

/** The text of a plain profile file, or null: a link or a special file (a FIFO would block the read) is never followed. */
function readPlainProfileFile(agentDir, rel) {
  const found = plainProfileFile(agentDir, rel);
  if (!found) return null;
  let fd;
  try {
    fd = fs.openSync(found.file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }
  try {
    // The opened file must be the one the lstat saw: where O_NOFOLLOW does not exist, a link swapped in between is
    // followed by the open and shows up here as another file.
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== found.stat.dev || opened.ino !== found.stat.ino) return null;
    return fs.readFileSync(fd, "utf8");
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The retired `candidates` a kept profile file may still need, since a kept file is not updated. A folder below the
 * top level (extensions/<name>/) is one module: while any file in it is kept, its retired files stay; the shared
 * helper folders are not modules. A kept plain code file holds what its live imports resolve to, through any profile
 * file in between (a retired one, or an installed one left as it is), and a held file holds what it imports.
 */
function heldRetired(agentDir, kept, candidates) {
  const wanted = new Set(candidates);
  const held = new Set();
  if (wanted.size === 0) return held;
  const isModule = (dir) => dir.split("/").length >= 2 && !SHARED_FOLDERS.some((shared) => dir === shared || dir.startsWith(`${shared}/`));
  const keptModules = new Set(kept.map((rel) => path.posix.dirname(rel)).filter(isModule));
  for (const rel of wanted) if (keptModules.has(path.posix.dirname(rel))) held.add(rel);
  const queue = [...kept, ...held];
  const scanned = new Set();
  while (queue.length > 0) {
    const rel = queue.pop();
    if (scanned.has(rel) || !CODE_FILE.test(rel)) continue;
    scanned.add(rel);
    const text = readPlainProfileFile(agentDir, rel);
    if (text === null) continue;
    for (const [, specifier] of text.matchAll(RELATIVE_IMPORT)) {
      for (const option of importTargets(rel, specifier)) {
        if (wanted.has(option)) held.add(option);
        // A chain through an unchanged installed file still reaches what it needs; a name with no file reads as null.
        if (!scanned.has(option)) queue.push(option);
      }
    }
  }
  return held;
}

/**
 * Brings the profile up to the distribution for the two safe states only: `update-available` files are
 * backed up and overwritten, `missing` files are added. Everything else, config.yml included, is not touched.
 * The plan comes from `diffHarness`, but a profile file can change between that read and the write, so each
 * write re-checks first: an overwrite happens only if the bytes read right now still hash to the recorded
 * installed hash (the backup is made from those same bytes), and an addition never replaces a file that
 * appeared meanwhile. A file that fails its re-check is reported as user-modified / untracked instead.
 * A throw part-way (disk full, a permission) puts back every file this run wrote before it rethrows, and the
 * record is left as it was, so the profile never ends up half old and half new with a record matching neither.
 * Files CUELO installed that the distribution no longer ships (`retired`) are removed the same way: only while their
 * bytes still hash to the recorded installed hash, after a backup, and never when the distribution lists nothing.
 */
export function updateHarness(sourceDir, agentDir, entries, version, { dryRun = false, now = new Date() } = {}) {
  const diff = diffHarness(sourceDir, agentDir, entries);
  const planned = (status) => diff.files.filter((file) => file.status === status);
  const skipped = {
    "user-modified": planned("user-modified").map((file) => file.path),
    untracked: planned("untracked").map((file) => file.path),
    "backup-unsafe": [],
    held: retiredBy("held").map((file) => file.path),
  };
  function retiredBy(...statuses) {
    return diff.retired.filter((file) => statuses.includes(file.status));
  }
  skipped["user-modified"].push(...retiredBy("user-modified").map((file) => file.path));
  skipped.untracked.push(...retiredBy("untracked").map((file) => file.path));
  // Records of retired files that stay in the profile are kept; a removed or already absent file's record goes.
  const keepRecord = new Set(retiredBy("user-modified", "untracked", "guarded", "held").map((file) => file.path));
  const removed = [];
  const backupStamp = now.toISOString().replace(/[:.]/g, "-");
  let backupDir = null;
  const updated = [];
  const added = [];
  if (dryRun) {
    updated.push(...planned("update-available").map((file) => file.path));
    added.push(...planned("missing").map((file) => file.path));
    for (const file of retiredBy("retired")) {
      const backup = path.join(agentDir, HARNESS_BACKUP_DIR, backupStamp, ...file.path.split("/"));
      if (isProfilePathSafe(agentDir, `${HARNESS_BACKUP_DIR}/${backupStamp}/${file.path}`) && !fs.lstatSync(backup, { throwIfNoEntry: false })) removed.push(file.path);
      else skipped["backup-unsafe"].push(file.path);
    }
  } else {
    const undo = [];
    try {
      // Overwrites and additions run first, so a file found user-modified only at its re-check is known before any
      // retired file it may still import is removed.
      for (const file of planned("update-available")) {
        const target = path.join(agentDir, ...file.path.split("/"));
        let current = null;
        if (isProfilePathSafe(agentDir, file.path) && fs.lstatSync(target, { throwIfNoEntry: false })?.isFile()) current = fs.readFileSync(target);
        if (current === null) skipped.untracked.push(file.path);
        else if (hashBytes(current) !== file.recorded) skipped["user-modified"].push(file.path);
        else if (!isProfilePathSafe(agentDir, `${HARNESS_BACKUP_DIR}/${backupStamp}/${file.path}`)) skipped["backup-unsafe"].push(file.path);
        else {
          backupDir ??= path.join(agentDir, HARNESS_BACKUP_DIR, backupStamp);
          const backup = path.join(backupDir, ...file.path.split("/"));
          fs.mkdirSync(path.dirname(backup), { recursive: true });
          fs.writeFileSync(backup, current, { flag: "wx" });
          const entry = { rel: file.path, target, backup, done: false };
          undo.push(entry);
          fs.copyFileSync(path.join(sourceDir, ...file.path.split("/")), target);
          entry.done = true;
          updated.push(file.path);
        }
      }
      for (const file of planned("missing")) {
        const target = path.join(agentDir, ...file.path.split("/"));
        if (!isProfilePathSafe(agentDir, file.path)) {
          skipped.untracked.push(file.path);
          continue;
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        try {
          fs.copyFileSync(path.join(sourceDir, ...file.path.split("/")), target, fs.constants.COPYFILE_EXCL);
          undo.push({ rel: file.path, target, backup: null, done: true });
          added.push(file.path);
        } catch (error) {
          // Anything but EEXIST failed after the exclusive create, so a partial file there is this run's.
          if (error.code !== "EEXIST") {
            undo.push({ rel: file.path, target, backup: null, done: false });
            throw error;
          }
          skipped.untracked.push(file.path);
        }
      }
      // Every retired file is re-checked before any is removed: one found changed or replaced now is kept, and so is
      // anything it imports. Only then is it known which retired files no kept file needs.
      const removable = [];
      for (const file of retiredBy("retired")) {
        const target = path.join(agentDir, ...file.path.split("/"));
        const safe = isProfilePathSafe(agentDir, file.path);
        const stat = safe ? fs.lstatSync(target, { throwIfNoEntry: false }) : null;
        if (safe && !stat) continue;
        const current = stat?.isFile() ? fs.readFileSync(target) : null;
        if (current === null) skipped.untracked.push(file.path);
        else if (hashBytes(current) !== file.recorded) skipped["user-modified"].push(file.path);
        else if (!isProfilePathSafe(agentDir, `${HARNESS_BACKUP_DIR}/${backupStamp}/${file.path}`)) skipped["backup-unsafe"].push(file.path);
        else {
          removable.push({ file, target, stat, current });
          continue;
        }
        keepRecord.add(file.path);
      }
      // Every file left as it was, as it reads now, may still need a retired file: such a file stays.
      const heldNow = heldRetired(agentDir, [...skipped["user-modified"], ...skipped.untracked, ...skipped["backup-unsafe"]], removable.map(({ file }) => file.path));
      // The file as it is right now, if it is still a plain file in a safe folder holding exactly `bytes`.
      const unchanged = (file, target, bytes) => {
        const now = isProfilePathSafe(agentDir, file.path) ? fs.lstatSync(target, { throwIfNoEntry: false }) : undefined;
        return now?.isFile() && fs.readFileSync(target).equals(bytes) ? now : null;
      };
      // Back up every file that is going and re-check them all before the first removal, so one saved meanwhile is
      // kept together with the retired files it imports.
      const backedUp = [];
      const keptLate = [];
      for (const entry of removable) {
        const { file, stat, current } = entry;
        if (heldNow.has(file.path)) {
          skipped.held.push(file.path);
          keepRecord.add(file.path);
          continue;
        }
        // The backup folder is checked again right before this file's backup: an earlier backup may have been followed
        // by a link appearing in a folder this one still has to create.
        if (!isProfilePathSafe(agentDir, `${HARNESS_BACKUP_DIR}/${backupStamp}/${file.path}`)) {
          skipped["backup-unsafe"].push(file.path);
          keepRecord.add(file.path);
          keptLate.push(file.path);
          continue;
        }
        backupDir ??= path.join(agentDir, HARNESS_BACKUP_DIR, backupStamp);
        const backup = path.join(backupDir, ...file.path.split("/"));
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        writeNewFile(backup, current, stat.mode & 0o7777);
        backedUp.push({ ...entry, backup });
      }
      const saved = backedUp.filter(({ file, target, current }) => !unchanged(file, target, current)).map(({ file }) => file.path);
      const heldLate = heldRetired(agentDir, [...saved, ...keptLate], backedUp.map(({ file }) => file.path).filter((rel) => !saved.includes(rel)));
      for (const { file, target, current, backup } of backedUp) {
        if (heldLate.has(file.path)) {
          fs.rmSync(backup);
          skipped.held.push(file.path);
          keepRecord.add(file.path);
          continue;
        }
        // Same re-check as an overwrite, right before the removal: only a finished removal can be rolled back.
        const now = saved.includes(file.path) ? null : unchanged(file, target, current);
        if (!now) {
          skipped["user-modified"].push(file.path);
          keepRecord.add(file.path);
        } else {
          fs.rmSync(target);
          undo.push({ rel: file.path, target, backup, done: false, removed: true, bytes: current, mode: now.mode & 0o7777 });
          removed.push(file.path);
        }
      }
      // Records follow what is on disk now: written files and identical tracked files carry the distributed
      // hash, every other file keeps the record it had.
      const written = new Set([...updated, ...added]);
      const files = Object.create(null);
      for (const file of diff.files) {
        const tracked = file.status === "identical" && file.recorded !== null;
        files[file.path] = written.has(file.path) || tracked ? file.distHash : file.recorded;
      }
      for (const file of diff.retired) if (keepRecord.has(file.path)) files[file.path] = file.recorded;
      writeHarnessManifest(agentDir, files, version);
    } catch (error) {
      // Only bytes this run wrote are undone, in a regular unlinked profile file: exactly the distributed bytes for a
      // finished copy, or a cut-short start of them for the copy that failed. A file the user changed or replaced
      // meanwhile is left and named in the error.
      const left = [];
      for (const { rel, target, backup, done, removed: wasRemoved, bytes: removedBytes, mode } of undo.reverse()) {
        try {
          // A removed file comes back, from the bytes that were removed, only if nothing took its place meanwhile.
          if (wasRemoved) {
            const safeNow = isProfilePathSafe(agentDir, rel);
            const present = safeNow ? fs.lstatSync(target, { throwIfNoEntry: false }) : undefined;
            if (safeNow && !present) writeNewFile(target, removedBytes, mode);
            else left.push(rel);
            continue;
          }
          const safe = isProfilePathSafe(agentDir, rel);
          const stat = safe ? fs.lstatSync(target, { throwIfNoEntry: false }) : undefined;
          // Gone meanwhile: an addition needs nothing; an overwritten file the user removed stays removed.
          if (safe && !stat) {
            if (backup) left.push(rel);
            continue;
          }
          const bytes = stat?.isFile() ? fs.readFileSync(target) : null;
          const dist = fs.readFileSync(path.join(sourceDir, ...rel.split("/")));
          if (bytes !== null && backup && bytes.equals(fs.readFileSync(backup))) continue;
          const ours = bytes !== null && (done ? bytes.equals(dist) : bytes.length <= dist.length && dist.subarray(0, bytes.length).equals(bytes));
          if (!ours) left.push(rel);
          else if (backup) fs.copyFileSync(backup, target);
          else fs.rmSync(target);
        } catch {
          left.push(rel);
        }
      }
      if (left.length > 0) error.message += ` (not put back: ${left.join(", ")}; the previous versions are under ${backupDir})`;
      throw error;
    }
  }
  return { dryRun, updated, added, removed, skipped, backupDir, retiredSkipped: diff.retiredSkipped, identical: diff.counts.identical };
}

function packageInfo() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
}

function harnessSource() {
  return {
    sourceDir: path.join(ROOT, "Tools", "OMP_Global_Config", "agent"),
    entries: harnessEntries(packageInfo().files ?? []),
  };
}

function printList(label, files) {
  if (files.length === 0) return;
  console.log(`${label} (${files.length}):`);
  for (const file of files) console.log(`  ${file}`);
}

function harnessDiff(options) {
  const { agentDir } = resolveProfile(options.home);
  const { sourceDir, entries } = harnessSource();
  const diff = diffHarness(sourceDir, agentDir, entries);
  if (options.json) {
    const files = diff.files.map(({ path: file, status }) => ({ path: file, status }));
    const retired = diff.retired.map(({ path: file, status }) => ({ path: file, status }));
    const counts = { ...diff.counts, retired: retired.filter((file) => file.status === "retired").length };
    console.log(JSON.stringify({ agentDir, cuelo: packageInfo().version, installedVersion: diff.installedVersion, counts, files, retired, retiredSkipped: diff.retiredSkipped }, null, 2));
    return;
  }
  const by = (state) => diff.files.filter((file) => file.status === state).map((file) => file.path);
  console.log(`Harness in ${agentDir} against CUELO ${packageInfo().version} (installed by CUELO ${diff.installedVersion ?? "unknown"}):`);
  printList("update-available: unmodified, a newer version is distributed; `harness-update` replaces it", by("update-available"));
  printList("missing: not in the profile; `harness-update` adds it", by("missing"));
  printList("user-modified: differs from what was installed; never changed automatically", by("user-modified"));
  printList("untracked: exists with no install record; never changed automatically", by("untracked"));
  printList("retired: installed by CUELO, no longer distributed, unmodified; `harness-update` backs it up and removes it", diff.retired.filter((file) => file.status === "retired").map((file) => file.path));
  printList("retired and user-modified: no longer distributed, but differs from what was installed; never removed automatically", diff.retired.filter((file) => file.status === "user-modified").map((file) => file.path));
  printList("retired but held: no longer distributed and unmodified, but a user-modified file beside it is kept and may still import it", diff.retired.filter((file) => file.status === "held").map((file) => file.path));
  if (diff.retiredSkipped) console.log(`Retired files not checked: ${diff.retiredSkipped}.`);
  console.log(`${diff.counts.identical} files identical to the distribution.`);
}

function harnessUpdate(options) {
  const { agentDir } = resolveProfile(options.home);
  const { sourceDir, entries } = harnessSource();
  const result = updateHarness(sourceDir, agentDir, entries, packageInfo().version, { dryRun: options.dryRun });
  if (options.json) {
    console.log(JSON.stringify({ agentDir, ...result }, null, 2));
    return;
  }
  const prefix = result.dryRun ? "Would be " : "";
  printList(`${prefix}updated`, result.updated);
  printList(`${prefix}added`, result.added);
  printList(`${prefix}removed (installed by CUELO, no longer distributed)`, result.removed);
  if (result.retiredSkipped) console.log(`Retired files not removed: ${result.retiredSkipped}.`);
  printList("Left as it is, user-modified", result.skipped["user-modified"]);
  printList("Left as it is, untracked", result.skipped.untracked);
  printList("Left as it is, the backup folder inside the profile is a link or not a folder", result.skipped["backup-unsafe"]);
  printList("Left as it is, no longer distributed but a kept user-modified file beside it may still import it", result.skipped.held);
  if (result.updated.length + result.added.length + result.removed.length === 0) console.log("Nothing to update.");
  if (result.backupDir) console.log(`Previous versions of the updated and removed files were saved under ${result.backupDir}.`);
  if (result.dryRun) console.log("Dry run: no file was changed.");
}

/**
 * What a new profile's `config.yml` starts with, so the public harness runs the way it is used:
 * local learning and project-scoped memory, the harness's Maker routing (isolated task runs,
 * its roles instead of the bundled agents) and request budget, and nothing that spends provider
 * requests on its own (`autoContinue`, `autoRetain` stay off). Model fallback, once a chain is
 * configured, switches only on usage-limit errors and never reverts on its own (omp defaults are
 * `any` and `cooldown-expiry`). Values equal to the omp defaults are left out, and every key must
 * be a setting the pinned core registers (install.test.mjs). The local effort judge is separate:
 * its weights are an optional download (Tools/OMP_Global_Config/effort-judge/install.ts), and a new
 * profile neither downloads them nor turns on `autoEffort.localJudge`.
 */
export const PROFILE_DEFAULTS = {
  defaultThinkingLevel: "auto",
  autolearn: { enabled: true, autoContinue: false },
  memory: { backend: "mnemopi" },
  mnemopi: { scoping: "per-project-tagged", embeddingVariant: "multilingual", autoRetain: false },
  task: {
    enableLsp: true,
    softRequestBudget: 400,
    maxConcurrency: 8,
    eager: "preferred",
    maxEffort: "xhigh",
    isolation: { enabled: true },
    structured: true,
    disabledAgents: ["scout", "sonic", "task", "reviewer", "security-reviewer"],
  },
  retry: { fallbackOn: "usage-limit", fallbackRevertPolicy: "never" },
};

/**
 * Creates `config.yml` for a profile that has none: the defaults above plus exactly the model
 * roles the user named. An existing file is never edited; the report lists the roles it lacks.
 */
export function createProfileConfig(agentDir, roles) {
  const YAML = require("yaml");
  const configPath = path.join(agentDir, "config.yml");
  if (fs.existsSync(configPath)) {
    const assigned = YAML.parse(fs.readFileSync(configPath, "utf8"))?.modelRoles ?? {};
    return {
      configPath,
      written: false,
      ignored: Object.keys(roles),
      missing: ["default", ...harnessRoles()].filter((name) => typeof assigned[name] !== "string"),
    };
  }
  fs.mkdirSync(agentDir, { recursive: true });
  const config = Object.keys(roles).length > 0 ? { ...PROFILE_DEFAULTS, modelRoles: roles } : PROFILE_DEFAULTS;
  const body = [
    "# Written by CUELO install.mjs for a new profile. Edit freely; setup never rewrites this file.",
    YAML.stringify(config),
  ].join("\n");
  fs.writeFileSync(configPath, body, { flag: "wx" });
  return {
    configPath,
    written: true,
    ignored: [],
    missing: ["default", ...harnessRoles()].filter((name) => roles[name] === undefined),
  };
}

function run(command, args, options) {
  console.log(`> ${[command, ...args].join(" ")}`);
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  if (result.error || result.status !== 0) {
    throw new Error(`${path.basename(command)} ${args[0] ?? ""} failed: ${result.error?.message ?? `exit ${result.status}`}`);
  }
}

/**
 * The Bun this setup or server will run. A source checkout's dependencies can require a newer Bun
 * than the one installed (core 18.13.3 needs >=1.4.4), so the version is checked here, before the
 * build: a WSL update prebuilds through this path and stops while the running server is untouched.
 */
export function bunPath(env = process.env) {
  const { resolveBunPath, getMissingBunMessage, isBunVersionSupported, getUnsupportedBunVersionMessage } = require("./bin/runtime.js");
  const bun = resolveBunPath(env);
  if (!bun) throw new Error(getMissingBunMessage());
  const version = spawnSync(bun, ["--version"], { encoding: "utf8", env }).stdout?.trim() ?? "";
  if (!isBunVersionSupported(version)) throw new Error(getUnsupportedBunVersionMessage(version || "unknown"));
  return bun;
}

/**
 * Removes the bun install cache older setups left inside the isolated build HOME. Only when every
 * folder on the way is a real directory: a `.bun` the user replaced with a link (or junction)
 * points at a shared cache that is not ours to delete.
 */
export function dropInTreeBunCache(buildHome) {
  const cache = path.join(buildHome, ".bun", "install", "cache");
  const steps = [buildHome, path.join(buildHome, ".bun"), path.dirname(cache), cache];
  if (steps.every((step) => fs.lstatSync(step, { throwIfNoEntry: false })?.isDirectory())) {
    fs.rmSync(cache, { recursive: true, force: true });
  }
}

/** A source checkout has the lockfile and the app sources; an installed npm package ships only the build. */
function isSourceCheckout() {
  return fs.existsSync(path.join(ROOT, "bun.lock")) && fs.existsSync(path.join(ROOT, "app", "layout.tsx"));
}

/** How the user runs this installer: `cuelo` from an npm install (no install.mjs in their folder), `node install.mjs` from a checkout. */
function cliCommand() {
  return isSourceCheckout() ? "node install.mjs" : "cuelo";
}

function prepareRuntime() {
  const node = process.versions.bun ? "node" : process.execPath;
  const sourceCheckout = isSourceCheckout();
  if (!sourceCheckout) {
    // An installed package ships its production build and patched SDK; only confirm them.
    run(node, [path.join(ROOT, "bin", "prepare-runtime.js"), "--check"], { cwd: ROOT });
    return;
  }
  // Same isolated home as ci.yml and the setup runner: the build otherwise walks the real
  // profile (protected folders fail with EPERM) and could read the user's omp settings.
  // `--home` names where the harness goes, never what the build sees.
  const buildHome = path.join(ROOT, ".runtime-patch-home");
  fs.mkdirSync(buildHome, { recursive: true });
  // Bun keeps its install cache under HOME, so with HOME inside ROOT it grew with every new
  // dependency version inside the tree (6.8GB on the office PC, 2026-10-20) and the build walked
  // it: compile 8.9 min, 101 s with it hidden. The cache is not omp state, so it stays the
  // user's own; the copy older setups left in the tree is dropped (bun refills from there).
  const bunCache = process.env.BUN_INSTALL_CACHE_DIR || path.join(os.homedir(), ".bun", "install", "cache");
  dropInTreeBunCache(buildHome);
  const buildRoot = path.parse(buildHome).root;
  const { PI_CODING_AGENT_DIR: _profile, ...inherited } = process.env;
  const buildEnv = {
    ...inherited,
    HOME: buildHome,
    USERPROFILE: buildHome,
    HOMEDRIVE: buildRoot.replace(/[\\/]+$/, ""),
    HOMEPATH: buildHome.slice(buildRoot.length - 1),
    BUN_INSTALL_CACHE_DIR: bunCache,
    NEXT_TELEMETRY_DISABLED: "1",
  };
  const bun = bunPath();
  run(bun, ["install", "--frozen-lockfile", "--backend=copyfile"], { cwd: ROOT, env: buildEnv });
  // Before the build, check that the SDK is the GitHub Release fork build package.json declares and apply the runtime notices.
  run(node, [path.join(ROOT, "bin", "prepare-runtime.js"), "--source"], { cwd: ROOT, env: buildEnv });
  run(bun, ["run", "build"], { cwd: ROOT, env: buildEnv });
  const env = {
    ...buildEnv,
    OMP_CORE_PATCH_TARGET: path.join(ROOT, "node_modules", "@oh-my-pi", "pi-coding-agent"),
  };
  const patches = [
    [path.join(ROOT, "Tools", "OMP_Global_Config", "patches", "apply-core-patch.mjs"), []],
    [path.join(ROOT, "Tools", "OMP_Global_Config", "patches", "apply-notices.mjs"), []],
  ];
  for (const [script, args] of patches) run(node, [script, ...args], { cwd: ROOT, env });
  for (const [script, args] of patches) run(node, [script, ...args, "--check"], { cwd: ROOT, env });
}

function setup(options) {
  prepareRuntime();
  const { agentDir } = resolveProfile(options.home);
  const pkg = packageInfo();
  const harness = copyHarness(path.join(ROOT, "Tools", "OMP_Global_Config", "agent"), agentDir, harnessEntries(pkg.files ?? []));
  const recorded = recordHarnessInstall(agentDir, harness, pkg.version);
  if (recorded.skipped) console.log(`Warning: the harness install record was left unchanged because it cannot be read (${recorded.skipped}). harness-diff and harness-update refuse to run until you fix or delete it.`);
  console.log(`Harness: ${harness.created.length} files added to ${agentDir}, ${harness.kept.length} existing files kept unchanged. Later: \`${cliCommand()} harness-diff\` shows how the profile differs from this version.`);
  const roles = createProfileConfig(agentDir, options.roles);
  if (roles.written) console.log(`Profile config: wrote ${roles.configPath}.`);
  if (roles.ignored.length > 0) console.log(`Profile config: ${roles.configPath} already exists and was not changed; ignored ${roles.ignored.join(", ")}.`);
  if (roles.missing.length > 0) {
    console.log(`Model roles not set: ${roles.missing.join(", ")}. Choose only the roles you use in CUELO Settings > Models > Model roles; built-in roles may use core defaults.`);
  }
  console.log(`Next: run \`${cliCommand()} start\`, open the address it prints, and sign in to your providers under Settings > Models.`);
}

async function portAnswers(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/`, { method: "HEAD", signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Where the self-update worker keeps its plan, status and log. `--home` moves it with the profile,
 * because the server under that HOME resolves `os.homedir()` to it. The app reads the same path
 * from `CUELO_SELF_UPDATE_DIR`, which the supervisor hands down (lib/self-update.ts).
 */
function selfUpdateDir(home = null) {
  // Absolute: the value is handed to children whose cwd is this tree, so a relative `--home` must not
  // resolve to a different directory on the other side.
  return path.resolve(home ?? os.homedir(), ".cuelo", "self-update");
}

/**
 * Records how this supervisor was started so a self-update can stop it and start it again with the
 * same options. Plain JSON, read by bin/self-update.js; a write failure must not stop the server.
 */
function recordSupervisor(options) {
  const dir = selfUpdateDir(options.home);
  const record = {
    schemaVersion: 1,
    pid: process.pid,
    command: process.execPath,
    args: [path.join(ROOT, "install.mjs"), ...process.argv.slice(2)],
    // The directory `start` was launched from, which is where `--home` and relative paths resolved.
    cwd: process.cwd(),
    recordedAt: new Date().toISOString(),
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "supervisor.json"), `${JSON.stringify(record, null, 2)}\n`);
  } catch (error) {
    console.error(`Warning: could not record this start for self-update (${error.message}); an in-app update will only report that CUELO must be restarted by hand.`);
  }
  return dir;
}

async function start(options) {
  if (!fs.existsSync(path.join(ROOT, ".next", "BUILD_ID"))) {
    throw new Error(isSourceCheckout() ? "No production build found. Run `node install.mjs setup` first." : "This package has no production build (.next/BUILD_ID). Reinstall it with `npm install -g cuelo`.");
  }
  const { env } = resolveProfile(options.home);
  const services = servicePorts(options.portBase, env);
  const busy = [];
  for (const service of services) if (await portAnswers(service.port)) busy.push(`${service.name}:${service.port}`);
  if (busy.length > 0) throw new Error(`Already in use: ${busy.join(", ")}. Stop the running CUELO first or pick another --port-base.`);
  const updateDir = recordSupervisor(options);

  const bun = bunPath();
  // The web server starts the self-update worker and reads its status from this directory; it must
  // be the same one this supervisor recorded, `--home` included.
  const childEnv = {
    ...env,
    ...portEnv(services),
    CUELO_DIR: ROOT,
    CUELO_SELF_UPDATE_DIR: updateDir,
    CUELO_SUPERVISOR_PID: String(process.pid),
    // Carried so the worker's `install.mjs setup` writes to the same profile this start resolved.
    ...(options.home ? { CUELO_PROFILE_HOME: options.home } : {}),
  };
  const commands = [
    // Only an explicit start flag widens the listener; inherited host settings do not.
    ["web", bun, [path.join(ROOT, "bin", "cuelo.js"), "--no-open", "--hostname", options.hostname]],
  ];
  const children = commands.map(([name, command, args]) => {
    const child = spawn(command, args, { cwd: ROOT, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout, child.stderr]) {
      let pending = "";
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        const lines = (pending + chunk).split(/\r?\n/);
        pending = lines.pop() ?? "";
        for (const line of lines) console.log(`[${name}] ${line}`);
      });
    }
    return { name, child };
  });
  const web = services.find((service) => service.name === "web");
  console.log(`CUELO is starting at http://${options.hostname}:${web.port} . Press Ctrl+C to stop it.`);

  let stopping = false;
  const stopAll = () => {
    stopping = true;
    for (const { child } of children) if (child.exitCode === null) child.kill();
  };
  process.on("SIGINT", stopAll);
  process.on("SIGTERM", stopAll);
  const exits = await Promise.all(children.map(({ name, child }) => new Promise((resolve) => {
    child.on("exit", (code, signal) => {
      if (!stopping) {
        console.error(`[${name}] exited (${signal ?? `code ${code}`}); stopping.`);
        stopAll();
        resolve(1);
        return;
      }
      resolve(0);
    });
    child.on("error", (error) => {
      console.error(`[${name}] could not start: ${error.message}`);
      stopAll();
      resolve(1);
    });
  })));
  return exits.some((code) => code !== 0) ? 1 : 0;
}

/**
 * One request per local service; never reaches a model provider. A stored password exists only as a digest, so a
 * locked app cannot be asked for its status without `CUELO_PASSWORD`: its own login challenge then proves that it answers.
 */
export async function checkHealth(services = servicePorts(), timeoutMs = 3000) {
  return Promise.all(services.map(async (service) => {
    try {
      const password = service.name === "web" ? process.env.CUELO_PASSWORD : undefined;
      const response = await fetch(`http://127.0.0.1:${service.port}${service.path}`, {
        method: service.method,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: password ? { Authorization: `Basic ${Buffer.from(`omp:${password}`).toString("base64")}` } : undefined,
      });
      const locked = service.name === "web" && !password && response.status === 401
        && /^Basic realm="cuelo"/.test(response.headers.get("www-authenticate") ?? "");
      return { ...service, ok: locked || response.status === service.expect, status: response.status, locked };
    } catch (error) {
      return { ...service, ok: false, status: null, error: error.message };
    }
  }));
}

async function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(error.message);
    console.error(`Usage: ${cliCommand()} [setup|start|health|harness-diff|harness-update] [--home <dir>] [--model <provider/model>] [--role <name>=<provider/model[:effort]>] [--port-base <n>] [--hostname <address>] [--json] [--dry-run]`);
    return 2;
  }
  try {
    if (options.command === "setup") {
      setup(options);
      return 0;
    }
    if (options.command === "harness-diff") {
      harnessDiff(options);
      return 0;
    }
    if (options.command === "harness-update") {
      harnessUpdate(options);
      return 0;
    }
    if (options.command === "start") return await start(options);
    const results = await checkHealth(servicePorts(options.portBase));
    for (const result of results) {
      console.log(`${result.ok ? "OK  " : "FAIL"} ${result.name} 127.0.0.1:${result.port} ${result.method} ${result.path} -> ${result.status ?? result.error}${result.locked ? " (password lock on)" : ""}`);
    }
    return results.every((result) => result.ok) ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
