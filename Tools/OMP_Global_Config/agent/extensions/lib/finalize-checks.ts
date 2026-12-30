import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rm, stat, statfs, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent";
import { Process } from "@oh-my-pi/pi-natives";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { spawnExec, type Exec } from "./cross-review";
import { windowsPathToPosix } from "../../tools/git-finalizer/wsl-git";
import type { AuthorizeWaiver } from "../../tools/git-finalizer/waiver-origin";
import { candidateCommit, candidatePolicyChange, LOCAL_CHECK_CORES, planRemoteChecks, RemoteChecksFailed, RemoteUnavailable, startRemoteVerification,
  type RemoteHandle, type RemoteRun } from "./finalize-remote";

export const FINALIZE_CHECKS_CONFIG = ".finalize-checks.json";
export class FinalizeChecksRefusal extends Error {}
// A check exits with this status when a rerun on the same files cannot pass, such as a lint or type error
// (bin/ci-local.mjs sends it). Any other failure may come from load on this PC and keeps its solo rerun.
const FINDING_STATUS = 65;
const DEFAULT_TIMEOUT_SECONDS = 1_200;
const MAX_TIMER_MS = 2_147_483_647;
const TERMINATION_GRACE_MS = 10_000;
const TAIL_BYTES = 12_000;

type Check = { name: string; paths: string[]; command: [string, ...string[]]; timeoutSeconds: number };
type CheckResult = { name: string; seconds: number; reused: boolean; remote?: { runId: number; url: string } };
export type FinalizeChecksResult = {
  checks: CheckResult[];
  waiver?: string;
  publicationHead?: string;
  candidateTree?: string;
  candidateContext?: string;
};

type Options = {
  root: string;
  files: readonly string[] | (() => Promise<string[]>);
  sessionManager?: CustomToolContext["sessionManager"];
  ledgerDir?: string;
  waiver?: string;
  authorize?: () => Promise<void>;
  authorizeWaiver?: AuthorizeWaiver;
  signal?: AbortSignal;
  git?: string;
  exec?: Exec;
  publicationCandidate?: boolean;
  /** Integration target commit used for the caller's path diff. Finalize uses its pinned HEAD. */
  configBase?: string;
  /** Integrated commit the host will publish by object ID. */
  configHead?: string;
  /** Committed paths the push carries beyond `files`. They select checks only; the candidate is built from `files`. */
  selectionPaths?: readonly string[];
  /** Target whose trusted tip may delegate configured checks to remote candidate verification (finalize-remote.ts). */
  remoteTarget?: { remote: string; branch: string; trustedBase?: string };
  onProgress?: (text: string) => void;
  /** Remote run polling interval (tests shorten it). */
  remotePollMs?: number;
  /** Wait for a GitHub runner before the delegated checks run here (tests shorten it). */
  remoteRunnerWaitMs?: number;
  /** Override the CPU and memory based local check width. */
  concurrency?: number;
  localResources?: { cores: number; availableBytes: () => number };
};

function objectWithKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every((key) => keys.includes(key));
}

