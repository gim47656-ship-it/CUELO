/**
 * Plugin Lab: one root of plugins, `<agentDir>/cuelo-plugins/<id>/`, installed by the
 * profile sync from `Tools/OMP_Global_Config/agent/cuelo-plugins/` in the repository:
 * `plugin.json` plus the files it names. A broken plugin is listed with `problem` set;
 * it never breaks listing or session start. Runtime files (`state.json`, `usage.jsonl`,
 * `load-problems.json`) live next to the root in `<agentDir>/plugin-lab/`.
 */
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { appendFile, lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { setImmediate as yieldEventLoop } from "node:timers/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getAgentDir, getSessionsDir } from "@oh-my-pi/pi-utils";

/** A meaningful improvement recorded by the plugin manifest. Display only. */
export type LabEnhancement = { at: string; summary: string };

export type LabPlugin = {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  enabled: boolean;
  hasExtension: boolean;
  tools: string[];
  hasPanel: boolean;
  /** Valid entries sorted oldest first; absent when no usable history is recorded. */
  enhancements?: LabEnhancement[];
  problem?: string;
};

export type LabUsage = {
  id: string;
  sessions: number;
  toolCalls: number;
  toolFailures: number;
  panelOpens: number;
  activeDays: number;
  lastUsedAt: string | null;
  /** Tool failures inside the plugin's 3 most recent sessions that called its tools (0 without sessions). */
  recentSessionFailures: number;
};

export type LabEvent = "panel_open" | "draft";

/** An enabled, loadable extension entry for session start. `signature` changes when any file of the plugin changes. */
export type LabExtensionEntry = { id: string; path: string; signature: string };

export const LAB_PANEL_LIMIT_BYTES = 512 * 1024;
/** Headers that keep the panel HTML inert unless the host frames it in `sandbox="allow-scripts"`. */
export const LAB_PANEL_HEADERS: Record<string, string> = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy":
    "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
};

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TOOL_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const EXTENSION_SUFFIXES = [".ts", ".js", ".mjs"];
const MANIFEST = "plugin.json";
const MANIFEST_LIMIT_BYTES = 64 * 1024;
const WALK_FILE_LIMIT = 500;
const YIELD_EVERY_MS = 8;

export function isLabPluginId(id: unknown): id is string {
  return typeof id === "string" && id.length <= 64 && ID_PATTERN.test(id);
}

/** The installed plugins the profile sync writes. */
export function labPluginRoot(agentDir = getAgentDir()): string {
  return join(agentDir, "cuelo-plugins");
}

/** Runtime files only (state, usage, load problems): the folder where plugins used to be authored. */
function labStateRoot(agentDir: string): string {
  return join(agentDir, "plugin-lab");
}

function statePath(agentDir: string): string {
  return join(labStateRoot(agentDir), "state.json");
}

function usagePath(agentDir: string): string {
  return join(labStateRoot(agentDir), "usage.jsonl");
}

function loadProblemsPath(agentDir: string): string {
  return join(labStateRoot(agentDir), "load-problems.json");
}

function isInside(child: string, root: string): boolean {
  const rel = relative(root, child);
  return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

/**
 * Real path of `rel` inside `dir`, or a reason it is refused: absolute paths, `..`
 * segments, missing files, non-files, and symlinks that land outside the folder.
 */
export async function resolvePluginFile(dir: string, rel: unknown): Promise<{ path: string } | { problem: string }> {
  if (typeof rel !== "string" || rel.trim() === "") return { problem: "path must be a non-empty string" };
  if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.includes("\\")) return { problem: `path must be relative: ${rel}` };
  if (rel.split("/").some((part) => part === "..")) return { problem: `path leaves the plugin folder: ${rel}` };
  let realDir: string;
  let real: string;
  try {
    realDir = await realpath(dir);
    real = await realpath(resolve(dir, rel));
  } catch {
    return { problem: `file not found: ${rel}` };
  }
  if (!isInside(real, realDir)) return { problem: `path leaves the plugin folder: ${rel}` };
  const info = await stat(real);
  if (!info.isFile()) return { problem: `not a file: ${rel}` };
  return { path: real };
}

type Manifest = {
  id: string;
  name: string;
  description: string;
  createdAt: string;
  defaultEnabled?: boolean;
  extension?: string;
  tools: string[];
  panel?: string;
  enhancements?: LabEnhancement[];
};

type ScannedPlugin = {
  plugin: LabPlugin;
  dir: string;
  manifest?: Manifest;
  /** Real path of the extension entry when it resolved. */
  extensionPath?: string;
  /** Real path of the panel file when it resolved. */
  panelPath?: string;
};