/** "." alone selects every file; any other value is a repository-relative file path or a directory prefix ending in "/". */
function validPath(value: unknown): value is string {
  return value === "." || typeof value === "string" && !/[\\\0\r\n]/.test(value) && !/^[A-Za-z]:/.test(value)
    && value.replace(/\/$/, "").split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

async function readConfigSource(path: string): Promise<string | undefined> {
  try {
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!stat) return undefined;
    if (!stat.isFile()) throw new Error("expected a regular file");
    return await readFile(path, "utf8");
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function parseConfig(path: string, source: string): Check[] {
  try {
    const config: unknown = JSON.parse(source);
    if (!objectWithKeys(config, ["version", "checks"]) || config.version !== 1 || !Array.isArray(config.checks)) {
      throw new Error("expected version 1 and a checks array");
    }
    const names = new Set<string>();
    return config.checks.map((entry: unknown, index: number): Check => {
      if (!objectWithKeys(entry, ["name", "paths", "command", "timeoutSeconds"])) throw new Error(`checks[${index}] has unknown fields or is not an object`);
      const { name, paths, command, timeoutSeconds = DEFAULT_TIMEOUT_SECONDS } = entry;
      if (typeof name !== "string" || name.trim() !== name || !name || /[\x00-\x1f\x7f]/.test(name) || names.has(name)) {
        throw new Error(`checks[${index}].name must be a unique, non-empty name`);
      }
      if (!Array.isArray(paths) || paths.length === 0 || !paths.every(validPath)) throw new Error(`check ${name}: paths must contain "." (every file), repository-relative file paths or directory prefixes ending in /`);
      if (!Array.isArray(command) || command.length === 0 || !command.every((arg) => typeof arg === "string" && !arg.includes("\0")) || !command[0].trim()) {
        throw new Error(`check ${name}: command must be a non-empty argv array with an executable`);
      }
      if (typeof timeoutSeconds !== "number" || !Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1) {
        throw new Error(`check ${name}: timeoutSeconds must be a positive integer`);
      }
      names.add(name);
      return { name, paths, command: command as Check["command"], timeoutSeconds };
    });
  } catch (error) {
    throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function matches(paths: readonly string[], file: string): boolean {
  if (process.platform === "win32") file = file.toLowerCase();
  return paths.some((path) => {
    if (path === ".") return true;
    if (process.platform === "win32") path = path.toLowerCase();
    return path.endsWith("/") ? file.startsWith(path) : file === path;
  });
}

// Older v1 runners treat the marker as another literal path and still run the
// directory's check. Only selection interprets it, never candidate or receipt
// matching. A marker cannot override an explicit file or the all-files rule.
export function selectsCheck(paths: readonly string[], file: string): boolean {
  if (!matches(paths, file)) return false;
  if (!paths.includes(`!exclude-file:${file}`) || file.endsWith("/")) return true;
  return paths.includes(".") || paths.some(path => !path.endsWith("/") && matches([path], file));
}

/**
 * Content hashes remembered for one finalize run (real path → full stat identity and hash). A hit needs the same dev, inode,
 * mode, size, ctime and mtime, and only files last changed at least RACY_MARGIN_NS before their read started are stored, the
 * racy-clean rule Git applies to its index: a write in the same timestamp tick as the read is never hidden behind an equal stat.
 */
type HashCache = Map<string, { identity: string; hash: string }>;
const RACY_MARGIN_NS = 2_000_000_000n;

async function fileFingerprint(root: string, path: string, checkPaths: readonly string[], untrackedInput: boolean, cache?: HashCache): Promise<{ value: string; opaque?: true }> {
  const absolute = join(root, path);
  const info = await lstat(absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!info) return { value: "missing" };
  const link = info.isSymbolicLink() ? (await readlink(absolute, { encoding: "buffer" })).toString("base64") : "";
  if (!link && !info.isFile()) return { value: `non-file:${info.mode}`, opaque: true };
  const real = await realpath(absolute).catch((error: NodeJS.ErrnoException) => {
    if (link && error.code === "ENOENT") return undefined;
    throw error;
  });
  const within = real && relative(root, real);
  if (within === undefined || isAbsolute(within) || within === ".." || within.startsWith(`..${sep}`)) {
    // The link itself is known even when its target cannot be treated as a repository input.
    return { value: `${real === undefined ? "dangling" : "external"}:${link}`, ...(link && !untrackedInput && !matches(checkPaths, path) ? {} : { opaque: true }) };
  }
  if (!real) throw new Error("no resolved path");
  const realInfo = await lstat(real, { bigint: true });
  if (!realInfo.isFile()) return { value: `${link}:non-file:${realInfo.mode}`, opaque: true };
  const known = cache?.get(real);
  if (known && known.identity === statIdentity(realInfo)) return { value: `${link}:${realInfo.mode}:${known.hash}` };
  const startedNs = BigInt(Date.now()) * 1_000_000n;
  const handle = await open(real, "r");
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) throw new Error("file type changed while opening it");
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    const after = await lstat(real, { bigint: true });
    if (before.ino !== after.ino || before.dev !== after.dev || before.mode !== after.mode || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs || before.size !== after.size) {
      throw new Error("file changed while being read");
    }
    const digest = hash.digest("hex");
    if (cache && after.ctimeNs < startedNs - RACY_MARGIN_NS && after.mtimeNs < startedNs - RACY_MARGIN_NS) cache.set(real, { identity: statIdentity(after), hash: digest });
    return { value: `${link}:${after.mode}:${digest}` };
  } finally {
    await handle.close();
  }
}

function runtimeFingerprints(cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  const pathKey = process.platform === "win32" ? Object.keys(env).sort().find((key) => key.toUpperCase() === "PATH") : "PATH";
  const path = pathKey === undefined ? undefined : env[pathKey];
  const host = realpath(process.execPath).catch(() => undefined);
  const probes = new Map<string, Promise<string | undefined>>();
  const probe = async (command: string) => {
    try {
      if (path === undefined) return undefined;
      const executable = Bun.which(command, { PATH: path, cwd });
      if (!executable) return undefined;
      const resolved = await realpath(executable);
      const identity = JSON.stringify([executable, resolved, statIdentity(await stat(resolved, { bigint: true }))]);
      let version = probes.get(identity);
      if (!version) {
        const { promise, resolve } = Promise.withResolvers<string | undefined>();
        execFile(executable, ["--version"], { cwd, env, signal, timeout: 2_000, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 4_096 },
          (error, stdout) => {
            const text = stdout.trim();
            resolve(!error && /^v?\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(text) ? text : undefined);
          });
        version = promise;
        probes.set(identity, version);
      }
      const text = await version;
      return text === undefined ? undefined : [identity, text];
    } catch {
      // A failing or unresolvable probe must never turn into evidence for reuse.
      return undefined;
    }
  };
  return async (command: string) => {
    const local = /^(bun|node)(\.exe)?$/i.test(basename(command)) && !/^(bun|node)$/.test(command);
    const [executable, node, bun, direct] = await Promise.all([host, probe("node"), probe("bun"), local ? probe(command) : null]);
    return executable && node && bun && direct !== undefined
      ? [executable, process.versions.node, process.versions.bun, node, bun, direct] : undefined;
  };
}

function statIdentity(info: BigIntStats): string {
  return [info.dev, info.ino, info.mode, info.size, info.ctimeNs, info.mtimeNs].join(":");
}

const installEntries = { ".bin": true, ".bun": true, ".modules.yaml": true, ".package-lock.json": true,
  ".pnpm": true, ".yarn-integrity": true, ".yarn-state.yml": true };

async function installedDependencies(root: string, inputs: Iterable<string>, signal?: AbortSignal) {
  const dirs = new Set<string>();
  for (let dir = root;; dir = dirname(dir)) {
    dirs.add(join(dir, "node_modules"));
    if (dir === dirname(dir)) break;
  }
  for (const path of inputs) {
    if (path.endsWith("/package.json") && !path.includes("\uFFFD")) dirs.add(join(root, dirname(path), "node_modules"));
  }
  const optional = (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  };
  const identity = async (path: string, info: BigIntStats) => {
    const target = info.isSymbolicLink() ? await stat(path, { bigint: true }) : info;
    return statIdentity(target);
  };
  try {
    const hash = createHash("sha256");
    for (const dir of [...dirs].sort()) {
      signal?.throwIfAborted();
      const info = await lstat(dir, { bigint: true }).catch(optional);
      if (!info) continue;
      // Include install metadata and hoisted package manifests, not package payloads
      // or tool caches. Scope folders are the only extra level we enumerate.
      const packages: string[] = [];
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.name.includes("\uFFFD")) return undefined;
        if (Object.hasOwn(installEntries, entry.name)) packages.push(entry.name);
        else if (entry.name.startsWith("@")) {
          for (const name of await readdir(join(dir, entry.name))) {
            if (name.includes("\uFFFD")) return undefined;
            packages.push(`${entry.name}/${name}/package.json`);
          }
        } else if (!entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink())) {
          packages.push(`${entry.name}/package.json`);
        }
      }
      hash.update(JSON.stringify([dir, await identity(dir, info)]));
      packages.sort();
      for (let index = 0; index < packages.length; index += 64) {
        signal?.throwIfAborted();
        const entries = packages.slice(index, index + 64);
        const ids = await Promise.all(entries.map(async (name) => {
          const path = join(dir, name);
          const info = await lstat(path, { bigint: true }).catch(optional);
          return info && identity(path, info);
        }));
        hash.update(JSON.stringify([entries, ids]));
      }
    }
    return hash.digest("hex");
  } catch {
    // Inaccessible or unsupported installed state cannot certify a cached pass.
    return undefined;
  }
}

type ReadGit = (args: string[]) => ReturnType<Exec>;

/** The transaction independently verifies that no refs exist before accepting an unborn HEAD. */
export async function publicationBase(git: ReadGit): Promise<string> {
  const head = await git(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
  if (head.code === 0 && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head.stdout.trim())) return head.stdout.trim();
  if (head.code === 1 && !head.stdout.trim() && !head.stderr?.trim() &&
      (await gitOutput(git, ["symbolic-ref", "-q", "HEAD"])).startsWith("refs/heads/")) return "unborn";
  throw new Error(`Cannot resolve publication HEAD: ${head.stderr || head.stdout || head.code}`);
}

type Snapshot = { hash: string; sourceHash: string; sourceComplete: boolean; receiptHash?: string };

/** Hash raw working bytes rather than `git diff`, which can hide changes behind clean filters and index flags. */
async function fingerprint(
  root: string, files: readonly string[], paths: readonly string[], git: ReadGit,
  signal?: AbortSignal, publication = false, collectReceipt = false, cache?: HashCache,
): Promise<Snapshot | undefined> {
  try {
    const head = await publicationBase(git);
    const [branch, tracked, committed, untracked] = await Promise.all([
      git(["symbolic-ref", "-q", "HEAD"]),
      git(["ls-files", "-v", "--stage", "-z"]),
      head === "unborn" ? undefined : git(["ls-tree", "--full-tree", "--name-only", "-r", "-z", head]),
      git(["-c", "core.untrackedCache=false", "ls-files", "--others", "--exclude-standard", "-z"]),
    ]);
    for (const [index, result] of [branch, tracked, committed, untracked].entries()) {
      if (!result || result.code === 0 || (index === 0 && result.code === 1 && !result.stderr?.trim())) continue;
      if (!publication) return undefined;
      const command = ["symbolic-ref HEAD", "ls-files --stage", "ls-tree HEAD", "ls-files --others"][index];
      throw new Error(`Could not verify publication candidate: git ${command}: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}`);
    }
    // Include HEAD paths even when a deletion is already staged and the path is absent from the index.
    const inputs = new Set([FINALIZE_CHECKS_CONFIG, ...files]);
    let complete = true;
    let sourceComplete = true;
    if (committed) for (const path of committed.stdout.split("\0")) if (path) inputs.add(path);
    for (const entry of tracked.stdout.split("\0")) {
      if (!entry) continue;
      const tab = entry.indexOf("\t");
      if (tab < 2) return undefined;
      if (!entry.slice(0, tab).endsWith(" 0") || entry.startsWith("160000 ", 2)) complete = sourceComplete = false;
      inputs.add(entry.slice(tab + 1));
    }
    const outputs = new Set<string>();
    const extraInputs = new Set<string>();
    for (const path of untracked.stdout.split("\0")) {
      if (!path || inputs.has(path)) continue;
      if (matches(paths, path)) {
        inputs.add(path);
        if (publication) outputs.add(path);
      } else if (collectReceipt) extraInputs.add(path);
    }
    const dependencyState = collectReceipt ? installedDependencies(root, [...inputs, ...extraInputs], signal) : undefined;
    const extraHash = collectReceipt ? createHash("sha256") : undefined;
    const hash = createHash("sha256").update(JSON.stringify([head, branch.stdout.trim(), tracked.stdout, files]));
    const sourceHash = outputs.size ? hash.copy() : undefined;
    const update = (path: string, value: string | null) => {
      const data = JSON.stringify([path, value]);
      // Check selection paths are not a read boundary. This widens the receipt,
      // not the publication source/output classification or transaction checks.
      if (extraInputs.has(path)) extraHash?.update(data);
      else {
        hash.update(data);
        if (!outputs.has(path)) sourceHash?.update(data);
      }
    };
    const ordered: string[] = [];
    for (const path of [...inputs, ...extraInputs].sort()) {
      // The text Git adapter cannot distinguish invalid UTF-8 from U+FFFD. Keep
      // that part opaque instead of dropping the evidence from all other paths.
      if (path.includes("\uFFFD")) {
        complete = false;
        if (!extraInputs.has(path) && !outputs.has(path)) sourceComplete = false;
        update(path, null);
      } else ordered.push(path);
    }
    for (let index = 0; index < ordered.length; index += 32) {
      signal?.throwIfAborted();
      const batch = ordered.slice(index, index + 32);
      const entries = await Promise.allSettled(batch.map((path) => fileFingerprint(root, path, paths, extraInputs.has(path), cache)));
      for (let offset = 0; offset < batch.length; offset++) {
        const entry = entries[offset];
        const path = batch[offset];
        if (entry.status === "rejected" || entry.value.opaque) {
          complete = false;
          if (publication && entry.status === "rejected" && !extraInputs.has(path) && !outputs.has(path)) {
            throw new Error(`Could not verify publication candidate input ${path}: ${String(entry.reason)}`, { cause: entry.reason });
          }
          if (!extraInputs.has(path) && !outputs.has(path)) sourceComplete = false;
        }
        update(path, entry.status === "rejected" ? null : entry.value.value);
      }
    }
    const digest = hash.digest("hex");
    const dependencies = await dependencyState;
    const receiptHash = complete && dependencies !== undefined ? extraHash?.update(digest).update(dependencies).digest("hex") : undefined;
    return { hash: digest, sourceHash: sourceHash?.digest("hex") ?? digest, sourceComplete, receiptHash };
  } catch (error) {
    if (publication || signal?.aborted) throw error;
    // Missing optional cache evidence prevents reuse.
    return undefined;
  }
}

type CommandFailure = { reason: string; refused: boolean; finding?: boolean };

async function runCommand(check: Check, cwd: string, env: NodeJS.ProcessEnv, fd: number, signal?: AbortSignal): Promise<CommandFailure | undefined> {
  if (signal?.aborted) return { reason: "was cancelled", refused: false };
  const win = process.platform === "win32";
  const child = spawn(check.command[0], check.command.slice(1), { cwd, env, stdio: ["ignore", fd, fd], detached: !win, windowsHide: true });
  const pid = child.pid;
  let native: Process | null = null;
  if (!win && pid) {
    try { native = Process.fromPid(pid); } catch { /* The live child/group remains available for direct signalling. */ }
  }
  const { promise: closed, resolve: done } = Promise.withResolvers<CommandFailure | undefined>();
  child.once("error", (error) => done({ reason: `could not start: ${error.message}`, refused: false }));
  child.once("close", (code, by) => done(code === 0 ? undefined : code === null
    ? { reason: `was terminated by ${by ?? "an unknown signal"}`, refused: false }
    : { reason: `exited ${code}`, refused: true, finding: code === FINDING_STATUS }));
  let stopped: CommandFailure | undefined;
  let terminating: Promise<unknown> | undefined;
  let hardKill: ReturnType<typeof setTimeout> | undefined;
  const stop = (reason: string) => {
    if (stopped) return;
    stopped = { reason, refused: false };
    if (!pid || child.exitCode !== null || child.signalCode !== null) return;
    if (win) {
      const { promise, resolve: killed } = Promise.withResolvers<void>();
      terminating = promise;
      execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 5_000 }, (error) => {
        if (error) child.kill("SIGKILL");
        killed();
      });
    } else {
      const graceEnd = performance.now() + TERMINATION_GRACE_MS;
      const signalGroup = (name: NodeJS.Signals) => {
        // Only use a numeric PGID while its leader is still our live child.
        if (child.exitCode !== null || child.signalCode !== null) return;
        try { process.kill(-pid, name); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") child.kill(name);
        }
      };
      const fallback = () => {
        signalGroup("SIGTERM");
        hardKill = setTimeout(() => signalGroup("SIGKILL"), Math.max(0, graceEnd - performance.now()));
      };
      // A stable native reference retains group/tree identity across the grace.
      if (native) terminating = native.terminate({ group: true, gracefulMs: TERMINATION_GRACE_MS }).catch(fallback);
      else fallback();
    }
  };
  const deadline = performance.now() + check.timeoutSeconds * 1_000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    const left = deadline - performance.now();
    if (left <= 0) stop(`timed out after ${check.timeoutSeconds}s`);
    else timer = setTimeout(schedule, Math.min(left, MAX_TIMER_MS));
  };
  const abort = () => stop("was cancelled");
  schedule();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  try {
    const status = await closed;
    await terminating;
    return stopped ?? status;
  } finally {
    clearTimeout(timer);
    clearTimeout(hardKill);
    signal?.removeEventListener("abort", abort);
  }
}

async function gitOutput(git: ReadGit, args: string[]): Promise<string> {
  const result = await git(args);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}`);
  return result.stdout;
}

async function committedConfig(git: ReadGit, head: string): Promise<string | undefined> {
  const entry = (await gitOutput(git, ["ls-tree", head, "--", FINALIZE_CHECKS_CONFIG])).trim();
  if (!entry) return undefined;
  const blob = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(entry)?.[1];
  if (!blob) throw new Error(`${head}:${FINALIZE_CHECKS_CONFIG}: expected a regular file`);
  return gitOutput(git, ["cat-file", "blob", blob]);
}

function sameConfig(a: string | undefined, b: string | undefined): boolean {
  return a === b || a?.replaceAll("\r\n", "\n") === b?.replaceAll("\r\n", "\n");
}

async function excludedPaths(git: ReadGit, files: readonly string[], checkIndexFlags = false): Promise<string[]> {
  const [status, flags] = await Promise.all([
    gitOutput(git, ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
      "status", "--porcelain=v1", "--no-renames", `--untracked-files=${checkIndexFlags ? "all" : "no"}`, "--ignore-submodules=none", "-z"]),
    checkIndexFlags ? gitOutput(git, ["ls-files", "-v", "-z"]) : "",
  ]);
  const paths = new Set(status.split("\0").filter(Boolean).map((line) => line.slice(3)));
  // Skip-worktree and assume-unchanged paths can hide divergence from status.
  for (const entry of flags.split("\0")) if (/^[Sa-z] /.test(entry)) paths.add(entry.slice(2));
  return [...paths].filter((path) => !matches(files, path));
}

// A checkout with installed dependencies occupied 2.9 GiB of unswappable /tmp during a global OOM.
// Keep an explicit temp location and the small index-only path. Never stage inside the source tree.
async function candidateDirectory(root: string, checkout: boolean): Promise<string> {
  const outside = (parent: string) => {
    const path = relative(root, parent);
    return isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`);
  };
  const parent = await realpath(tmpdir());
  if (!outside(parent)) throw new Error("The temporary directory for publication candidates must be outside the repository.");
  const create = (dir: string) => mkdtemp(join(dir, "omp-publication-"));
  if (checkout && process.platform === "linux" && parent === "/tmp" && !process.env.TMPDIR && !process.env.TMP && !process.env.TEMP) {
    const tmpfs = 0x01021994;
    try {
      if ((await statfs(parent)).type === tmpfs) {
        const disk = await realpath("/var/tmp");
        const { type, bavail, bsize } = await statfs(disk);
        if (outside(disk) && type !== tmpfs && bavail * bsize >= 4 * 1024 ** 3) return await create(disk);
      }
    } catch {
      // /var/tmp may be absent or read-only in a sandbox. The normal temp directory must still work.
    }
  }
  return create(parent);
}