function fail(message: string): never {
  throw new Error(message);
}

/** Invalid history entries are ignored without preventing the plugin from loading. */
function parseEnhancement(value: unknown): LabEnhancement | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { at, summary } = value as Record<string, unknown>;
  if (typeof at !== "string" || !ISO_DATE_TIME.test(at)) return undefined;
  const time = Date.parse(at);
  if (Number.isNaN(time)) return undefined;
  // Date.parse rolls an impossible day over (2026-02-30 becomes 2 March), so the parsed instant has to
  // carry the same day the manifest wrote. The offset stays in effect: compare in the writer's own zone.
  const offset = /(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(at);
  const minutes = offset?.[1] ? (offset[1] === "-" ? -1 : 1) * (Number(offset[2]) * 60 + Number(offset[3])) : 0;
  const written = at.slice(0, 10);
  const sameDay = new Date(time + minutes * 60_000).toISOString().slice(0, 10) === written;
  if (!sameDay) return undefined;
  if (typeof summary !== "string" || summary.trim() === "") return undefined;
  return { at, summary: summary.trim() };
}

function parseManifest(raw: unknown, id: string): Manifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("plugin.json must be a JSON object");
  const value = raw as Record<string, unknown>;
  if (value.id !== id) fail(`plugin.json id must equal the folder name "${id}"`);
  const text = (key: string): string => {
    const field = value[key];
    if (typeof field !== "string" || field.trim() === "") fail(`plugin.json "${key}" must be a non-empty string`);
    return field;
  };
  const name = text("name");
  const description = text("description");
  const createdAt = text("createdAt");
  // ISO 8601 date-time only; Date.parse alone also takes free-form dates such as "March 1, 2026".
  if (!ISO_DATE_TIME.test(createdAt) || Number.isNaN(Date.parse(createdAt))) fail('plugin.json "createdAt" must be an ISO date string');
  const manifest: Manifest = { id, name, description, createdAt, tools: [] };
  if (value.defaultEnabled !== undefined) {
    if (typeof value.defaultEnabled !== "boolean") fail('plugin.json "defaultEnabled" must be a boolean');
    manifest.defaultEnabled = value.defaultEnabled;
  }
  if (Array.isArray(value.enhancements)) {
    const enhancements = value.enhancements
      .map(parseEnhancement)
      .filter((entry): entry is LabEnhancement => entry !== undefined)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    if (enhancements.length) manifest.enhancements = enhancements;
  }
  if (value.extension !== undefined) {
    const entry = text("extension");
    if (!EXTENSION_SUFFIXES.some((suffix) => entry.endsWith(suffix))) {
      fail(`plugin.json "extension" must end with ${EXTENSION_SUFFIXES.join(", ")}`);
    }
    manifest.extension = entry;
  }
  if (value.tools !== undefined) {
    if (!Array.isArray(value.tools) || !value.tools.every((tool) => typeof tool === "string" && TOOL_NAME_PATTERN.test(tool))) {
      fail('plugin.json "tools" must be an array of tool names (letters, digits, "_" or "-")');
    }
    if (value.tools.length > 0 && manifest.extension === undefined) fail('plugin.json "tools" needs an "extension" that registers them');
    manifest.tools = [...new Set(value.tools as string[])];
  }
  if (value.panel !== undefined) {
    const panel = text("panel");
    if (!panel.endsWith(".html")) fail('plugin.json "panel" must be an .html file');
    manifest.panel = panel;
  }
  return manifest;
}

async function readJson(path: string, limit: number): Promise<unknown> {
  const info = await stat(path);
  if (info.size > limit) fail(`${path.split(sep).pop()} is larger than ${limit} bytes`);
  return JSON.parse(await readFile(path, "utf8"));
}

type LabState = { disabled: string[]; enabled: string[]; problem?: string };

/**
 * A missing state file means manifest defaults apply. A state file that exists but cannot
 * be read fails closed: `scanAll` keeps every plugin off rather than discarding user choices.
 */
async function readLabState(agentDir: string): Promise<LabState> {
  let raw: unknown;
  try {
    raw = await readJson(statePath(agentDir), MANIFEST_LIMIT_BYTES);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { disabled: [], enabled: [] };
    return { disabled: [], enabled: [], problem: `plugin-lab/state.json is unreadable (${(error as Error).message})` };
  }
  const { disabled, enabled } = (raw ?? {}) as { disabled?: unknown; enabled?: unknown };
  if (!Array.isArray(disabled)) return { disabled: [], enabled: [], problem: 'plugin-lab/state.json has no "disabled" list' };
  if (enabled !== undefined && !Array.isArray(enabled)) {
    return { disabled: [], enabled: [], problem: 'plugin-lab/state.json has an invalid "enabled" list' };
  }
  return { disabled: disabled.filter(isLabPluginId), enabled: (enabled ?? []).filter(isLabPluginId) };
}

async function readLoadProblems(agentDir: string): Promise<Record<string, string>> {
  try {
    const raw = await readJson(loadProblemsPath(agentDir), MANIFEST_LIMIT_BYTES);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return Object.fromEntries(
      Object.entries(raw as Record<string, unknown>).filter(
        (entry): entry is [string, string] => isLabPluginId(entry[0]) && typeof entry[1] === "string",
      ),
    );
  } catch {
    return {};
  }
}

/** One plugin folder. A folder whose name is not a kebab-case id, or whose files break the rules, gets a `problem`. */
async function scanPluginDir(dir: string, name: string): Promise<ScannedPlugin | null> {
  let info;
  try {
    info = await lstat(dir);
  } catch {
    return null;
  }
  // Files next to the plugins (state.json, usage.jsonl) are not plugins.
  if (!info.isDirectory() && !info.isSymbolicLink()) return null;
  if (name.startsWith(".")) return null;
  const plugin: LabPlugin = {
    id: name, name, description: "", createdAt: "", enabled: false,
    hasExtension: false, tools: [], hasPanel: false,
  };
  const entry: ScannedPlugin = { plugin, dir };
  if (!isLabPluginId(name)) {
    plugin.problem = "folder name must be a kebab-case plugin id (a-z, 0-9, single dashes)";
    return entry;
  }
  if (info.isSymbolicLink()) {
    plugin.problem = "plugin folder must be a real folder, not a symlink";
    return entry;
  }
  try {
    const manifestFile = await resolvePluginFile(dir, MANIFEST);
    if ("problem" in manifestFile) {
      // A retired plugin can leave its empty folder behind; there is nothing to load or repair.
      if ((await readdir(dir)).length === 0) return null;
      fail(`plugin.json: ${manifestFile.problem}`);
    }
    const manifest = parseManifest(await readJson(manifestFile.path, MANIFEST_LIMIT_BYTES), name);
    entry.manifest = manifest;
    Object.assign(plugin, {
      name: manifest.name, description: manifest.description, createdAt: manifest.createdAt, tools: manifest.tools,
      ...(manifest.enhancements ? { enhancements: manifest.enhancements } : {}),
    });
    if (manifest.extension) {
      const resolved = await resolvePluginFile(dir, manifest.extension);
      if ("problem" in resolved) fail(`extension: ${resolved.problem}`);
      entry.extensionPath = resolved.path;
      plugin.hasExtension = true;
    }
    if (manifest.panel) {
      const resolved = await resolvePluginFile(dir, manifest.panel);
      if ("problem" in resolved) fail(`panel: ${resolved.problem}`);
      entry.panelPath = resolved.path;
      plugin.hasPanel = true;
    }
  } catch (error) {
    plugin.problem = error instanceof SyntaxError ? `plugin.json is not valid JSON: ${error.message}` : (error as Error).message;
  }
  return entry;
}

async function scanRoot(root: string): Promise<ScannedPlugin[]> {
  let names: string[];
  try {
    names = (await readdir(root)).sort();
  } catch {
    return [];
  }
  const scanned = await Promise.all(names.map((name) => scanPluginDir(join(root, name), name)));
  return scanned.filter((entry): entry is ScannedPlugin => entry !== null);
}

async function scanAll(agentDir: string): Promise<ScannedPlugin[]> {
  const [scanned, state, loadProblems] = await Promise.all([
    scanRoot(labPluginRoot(agentDir)),
    readLabState(agentDir),
    readLoadProblems(agentDir),
  ]);
  const disabled = new Set(state.disabled);
  const enabled = new Set(state.enabled);
  for (const { plugin, manifest } of scanned) {
    plugin.enabled = plugin.problem === undefined && state.problem === undefined && !disabled.has(plugin.id)
      && (enabled.has(plugin.id) || manifest?.defaultEnabled !== false);
    if (plugin.problem === undefined && state.problem !== undefined) plugin.problem = `${state.problem}; every plugin stays off until it is fixed`;
    if (plugin.problem === undefined && loadProblems[plugin.id]) plugin.problem = loadProblems[plugin.id];
  }
  return scanned;
}