async function withCandidate<T>(
  options: Options, root: string, head: string, files: readonly string[], git: ReadGit,
  run: (cwd: string, git: ReadGit, tree: string, cache: string, stageTree: () => Promise<string>) => Promise<T>,
  checkout = true,
): Promise<T> {
  // Resolve the source gitdir before allocating a directory that needs cleanup.
  // Repository-local overrides would redirect writes away from the private index.
  for (const name of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]) {
    if (process.env[name] !== undefined) throw new Error(`Unset ${name} before constructing the publication candidate.`);
  }
  // Windows Git locates the source; native WSL Git creates a POSIX gitdir for native checks.
  const wslWindowsGit = options.git === "git.exe" && process.platform === "linux";
  const gitDir = (await gitOutput(git, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).trim();
  const commonDir = wslWindowsGit ? windowsPathToPosix(gitDir) : gitDir;
  const temp = await candidateDirectory(root, checkout);
  const cwd = join(temp, "candidate");
  const exec = options.exec ?? spawnExec(options.signal);
  const command = wslWindowsGit ? "git" : options.git ?? "git";
  const flags = ["-c", `core.hooksPath=${join(temp, "no-hooks")}`, "-c", "core.fsmonitor=false",
    "-c", "core.sparseCheckout=false", "-c", "core.untrackedCache=false"];
  const repoArgs = [`--git-dir=${commonDir}`, ...flags];
  const candidateGit: ReadGit = (args) => exec(command, [...flags, ...args], { cwd });
  const uncancelled = spawnExec();
  const worktreeGit: ReadGit = (args) => uncancelled(command, [...repoArgs, ...args], { cwd: root });
  let registered = false;
  let failure: unknown;
  try {
    // No checkout/hook sees the wrong tree. Git stages from the source under
    // the same repository config, but only in the candidate's private index.
    const start = head === "unborn" ? ["--orphan", "-b", `candidate-${randomUUID()}`, cwd] : ["--detach", "--no-checkout", cwd, head];
    await gitOutput(worktreeGit, ["worktree", "add", ...start]);
    registered = true;
    options.signal?.throwIfAborted();
    let stage: () => Promise<string>;
    if (wslWindowsGit) {
      // Stage with the same Git that will publish (including Windows filter/EOL config).
      // Pass its private gitdir directly: the temporary checkout's .git file uses POSIX paths.
      const privateDir = (await gitOutput(candidateGit, ["rev-parse", "--absolute-git-dir"])).trim();
      const paths = await Promise.all([privateDir, root].map(async (path) => {
        const converted = await exec("wslpath", ["-w", path], { cwd: root });
        if (converted.code !== 0 || !converted.stdout.trim()) throw new Error(`Could not convert ${path}: ${converted.stderr || converted.stdout}`);
        return converted.stdout.trim();
      }));
      stage = () => gitOutput(git, [`--git-dir=${paths[0]}`, `--work-tree=${paths[1]}`, "-c", "core.fsmonitor=false",
        "-c", "core.sparseCheckout=false", "--literal-pathspecs", "add", "-A", "--", ...files]);
    } else {
      stage = () => gitOutput(candidateGit, [`--work-tree=${root}`, "--literal-pathspecs", "add", "-A", "--", ...files]);
    }
    const stageTree = async () => {
      await gitOutput(candidateGit, ["read-tree", head === "unborn" ? "--empty" : head]);
      await stage();
      return (await gitOutput(candidateGit, ["write-tree"])).trim();
    };
    const tree = await stageTree();
    if (checkout) await gitOutput(candidateGit, ["checkout-index", "--all", "--index"]);
    return await run(cwd, candidateGit, tree, join(temp, "bun-cache"), stageTree);
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    // Cleanup is uncancelled. Preserve the check's log/error even if teardown fails.
    let unregisterError: unknown;
    const remove = ["worktree", "remove", "--force", cwd];
    if (registered || await lstat(join(cwd, ".git")).catch(() => undefined)) {
      await gitOutput(worktreeGit, remove).catch((error) => { unregisterError = error; });
    }
    let directoryError: unknown;
    await rm(temp, { recursive: true, force: true, maxRetries: 2 }).catch((error) => { directoryError = error; });
    if (unregisterError && !directoryError) {
      // The filesystem changed: retry only the owned registry entry after removing its tree.
      unregisterError = undefined;
      await gitOutput(worktreeGit, remove).catch((error) => { unregisterError = error; });
    }
    if (unregisterError || directoryError) {
      const details = [unregisterError, directoryError].filter(Boolean).map(String).join("; ");
      throw new Error(`${failure ? `${failure instanceof Error ? failure.message : String(failure)}\n` : ""}Publication candidate cleanup failed (${temp}): ${details}`, { cause: failure });
    }
  }
}

async function confirmConfiguredWaiver(authorize: AuthorizeWaiver, root: string, reason: string, paths: readonly string[],
  selected: readonly Check[], git: ReadGit, tree: string, source: string | undefined, signal?: AbortSignal) {
  if (!sameConfig(await committedConfig(git, tree), source)) {
    throw new FinalizeChecksRefusal("The configured checks differ from the candidate. Request confirmation again.");
  }
  const entries = await gitOutput(git, ["--literal-pathspecs", "ls-tree", "--full-tree", "-z", tree, "--", ...paths]);
  const fingerprints = new Map<string, string>();
  for (const entry of entries.split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    if (tab < 0) throw new Error("Cannot identify the publication candidate paths.");
    fingerprints.set(entry.slice(tab + 1), entry.slice(0, tab));
  }
  signal?.throwIfAborted();
  let confirmed: boolean;
  try {
    confirmed = await authorize({ gate: "finalize-checks", root, reason,
      files: paths.map(path => ({ path, fingerprint: fingerprints.get(path) ?? "deleted" })),
      checks: selected.map(check => JSON.stringify(check)) });
  } catch (cause) {
    throw new FinalizeChecksRefusal("Could not confirm the configured-check waiver.", { cause });
  }
  signal?.throwIfAborted();
  if (confirmed !== true) throw new FinalizeChecksRefusal("The configured-check waiver needs a stated reason.");
}