/** Every installed plugin, in folder-name order. */
export async function listLabPlugins(agentDir = getAgentDir()): Promise<LabPlugin[]> {
  return (await scanAll(agentDir)).map((entry) => entry.plugin);
}

async function activePlugin(id: string, agentDir: string): Promise<ScannedPlugin | undefined> {
  return (await scanAll(agentDir)).find((entry) => entry.plugin.id === id);
}

export async function getLabPlugin(id: string, agentDir = getAgentDir()): Promise<LabPlugin | undefined> {
  if (!isLabPluginId(id)) return undefined;
  return (await activePlugin(id, agentDir))?.plugin;
}

/** One state write at a time in this process, so concurrent updates cannot drop each other's change. */
let stateWrites: Promise<unknown> = Promise.resolve();

function serializeStateWrite<T>(write: () => Promise<T>): Promise<T> {
  const next = stateWrites.then(write);
  stateWrites = next.catch(() => undefined);
  return next;
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Turn a plugin on or off for new sessions and `/reload`. Returns the updated plugin, or `undefined` for an unknown id. */
export async function setLabPluginEnabled(id: string, enabled: boolean, agentDir = getAgentDir()): Promise<LabPlugin | undefined> {
  return serializeStateWrite(async () => {
    if (!isLabPluginId(id) || !(await activePlugin(id, agentDir))) return undefined;
    const state = await readLabState(agentDir);
    // Rewriting an unreadable file could silently discard a user choice.
    if (state.problem) throw new Error(`${state.problem}; fix or remove it before changing plugins`);
    const disabled = new Set(state.disabled);
    const explicitlyEnabled = new Set(state.enabled);
    if (enabled) {
      disabled.delete(id);
      explicitlyEnabled.add(id);
    } else {
      disabled.add(id);
      explicitlyEnabled.delete(id);
    }
    await writeJsonAtomic(statePath(agentDir), { disabled: [...disabled].sort(), enabled: [...explicitlyEnabled].sort() });
    return (await activePlugin(id, agentDir))?.plugin;
  });
}

/**
 * Every file's relative path, size and mtime: any edit, addition or removal changes it. A
 * folder past the walk cap cannot be fingerprinted, so it gets a fresh value each time and
 * every `/reload` restarts the session rather than keep possibly stale code.
 */
async function folderFingerprint(dir: string): Promise<string> {
  const parts: string[] = [];
  let seen = 0;
  const walk = async (current: string): Promise<boolean> => {
    let names: string[];
    try {
      names = (await readdir(current)).sort();
    } catch {
      return true;
    }
    for (const name of names) {
      if (++seen > WALK_FILE_LIMIT) return false;
      const path = join(current, name);
      const info = await lstat(path).catch(() => null);
      if (!info) continue;
      // ctime moves on every write and cannot be set back, unlike mtime.
      parts.push(`${relative(dir, path)}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`);
      if (info.isDirectory() && !(await walk(path))) return false;
    }
    return true;
  };
  return (await walk(dir)) ? parts.join(",") : `too-many-files:${randomUUID()}`;
}

/** Enabled extension entries to load into a session, in listing order. */
export async function labExtensionEntries(agentDir = getAgentDir()): Promise<LabExtensionEntry[]> {
  const entries: LabExtensionEntry[] = [];
  for (const scanned of await scanAll(agentDir)) {
    const { plugin, extensionPath } = scanned;
    if (!plugin.enabled || !extensionPath) continue;
    entries.push({ id: plugin.id, path: extensionPath, signature: `${plugin.id}:${extensionPath}:${await folderFingerprint(scanned.dir)}` });
  }
  return entries;
}

/**
 * Store what happened when a session loaded the lab extensions: an error string sets the
 * plugin's `problem`, `null` clears it. Ids not mentioned keep their last record.
 */
export async function recordLabLoadResults(results: Record<string, string | null>, agentDir = getAgentDir()): Promise<void> {
  const ids = Object.keys(results).filter(isLabPluginId);
  if (ids.length === 0) return;
  await serializeStateWrite(async () => {
    const current = await readLoadProblems(agentDir);
    let changed = false;
    for (const id of ids) {
      const error = results[id];
      if (error === null) {
        if (id in current) {
          delete current[id];
          changed = true;
        }
      } else if (current[id] !== error) {
        current[id] = error.slice(0, 2000);
        changed = true;
      }
    }
    if (!changed) return;
    await writeJsonAtomic(loadProblemsPath(agentDir), current);
  });
}

export async function recordLabEvent(id: string, event: LabEvent, agentDir = getAgentDir()): Promise<void> {
  if (!isLabPluginId(id)) throw new Error(`invalid plugin id: ${String(id)}`);
  if (event !== "panel_open" && event !== "draft") throw new Error(`invalid lab event: ${String(event)}`);
  await mkdir(labStateRoot(agentDir), { recursive: true });
  await appendFile(usagePath(agentDir), `${JSON.stringify({ ts: new Date().toISOString(), id, event })}\n`, "utf8");
}

/** The panel HTML of the active copy of `id`, or `undefined` when there is none to serve. */
export async function readLabPanel(id: string, agentDir = getAgentDir()): Promise<string | undefined> {
  if (!isLabPluginId(id)) return undefined;
  const scanned = await activePlugin(id, agentDir);
  if (!scanned?.panelPath) return undefined;
  const info = await stat(scanned.panelPath);
  if (info.size > LAB_PANEL_LIMIT_BYTES) return undefined;
  return readFile(scanned.panelPath, "utf8");
}

async function listSessionFiles(dir: string, sinceMs: number): Promise<string[]> {
  const files: string[] = [];
  const walk = async (current: string): Promise<void> => {
    let names: string[];
    try {
      names = await readdir(current);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(current, name);
      const info = await lstat(path).catch(() => null);
      if (!info) continue;
      if (info.isDirectory()) await walk(path);
      else if (info.isFile() && name.endsWith(".jsonl") && info.mtimeMs >= sinceMs) files.push(path);
    }
  };
  await walk(dir);
  return files;
}

type UsageCounter = {
  /** Session file → last call time and failed results in that session. */
  sessions: Map<string, { last: number; failures: number }>;
  toolCalls: number;
  toolFailures: number;
  panelOpens: number;
  days: Set<string>;
  last: number;
};

const RECENT_SESSIONS = 3;

type SessionLine = {
  timestamp?: string;
  message?: { role?: string; content?: unknown; toolName?: string; isError?: boolean; timestamp?: number };
};

/**
 * Per-plugin use since `sinceMs`: tool calls and failed results of the tools each manifest
 * declares, read from the session JSONL files, and panel opens from the lab usage log.
 */
export async function readLabUsage(sinceMs: number, sessionsDir: string, agentDir = getAgentDir()): Promise<LabUsage[]> {
  const plugins = await listLabPlugins(agentDir);
  const counters = new Map<string, UsageCounter>();
  const toolOwner = new Map<string, string>();
  for (const plugin of plugins) {
    if (!counters.has(plugin.id)) {
      counters.set(plugin.id, { sessions: new Map(), toolCalls: 0, toolFailures: 0, panelOpens: 0, days: new Set(), last: 0 });
    }
    // The copy that loads owns its tools: promoted entries come first in the listing.
    for (const tool of plugin.tools) if (!toolOwner.has(tool)) toolOwner.set(tool, plugin.id);
  }
  const touch = (counter: UsageCounter, at: number) => {
    counter.days.add(new Date(at).toISOString().slice(0, 10));
    counter.last = Math.max(counter.last, at);
  };

  if (toolOwner.size > 0) {
    let lastYield = Date.now();
    for (const file of await listSessionFiles(sessionsDir, sinceMs)) {
      const lines = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
      for await (const line of lines) {
        if (Date.now() - lastYield > YIELD_EVERY_MS) {
          await yieldEventLoop();
          lastYield = Date.now();
        }
        if (!line.includes('"toolCall"') && !line.includes('"toolResult"')) continue;
        let entry: SessionLine;
        try {
          entry = JSON.parse(line) as SessionLine;
        } catch {
          continue;
        }
        const at = Date.parse(entry.timestamp ?? "") || entry.message?.timestamp || 0;
        if (at < sinceMs || !entry.message) continue;
        const { role, content, toolName, isError } = entry.message;
        if (role === "assistant" && Array.isArray(content)) {
          for (const block of content as { type?: string; name?: string }[]) {
            const owner = block?.type === "toolCall" && block.name ? toolOwner.get(block.name) : undefined;
            const counter = owner ? counters.get(owner) : undefined;
            if (!counter) continue;
            counter.toolCalls += 1;
            const session = counter.sessions.get(file) ?? { last: 0, failures: 0 };
            session.last = Math.max(session.last, at);
            counter.sessions.set(file, session);
            touch(counter, at);
          }
        } else if (role === "toolResult" && isError === true && toolName) {
          const owner = toolOwner.get(toolName);
          const counter = owner ? counters.get(owner) : undefined;
          if (!counter) continue;
          counter.toolFailures += 1;
          const session = counter.sessions.get(file);
          if (session) session.failures += 1;
        }
      }
    }
  }

  try {
    const text = await readFile(usagePath(agentDir), "utf8");
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let event: { ts?: string; id?: string; event?: string };
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      const at = Date.parse(event.ts ?? "");
      const counter = event.id ? counters.get(event.id) : undefined;
      if (!counter || !(at >= sinceMs)) continue;
      if (event.event === "panel_open") counter.panelOpens += 1;
      else if (event.event !== "draft") continue;
      touch(counter, at);
    }
  } catch {
    // No usage log yet.
  }

  return [...counters].map(([id, counter]) => ({
    id,
    sessions: counter.sessions.size,
    toolCalls: counter.toolCalls,
    toolFailures: counter.toolFailures,
    panelOpens: counter.panelOpens,
    activeDays: counter.days.size,
    lastUsedAt: counter.last > 0 ? new Date(counter.last).toISOString() : null,
    recentSessionFailures: [...counter.sessions.values()]
      .sort((a, b) => b.last - a.last)
      .slice(0, RECENT_SESSIONS)
      .reduce((sum, session) => sum + session.failures, 0),
  }));
}