export async function runFinalizeChecks(options: Options): Promise<FinalizeChecksResult | undefined> {
  options.signal?.throwIfAborted();
  const configPath = join(options.root, FINALIZE_CHECKS_CONFIG);
  const exec = options.exec ?? spawnExec(options.signal);
  const git: ReadGit = (args) => exec(options.git ?? "git", args, { cwd: options.root });
  const publicationHead = options.publicationCandidate ? await publicationBase(git) : undefined;
  const source = await readConfigSource(configPath);
  const base = publicationHead ?? options.configBase;
  const committed = base === undefined || base === "unborn" ? undefined : await committedConfig(git, base);
  // Integration runs on a checked-out commit, never on an untracked local config.
  if (options.configBase && !publicationHead && (!options.configHead || !sameConfig(await committedConfig(git, options.configHead), source))) {
    throw new Error(`${configPath} differs from the publication candidate. Restore its committed version.`);
  }
  const noChecks = publicationHead ? { checks: [], publicationHead } : undefined;
  if (source === undefined && committed === undefined) return noChecks;
  const paths = typeof options.files === "function" ? await options.files() : options.files;
  const changed = !sameConfig(committed, source);
  if (base && changed && !matches(paths, FINALIZE_CHECKS_CONFIG)) {
    throw new Error(`${FINALIZE_CHECKS_CONFIG} differs from the publication candidate. Include it in the publication or restore its committed version.`);
  }
  const prior = changed && committed !== undefined ? parseConfig(`${base}:${FINALIZE_CHECKS_CONFIG}`, committed) : [];
  const checks = source === undefined ? [] : parseConfig(configPath, source);
  const known = new Set(prior.map(check => JSON.stringify(check)));
  const selectBy = options.selectionPaths?.length ? [...paths, ...options.selectionPaths] : paths;
  const selected = [...prior, ...checks.filter(check => !known.has(JSON.stringify(check)))]
    .filter(check => selectBy.some(file => selectsCheck(check.paths, file)));
  if (!selected.length) return noChecks;
  const waiver = options.waiver?.trim();
  if (waiver && !options.authorizeWaiver) throw new FinalizeChecksRefusal("The configured-check waiver needs the publication tool's waiver handler.");
  await options.authorize?.();

  options.signal?.throwIfAborted();
  const root = await realpath(options.root);
  if (waiver) {
    const confirm = options.authorizeWaiver!;
    if (publicationHead) {
      return withCandidate(options, root, publicationHead, paths, git, async (_cwd, candidateGit, tree, _cache, stageTree) => {
        await confirmConfiguredWaiver(confirm, root, waiver, paths, selected, candidateGit, tree, source, options.signal);
        if (await stageTree() !== tree || await publicationBase(git) !== publicationHead) {
          throw new FinalizeChecksRefusal("The candidate changed during waiver confirmation.");
        }
        return { checks: [], waiver, publicationHead, candidateTree: tree };
      }, false);
    }
    const head = options.configHead;
    if (!options.configBase || !head || (await gitOutput(git, ["rev-parse", "--verify", "HEAD"])).trim() !== head) {
      throw new FinalizeChecksRefusal("No pinned integration candidate for waiver confirmation.");
    }
    await confirmConfiguredWaiver(confirm, root, waiver, paths, selected, git, head, source, options.signal);
    if ((await gitOutput(git, ["rev-parse", "--verify", "HEAD"])).trim() !== head || await readConfigSource(configPath) !== source) {
      throw new FinalizeChecksRefusal("The candidate changed during waiver confirmation.");
    }
    return { checks: [], waiver };
  }
  // A version pin only exempts suites that opted in and have no other matching input.
  // Unpublished manifest changes have a different base; never narrow those or drop the last check.
  const scoped = selected.filter(check => !check.paths.includes("!version-only:package.json") ||
    selectBy.some(file => file !== "package.json" && selectsCheck(check.paths, file)));
  const narrow = base && base !== "unborn" && scoped.length > 0 && scoped.length < selected.length &&
    paths.includes("package.json") && !options.selectionPaths?.includes("package.json");
  const checksFor = async (tree: string) => narrow && await packageVersionOnly(git, base, tree) ? scoped : selected;
  const planned = await planDelegation(options, git, selected, publicationHead);
  const notes: (string | undefined)[] = [planned?.note];
  const withNotes = (result: FinalizeChecksResult): FinalizeChecksResult => {
    const context = [result.candidateContext, ...notes].filter(Boolean).join(" ");
    return context ? { ...result, candidateContext: context } : result;
  };
  const plan = planned?.plan;
  const localOnly = () => runLocalChecks(options, root, git, paths, source, selected, configPath, publicationHead);
  if (!plan && !narrow) return withNotes(await localOnly());
  const delegatedDefinitions = new Set(plan?.checks.map((check) => check.definition));
  const isDelegated = (check: Check) => delegatedDefinitions.has(JSON.stringify(check));
  const gitCommand = options.git ?? "git";
  /** Starts remote verification of exactly this tree; undefined keeps every check local (policy change, or no service before a dispatch). */
  const start = async (tree: string, checks: readonly Check[]): Promise<Delegation | undefined> => {
    if (!plan) return undefined;
    // The job list, its reuse key and the reported results must describe the same checks.
    const definitions = new Set(checks.map(check => JSON.stringify(check)));
    const remote = { ...plan, checks: plan.checks.filter(check => definitions.has(check.definition)) };
    if (!remote.checks.length) return undefined;
    const policy = await candidatePolicyChange(git, plan, tree);
    if (policy) {
      notes.push(policy);
      return undefined;
    }
    const commit = publicationHead ? await candidateCommit(exec, gitCommand, root, tree, publicationHead) : options.configHead!;
    try {
      const handle = await startRemoteVerification(remote, { commit, tree }, { exec, git: gitCommand, root, signal: options.signal, onProgress: options.onProgress, pollMs: options.remotePollMs, runnerWaitMs: options.remoteRunnerWaitMs });
      return { commit, tree, handle, checks };
    } catch (error) {
      if (!(error instanceof RemoteUnavailable) || options.signal?.aborted) throw error;
      notes.push(`Remote candidate checks were unavailable (${error.message}); the checks ran locally.`);
      return undefined;
    }
  };
  /** Runs the local-only checks (on the same tree) while the remote run proceeds; a local failure cancels the remote run. */
  const finish = async (delegation: Delegation, runLocal: (checks: readonly Check[]) => Promise<FinalizeChecksResult>): Promise<FinalizeChecksResult> => {
    const local = delegation.checks.filter((check) => !isDelegated(check));
    let localResult: FinalizeChecksResult | undefined;
    try {
      if (local.length) localResult = await runLocal(local);
    } catch (error) {
      await delegation.handle.cancel();
      throw error;
    }
    let run: RemoteRun;
    try {
      run = await delegation.handle.wait();
    } catch (error) {
      if (error instanceof RemoteUnavailable && !options.signal?.aborted) {
        notes.push(`Remote candidate checks were unavailable (${error.message}); the checks ran locally.`);
        const fallback = await runLocal(delegation.checks.filter(isDelegated));
        const [own, delegated] = [[...localResult?.checks ?? []], [...fallback.checks]];
        return withNotes({ ...fallback, checks: delegation.checks.map((check) => (isDelegated(check) ? delegated : own).shift()!) });
      }
      if (error instanceof RemoteChecksFailed && !options.signal?.aborted) {
        throw new FinalizeChecksRefusal(`${error.message}\nNothing was published. Fix the failing check, then call the publication tool again.`);
      }
      throw error;
    }
    const queue = [...localResult?.checks ?? []];
    const remoteResult = (name: string): CheckResult => ({ name, seconds: run.seconds, reused: run.reused, remote: { runId: run.runId, url: run.url } });
    return withNotes({
      checks: delegation.checks.map((check) => isDelegated(check) ? remoteResult(check.name) : queue.shift()!),
      ...(publicationHead ? { publicationHead, candidateTree: delegation.tree } : {}),
      candidateContext: [localResult?.candidateContext, `Remote candidate checks verified commit ${delegation.commit} (tree ${delegation.tree}) in ${run.url}.`].filter(Boolean).join(" "),
    });
  };
  if (!publicationHead) {
    // Integration: the clean checkout is the rebased commit itself, so its tree is the candidate both sides verify.
    const checks = options.configHead ? await checksFor(options.configHead) : selected;
    const delegation = plan && await start((await gitOutput(git, ["rev-parse", "--verify", `${options.configHead}^{tree}`])).trim(), checks);
    const runLocal = (checks: readonly Check[]) => runSelectedChecks(options, root, paths, source, checks, root, git);
    return delegation ? finish(delegation, runLocal) : withNotes(await runLocal(checks));
  }
  if (selected.every(isDelegated) && !narrow) {
    // The same private-index staging the finalizer repeats under its lock; the finalizer refuses a commit whose tree differs.
    const tree = await withCandidate(options, root, publicationHead, paths, git, async (_cwd, _git, candidateTree) => candidateTree, false);
    const delegation = await start(tree, selected);
    if (!delegation) return withNotes(await localOnly());
    // A fallback after the dispatch checks the tree that was sent, not files edited since.
    return finish(delegation, (checks) => inCandidate(options, root, git, paths, source, configPath, publicationHead, async (run, current) => {
      if (current !== tree) throw new Error("The publication files changed while the remote checks were pending; call the publication tool again.");
      return run(checks, `The checks ran on the materialized candidate tree ${tree}.`);
    }));
  }
  // Local-only checks run on the materialized candidate, never on working bytes that could differ from the tree sent remotely.
  return inCandidate(options, root, git, paths, source, configPath, publicationHead, async (run, tree) => {
    const checks = await checksFor(tree);
    const delegation = await start(tree, checks);
    if (!delegation) {
      return withNotes(await run(checks, checks === scoped ? "Isolated candidate: version-only package.json; other inputs selected suites." : "Checks ran on the isolated candidate."));
    }
    return finish(delegation, (local) => run(local, `The local checks ran on the materialized candidate tree ${tree}.`));
  });
}

type Delegation = { commit: string; tree: string; handle: RemoteHandle; checks: readonly Check[] };

/**
 * The checks the trusted target tip delegates to remote verification (finalize-remote.ts). Without a policy on the target
 * every check stays local and nothing changes.
 */
async function planDelegation(options: Options, git: ReadGit, selected: readonly Check[], publicationHead: string | undefined) {
  const target = options.remoteTarget;
  if (!target || publicationHead === "unborn" || (!publicationHead && !options.configHead)) return undefined;
  return planRemoteChecks({
    git, remote: target.remote, branch: target.branch, trustedBase: target.trustedBase, selected,
    trustedChecks: async (base) => {
      const text = await committedConfig(git, base);
      return text === undefined ? [] : parseConfig(`${base}:${FINALIZE_CHECKS_CONFIG}`, text);
    },
  });
}

// Compare pinned regular blobs only. Unknown input keeps the full selection.
async function packageVersionOnly(git: ReadGit, base: string, tree: string): Promise<boolean> {
  const load = async (ref: string) => {
    const entry = await gitOutput(git, ["ls-tree", "-l", ref, "--", "package.json"]);
    const match = /^100644 blob ([a-f0-9]+)\s+(\d+)\tpackage\.json\n?$/.exec(entry);
    if (!match || Number(match[2]) > 128 * 1024) return;
    const text = await gitOutput(git, ["cat-file", "blob", match[1]!]);
    if (text.includes("\uFFFD") || Buffer.byteLength(text) !== Number(match[2])) return;
    const version = JSON.parse(text)?.version;
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) return;
    const line = `  "version": "${version}"`;
    const prefix = `{\n  "name": "cuelo",\n${line}`;
    if (!text.startsWith(`${prefix}\n`) && !text.startsWith(`${prefix},\n`)) return;
    return { version, rest: text.replace(line, "") };
  };
  try {
    const [a, b] = await Promise.all([load(base), load(tree)]);
    return !!a && !!b && a.version !== b.version && a.rest === b.rest;
  } catch { return false; }
}

async function runLocalChecks(options: Options, root: string, git: ReadGit, paths: readonly string[], source: string | undefined,
  selected: readonly Check[], configPath: string, publicationHead: string | undefined): Promise<FinalizeChecksResult> {
  if (!publicationHead) return runSelectedChecks(options, root, paths, source, selected, root, git);
  const excluded = await excludedPaths(git, paths, true);
  if (!excluded.length) {
    const result = await runSelectedChecks(options, root, paths, source, selected, root, git, "The checks ran on the publication candidate in place; no dirty paths were excluded.");
    if ((await excludedPaths(git, paths)).length) throw new Error("Paths outside the publication changed during the checks; call the publication tool again.");
    return { ...result, publicationHead };
  }
  const context = `The checks ran on an isolated publication candidate. Excluded dirty or index-hidden paths: ${excluded.slice(0, 8).map((path) => JSON.stringify(path)).join(", ")}${excluded.length > 8 ? ` (+${excluded.length - 8} more)` : ""}.`;
  return inCandidate(options, root, git, paths, source, configPath, publicationHead, (run) => run(selected, context));
}

/**
 * Materializes the publication candidate in a disposable worktree and lets `body` run checks there. A disposable worktree is
 * not a sandbox: a refusal is returned only after confirming the checks left the real checkout unchanged.
 */
async function inCandidate<T>(options: Options, root: string, git: ReadGit, paths: readonly string[], source: string | undefined, configPath: string,
  publicationHead: string, body: (run: (checks: readonly Check[], context: string) => Promise<FinalizeChecksResult>, tree: string) => Promise<T>): Promise<T> {
  const sourceHashes: HashCache = new Map();
  const original = await fingerprint(root, paths, [], git, options.signal, false, false, sourceHashes);
  return withCandidate(options, root, publicationHead, paths, git, async (cwd, candidateGit, candidateTree, bunCache) => {
    const candidateSource = await readConfigSource(join(cwd, FINALIZE_CHECKS_CONFIG));
    if (!sameConfig(candidateSource, source)) {
      throw new Error(`${configPath} differs from the materialized publication candidate. Include it in the publication or restore its committed version.`);
    }
    const run = async (checks: readonly Check[], context: string): Promise<FinalizeChecksResult> => {
      let result: FinalizeChecksResult;
      try {
        result = await runSelectedChecks(options, root, paths, candidateSource, checks, cwd, candidateGit, context, candidateTree, bunCache);
      } catch (error) {
        if (!(error instanceof FinalizeChecksRefusal)) throw error;
        const after = await fingerprint(root, paths, [], git, options.signal, false, false, sourceHashes);
        options.signal?.throwIfAborted();
        if (!original?.sourceComplete || !after?.sourceComplete || original.sourceHash !== after.sourceHash) {
          throw new Error(`${error.message}\nThe source checkout changed during the checks or its original state could not be verified.`, { cause: error });
        }
        throw error;
      }
      if (await readConfigSource(configPath) !== source) {
        throw new Error(`${configPath} changed during the checks; call the publication tool again.`);
      }
      return { ...result, publicationHead, candidateTree };
    };
    return body(run, candidateTree);
  });
}

const heavySuites = new Set(["app", "harness-core", "harness-extensions", "private-files"]);

function heavyLocalCheck({ command }: Check): boolean {
  return command[0] === "node" && command[1] === "bin/ci-local.mjs" && command.some(arg => heavySuites.has(arg));
}

// The Linux reading is available physical memory, not free pages or spare swap.
export function localCheckSlots(bytes: number): number {
  const gib = bytes / 1024 ** 3;
  return gib >= 16 ? 4 : gib >= 10 ? 2 : gib >= 5 ? 1 : 0;
}