/** Where a plugin lives, for the `plugin_lab check` action. */
export type LabPluginLocation = {
  plugin: LabPlugin;
  dir: string;
  /** `repository`: the source folder a change is authored in, not yet installed. `installed`: the profile copy sessions load. */
  source: "repository" | "installed";
  extensionPath?: string;
};

/** Plugin source folder inside the repository. The profile sync installs it as `<agentDir>/cuelo-plugins/`. */
export const REPO_PLUGIN_DIR = "Tools/OMP_Global_Config/agent/cuelo-plugins";

/**
 * The repository copy of `id`, found by walking up from `from`. A plugin is authored there and
 * checked before it is installed, so this has to work from any folder inside the checkout.
 */
async function findRepositoryPlugin(id: string, from: string): Promise<string | undefined> {
  for (let current = resolve(from); ; current = dirname(current)) {
    const dir = join(current, REPO_PLUGIN_DIR, id);
    if ((await lstat(dir).catch(() => null))?.isDirectory()) return dir;
    if (dirname(current) === current) return undefined;
  }
}

/** The repository source copy when there is one, else the installed copy. */
export async function locateLabPlugin(id: string, from: string, agentDir = getAgentDir()): Promise<LabPluginLocation | undefined> {
  if (!isLabPluginId(id)) return undefined;
  const sourceDir = await findRepositoryPlugin(id, from);
  if (sourceDir) {
    const scanned = await scanPluginDir(sourceDir, id);
    if (scanned) return { plugin: scanned.plugin, dir: scanned.dir, source: "repository", ...(scanned.extensionPath ? { extensionPath: scanned.extensionPath } : {}) };
  }
  const scanned = await activePlugin(id, agentDir);
  return scanned
    ? { plugin: scanned.plugin, dir: scanned.dir, source: "installed", ...(scanned.extensionPath ? { extensionPath: scanned.extensionPath } : {}) }
    : undefined;
}

/**
 * The `plugin_lab` harness tool runs inside this server process but ships in the agent
 * profile, which cannot import CUELO source. It reaches this module through this
 * process-global host instead of keeping a second copy of the manifest rules.
 */
export type PluginLabHost = {
  version: 1;
  /** The root the `plugin_lab` tool reports, and where those plugins are installed. */
  root(): string;
  list(): Promise<LabPlugin[]>;
  usage(sinceMs: number): Promise<LabUsage[]>;
  setEnabled(id: string, enabled: boolean): Promise<LabPlugin | undefined>;
  /** `from` is the session cwd: the repository source copy wins over the installed one. */
  locate(id: string, from: string): Promise<LabPluginLocation | undefined>;
};

declare global {
  var __cueloPluginLab: PluginLabHost | undefined;
}

globalThis.__cueloPluginLab = {
  version: 1,
  root: () => labPluginRoot(),
  list: () => listLabPlugins(),
  usage: (sinceMs) => readLabUsage(sinceMs, getSessionsDir(getAgentDir())),
  setEnabled: (id, enabled) => setLabPluginEnabled(id, enabled),
  locate: (id, from) => locateLabPlugin(id, from),
};