async function runSelectedChecks(
  options: Options, root: string, files: readonly string[], source: string | undefined, selected: readonly Check[],
  cwd: string, git: ReadGit, candidateContext?: string, candidateTree?: string, bunCache?: string,
): Promise<FinalizeChecksResult> {
  const agentDir = getAgentDir();
  const ledgerDir = resolve(options.ledgerDir ?? (process.env.OMP_FINALIZE_CHECKS_LEDGER || join(agentDir, "finalize-checks-ledger")));
  // OMP_ also names ordinary OpenMP settings (specification 6.0, chapter 4; NESTED in 5.2).
  const openMP = /^OMP_(?:AFFINITY_FORMAT|ALLOCATOR|AVAILABLE_DEVICES|CANCELLATION|DEBUG|DEFAULT_DEVICE|DISPLAY_AFFINITY|DISPLAY_ENV|DYNAMIC|MAX_ACTIVE_LEVELS|MAX_TASK_PRIORITY|NESTED|NUM_TEAMS|NUM_THREADS|PLACES|PROC_BIND|SCHEDULE|STACKSIZE|TARGET_OFFLOAD|TEAMS_THREAD_LIMIT|THREAD_LIMIT|THREADS_RESERVE|TOOL|TOOL_LIBRARIES|TOOL_VERBOSE_INIT|WAIT_POLICY)(?:_ALL|_DEV(?:_\d+)?)?$/i;
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(?:OMP|PI|CUELO|MNEMOPI|EGO_LITE|EGO_BROWSER|PLUGIN_LAB)_/i.test(name) || openMP.test(name)));
  // No ignored paths are transferred. CUELO installs and prepares SDK/native
  // dependencies in cwd; a private Bun cache cannot hardlink back into the source.
  // A check that installs by copying may opt into OMP_FINALIZE_BUN_CACHE, which outlives the
  // candidate (a fresh cache re-downloaded 1,107 packages in 450s on 11-26). Checks that ignore it,
  // including older revisions that patch hardlinked files, keep the disposable cache.
  if (bunCache) {
    delete env.BUN_INSTALL_CACHE_DIR;
    delete env.PWD;
    env.OMP_FINALIZE_BUN_CACHE = join(agentDir, "finalize-checks-bun-cache");
  }
  const envKey = createHash("sha256").update(JSON.stringify(Object.entries(env).sort())).digest("hex");
  if (bunCache) {
    env.BUN_INSTALL_CACHE_DIR = bunCache;
    env.PWD = cwd;
  }
  const runtimeFingerprint = runtimeFingerprints(cwd, env, options.signal);
  // Fresh per run and outside the environment key, so ledger passes stay reusable. ci-local installs and prepares the shared
  // checkout once per run under this value, so concurrent checks neither repeat nor race that install.
  env.OMP_FINALIZE_RUN_ID = randomUUID();
  const cores = options.localResources?.cores ?? availableParallelism();
  const memory = options.concurrency === undefined && process.platform === "linux" && cores >= LOCAL_CHECK_CORES
    ? options.localResources?.availableBytes ?? (() => process.availableMemory()) : undefined;
  const ceiling = cores < LOCAL_CHECK_CORES ? 1 : memory ? 4 : selected.length;
  const width = Math.min(selected.length, Math.max(1, options.concurrency ?? ceiling));
  const results: CheckResult[] = [];
  const seenNames = new Set<string>();
  const verified: { check: Check; fingerprint: string }[] = [];
  let ranAfterVerification = false;
  let logDir: Promise<string> | undefined;
  // One cache for every snapshot of this run: unchanged files are read once, any write gives a new ctime and a fresh read.
  const hashes: HashCache = new Map();
  type Planned = { check: Check; index: number; prior?: Snapshot; key?: string; ledgerFile: string };
  type Ran = Planned & { failure?: CommandFailure; tail: string; seconds: number; log: string };
  const plan = async (check: Check, index: number): Promise<Planned | undefined> => {
    options.signal?.throwIfAborted();
    const [prior, runtime] = await Promise.all([
      fingerprint(cwd, files, check.paths, git, options.signal, options.publicationCandidate, true, hashes),
      runtimeFingerprint(check.command[0]),
    ]);
    options.signal?.throwIfAborted();
    // One named slot, plus one when the other config defines a different check with that name.
    const slot = createHash("sha256").update(JSON.stringify(seenNames.has(check.name) ? [root, check.name, 2] : [root, check.name])).digest("hex");
    seenNames.add(check.name);
    const ledgerFile = join(ledgerDir, slot);
    const key = prior?.receiptHash && runtime && !env.NODE_PATH ? createHash("sha256")
      .update(JSON.stringify([5, envKey, runtime, check, !!options.publicationCandidate, candidateTree ?? null, prior.receiptHash])).digest("hex") : undefined;
    if (key && await readFile(ledgerFile, "utf8").catch(() => undefined) === key) {
      results[index] = { name: check.name, seconds: 0, reused: true };
      verified.push({ check, fingerprint: prior!.hash });
      return undefined;
    }
    return { check, index, prior, key, ledgerFile };
  };
  const execute = async (planned: Planned, signal?: AbortSignal, attempt = ""): Promise<Ran> => {
    logDir ??= (async () => {
      const parent = resolve(options.sessionManager?.getArtifactManager().dir ?? join(agentDir, "artifacts"), "finalize-checks");
      await mkdir(parent, { recursive: true, mode: 0o700 });
      return mkdtemp(join(parent, "run-"));
    })();
    const log = join(await logDir, `${planned.index + 1}${attempt}.log`);
    const handle = await open(log, "wx+", 0o600);
    const started = performance.now();
    let failure: CommandFailure | undefined;
    let tail = "";
    try {
      // An ordering hint only: a successful retry must still pass the whole suite.
      const first = attempt === "-alone" && planned.check.name === "harness-core" && "tail" in planned
        ? /^=== harness-core: failed .*?: Failed: ([\w.-]+\.ts) \(/m.exec(String(planned.tail))?.[1] : undefined;
      failure = await runCommand(planned.check, cwd, first ? { ...env, CUELO_CI_CORE_FIRST: first } : env, handle.fd, signal)
        .catch((error: Error) => ({ reason: `could not start: ${error.message}`, refused: false }));
      if (failure) {
        const size = (await handle.stat()).size;
        const buf = Buffer.allocUnsafe(Math.min(size, TAIL_BYTES));
        const { bytesRead } = await handle.read(buf, 0, buf.length, size - buf.length);
        tail = buf.subarray(0, bytesRead).toString("utf8").trimEnd().split(/\r?\n/).slice(-60).join("\n");
      }
    } finally {
      await handle.close();
    }
    return { ...planned, failure, tail, log, seconds: Math.round(performance.now() - started) / 1_000 };
  };
  const settle = async ({ check, index, prior, key, ledgerFile, failure, tail, seconds, log }: Ran, concurrent: boolean) => {
    if (!failure || failure.refused) options.signal?.throwIfAborted();
    const after = !failure || (failure.refused && !candidateTree)
      ? await fingerprint(cwd, files, check.paths, git, options.signal, options.publicationCandidate, !failure && Boolean(key), hashes)
      : undefined;
    if (!failure || failure.refused) options.signal?.throwIfAborted();
    const changed = prior?.sourceHash !== after?.sourceHash;
    const stable = prior?.sourceComplete && after?.sourceComplete && !changed;
    const changedDetail = `${check.name}'s publication candidate inputs changed during the check. Call the publication tool again when the inputs are stable.`;
    if (failure) {
      const detail = [`${check.name} ${failure.reason} (${seconds}s).`, candidateContext, tail && `Last output:\n${tail}`, `Full log: ${log}`,
        failure.finding && "The same files fail this check again, so it is not rerun and the other checks are not waited for.",
        "Fix the failing check, then call the publication tool again."].filter(Boolean).join("\n");
      if (failure.refused) {
        if (candidateTree || stable) throw new FinalizeChecksRefusal(detail);
        throw new Error(`${detail}\n${changed ? changedDetail : "Could not verify that the publication candidate was unchanged."}`);
      }
      throw new Error(detail);
    }
    results[index] = { name: check.name, seconds, reused: false };
    ranAfterVerification = verified.length > 0;
    if (options.publicationCandidate && (!prior || !after)) throw new Error("Could not verify that the publication candidate was unchanged.");
    if (options.publicationCandidate && changed) {
      if (candidateTree && prior?.sourceComplete && after?.sourceComplete) throw new FinalizeChecksRefusal(changedDetail);
      throw new Error(changedDetail);
    }
    // A check running beside others cannot tell its own writes from theirs, so it may have read inputs mid-change.
    if (concurrent && prior?.hash !== after?.hash) {
      throw new Error(`${check.name}'s working-tree inputs changed while the checks ran concurrently. Call the publication tool again when the inputs are stable.`);
    }
    if (after) verified.push({ check, fingerprint: after.hash });
    if (key && after?.receiptHash === prior?.receiptHash) {
      try {
        await mkdir(ledgerDir, { recursive: true, mode: 0o700 });
        await writeFile(ledgerFile, key, { mode: 0o600 });
      } catch { /* An unwritable cache must not turn a successful check into a failed one. */ }
    }
  };
  // Reserve a slot synchronously with dequeue. A lower reading never stops an admitted check.
  const active = new Set<Planned>();
  const overlapped = new Set<number>();
  let idleSince: number | undefined;
  let wake: AbortController | undefined;
  const take = async (queue: Planned[], signal?: AbortSignal) => {
    while (queue.length) {
      signal?.throwIfAborted();
      const slots = memory ? localCheckSlots(memory()) : width;
      const index = slots === 0 ? queue.findIndex(p => !heavyLocalCheck(p.check)) : 0;
      if (index >= 0 && active.size < Math.max(1, slots)) {
        idleSince = undefined;
        const [entry] = queue.splice(index, 1);
        if (active.size) {
          overlapped.add(entry.index);
          for (const other of active) overlapped.add(other.index);
        }
        active.add(entry);
        return entry;
      }
      if (!active.size) {
        if (idleSince === undefined) {
          idleSince = performance.now();
          options.onProgress?.("Waiting for 5 GiB of available RAM before starting heavy checks.");
        }
        if (performance.now() - idleSince >= 120_000) {
          throw new FinalizeChecksRefusal("Less than 5 GiB of RAM available for 2 minutes. Retry when memory is available.");
        }
      }
      // Recheck periodically during long jobs, but release idle workers immediately on completion.
      wake ??= new AbortController();
      const tick = signal ? AbortSignal.any([signal, wake.signal]) : wake.signal;
      await delay(1_000, undefined, { signal: tick }).catch(error => {
        if (!tick.aborted) throw error;
      });
    }
    return undefined;
  };
  const runAlone = async (entry: Planned, attempt = "") => {
    await take([entry], options.signal);
    try {
      return await execute(entry, options.signal, attempt);
    } finally {
      active.delete(entry);
    }
  };
  if (width === 1) {
    for (const [index, check] of selected.entries()) {
      const planned = await plan(check, index);
      if (planned) await settle(await runAlone(planned), false);
    }
  } else {
    // Every snapshot is taken before any check starts, so no check's writes reach another check's starting state.
    const pending: Planned[] = [];
    for (const [index, check] of selected.entries()) {
      const planned = await plan(check, index);
      if (planned) pending.push(planned);
    }
    // A failure does not stop the other checks: they were not at fault, and the solo rerun below has to wait for them anyway.
    // 12-07: a flaky extension test cancelled harness-core 2 s before it finished, and harness-core then ran again alone (about 100 s).
    // Only an abort, a runner error or a finding stops every check. A finding has no rerun to wait for (12-23: eight of them in
    // ten days cost 20 minutes of waiting, and all seven reruns failed again).
    const stop = new AbortController();
    const forward = () => stop.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", forward, { once: true });
    if (options.signal?.aborted) forward();
    let ran: Ran[];
    try {
      const done: Ran[] = [];
      const workers = await Promise.allSettled(Array.from({ length: Math.min(width, pending.length) }, async () => {
        try {
          while (pending.length && !stop.signal.aborted) {
            const entry = await take(pending, stop.signal);
            if (!entry) return;
            try {
              const result = await execute(entry, stop.signal);
              done.push(result);
              if (result.failure?.finding) stop.abort();
            } finally {
              active.delete(entry);
              wake?.abort();
              wake = undefined;
            }
          }
        } catch (error) {
          if (stop.signal.aborted) return;
          stop.abort();
          throw error;
        }
      }));
      const broken = workers.find((worker) => worker.status === "rejected");
      if (broken) throw broken.reason;
      ran = done.sort((a, b) => a.index - b.index);
    } finally {
      options.signal?.removeEventListener("abort", forward);
    }
    // A check that failed beside others runs once more alone, one at a time. On a loaded PC, timing tests failed under concurrency
    // and passed alone (2026-12-06: four runs, a different test each time). One that fails again alone still refuses publication.
    const finding = ran.find(entry => entry.failure?.finding);
    const retry = finding ? [] : ran.filter(entry => entry.failure && (!memory || overlapped.has(entry.index)));
    if (!options.signal?.aborted && retry.length) {
      const again: Ran[] = [];
      for (const entry of retry) {
        const result = await runAlone(entry, "-alone");
        again.push(result);
        if (result.failure) break;
      }
      ran = [...ran.filter(entry => !retry.includes(entry)), ...again].sort((a, b) => a.index - b.index);
    }
    const failed = finding ?? ran.find((entry) => entry.failure);
    // Passing checks are settled and recorded for reuse even when another check failed; that failure is still what is reported.
    for (const entry of ran) {
      if (entry === failed) continue;
      if (failed) await settle(entry, ran.length > 1).catch(() => undefined);
      else await settle(entry, ran.length > 1);
    }
    if (failed) await settle(failed, true);
  }
  // Subsequent checks can touch inputs of earlier checks. Do not publish based on a stale pass.
  if (ranAfterVerification) {
    for (const entry of verified) {
      if ((await fingerprint(cwd, files, entry.check.paths, git, options.signal, false, false, hashes))?.hash !== entry.fingerprint) {
        throw new Error(`${entry.check.name}'s working-tree inputs changed after it passed. Call the publication tool again when the inputs are stable.`);
      }
    }
  }
  options.signal?.throwIfAborted();
  const configPath = join(cwd, FINALIZE_CHECKS_CONFIG);
  if (await readConfigSource(configPath) !== source) {
    throw new Error(`${configPath} changed during the checks; call the publication tool again.`);
  }
  return { checks: results, candidateContext };
}

export function finalizeChecksNote(result?: FinalizeChecksResult): string {
  if (!result) return "";
  if (result.waiver) return `Finalize checks waived by explicit user instruction: ${result.waiver}.`;
  if (!result.checks.length) return "";
  return `Finalize checks: ${result.checks.map(({ name, seconds, reused, remote }) => remote
    ? `${name} passed in GitHub Actions run ${remote.runId}${reused ? " (reused for the identical candidate tree)" : ` (${seconds}s)`}`
    : reused ? `${name} reused` : `${name} ran (${seconds}s)`).join("; ")}.`
    + (result.candidateContext ? ` ${result.candidateContext}` : "");
}
