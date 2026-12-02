import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { selectGitExecutor } from "../tools/git-finalizer/wsl-git";
import { messageText } from "../cuelo-plugins/requirement-carry/requirement-carry";
import { extractGuardBlock, isPathOwned, parseOwnedPaths, readGuardField } from "./command-guard/task-guard";
import { chainOf, collectChanges, currentInputBlobs, deltaBlockReason, detectMarkers, isCodeFile, isDocFile, isGateTarget, isTestFile, ledgerPath, passedResolvesInRoot, reviewRequirements, reviewSize, sizeRequiresReview, trivialSincePass, type Exec } from "./lib/cross-review";
import { readCrossReviewRecords, type CrossReviewFile } from "./lib/routing-ledger";

const MODE = "thin-main-mode";
const VERIFIER_POLICY = "thin-main-verifier-policy";
const BASELINE = "thin-main-maker-baseline";
const GUIDANCE = "Dispatch a Maker with task and a TASK_GUARD brief. Keep review resolution and git_finalize with Main.";
const SWARM_BODY = `Parallelize only independent slices.
Profiles: light NORMAL_DEEPSEEK; medium NORMAL_SONNET; heavy HARD_CODE_SOL / NORMAL_SOL; redesign HARD_ASTRA; explorer DeepSeek Flash (NORMAL_DEEPSEEK).
For 3+ gated code files, 50+ changed gated lines, a gate marker, or HIGH_RISK: yes, the authoring Maker runs cross_review (review) with its own selector, acceptance and checks. Also dispatch a separate Verifier: NORMAL_ASTRA for Anthropic/DeepSeek authors, NORMAL_OPUS for OpenAI authors. Give it a read-only TASK_GUARD brief with a unique cwd-relative verification report file in OWNED_PATHS, never the implementation paths. Have it run the declared acceptance checks on the frozen revision and report findings and evidence. Main resolves and finalizes.
Makers return concise results, evidence and artifact paths. Judge those without re-reading their work.`;
type Level = "off" | "on" | "small" | "strict";
// 2026-12-02 user decision: Main's direct-work ceiling is the existing cross-review gate, not a separate small-work limit.
const STRICT_GUIDANCE = `Thin Main is STRICT: coordinate only. Dispatch routine work too; prefer one Maker with ordered steps. ${SWARM_BODY}`;
const SMALL_GUIDANCE = `Thin Main is SMALL: do small work yourself; dispatch a Maker for the rest. Direct: docs, CHANGELOG, HANDOFF, config values and version bumps, or uncommitted code below the existing cross-review size threshold (fewer than 3 gated files and fewer than 50 changed gated lines, no gate marker, not high-risk). Main can write or edit throwaway files at literal absolute temp paths outside every Git worktree and run worktree-neutral Git commands (fetch, ls-remote, log, status, show, diff, rev-parse). Shell-based repo writes still go to a Maker.
${SWARM_BODY.split("\n").slice(1).join("\n")}`;
type VerifierPolicy = "gated" | "conditional";
const CONDITIONAL_VERIFIER = "Experimental conditional Verifier policy: always dispatch a separate Verifier for HIGH_RISK: yes, trust-boundary changes, external side effects or compatibility-breaking changes. For other gated changes, skip it only if the author's review and focused checks provide execution evidence for every acceptance condition and no integration risk remains. An unverified acceptance condition or remaining integration risk requires a Verifier.";
const conditionalGuidance = (guidance: string) => guidance.replace(
  "Also dispatch a separate Verifier: ",
  `${CONDITIONAL_VERIFIER} Verifier profiles: `,
);
type Manager = ExtensionContext["sessionManager"];
type Baseline = { root: string; files: [string, string][] };
type Call = { toolName: string; input: unknown };

function entryData(manager: Manager, type: string): unknown {
  const entry = manager.getBranch().findLast((item) => item.type === "custom" && item.customType === type);
  return entry?.type === "custom" ? entry.data : undefined;
}

function verifierPolicy(manager: Manager): VerifierPolicy {
  return (entryData(manager, VERIFIER_POLICY) ?? process.env.OMP_VERIFIER_POLICY) === "conditional" ? "conditional" : "gated";
}

// An unset or unrecognized OMP_THIN_MAIN returns undefined: Main then uses the default small level and
// non-Main sessions stay off. Unknown values are never treated as off; the eval runner rejects them instead.
function envLevel(): Level | undefined {
  switch (process.env.OMP_THIN_MAIN) {
    case "0":
    case "off": return "off";
    case "1": return "on";
    case "small": return "small";
    case "strict": return "strict";
  }
}

function mainLevel(manager: Manager): Level {
  const entry = entryData(manager, MODE);
  if (entry === "strict") return "strict";
  if (entry === "small") return "small";
  if (entry === true) return "on";
  return entry == null ? envLevel() ?? "small" : "off";
}

async function makerEnabled(manager: Manager): Promise<boolean> {
  if (entryData(manager, BASELINE) !== undefined) return true;
  // The task executor sets parentSession to the parent transcript on child creation and revive.
  // Never infer this from a model message, the cwd, or another open Main session.
  const parentFile = manager.getHeader()?.parentSession;
  if (!parentFile || !isAbsolute(parentFile)) return (envLevel() ?? "off") !== "off";
  const { SessionManager } = await import("@oh-my-pi/pi-coding-agent");
  try {
    const parent = await SessionManager.open(parentFile, undefined, undefined, { throwIfMissing: true });
    return mainLevel(parent) !== "off";
  } catch {
    // An unavailable parent does not opt an ordinary Maker in. A Maker that
    // already captured its Thin Main baseline above does not rely on the parent.
    return (envLevel() ?? "off") !== "off";
  }
}

function ownBrief(ctx: ExtensionContext) {
  const first = ctx.sessionManager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "user" && !entry.message.synthetic && !entry.message.steering);
  const text = first?.type === "message" ? messageText(first.message) : "";
  const block = extractGuardBlock(text)?.block ?? "";
  return { owned: parseOwnedPaths(readGuardField(block, "OWNED_PATHS")), isolated: /^ISOLATED:[\t ]*(?:yes|true)[\t ]*$/im.test(text), highRisk: /^HIGH_RISK:[\t ]*(?:yes|true)[\t ]*$/im.test(text) };
}

// A publication candidate or hook may export GIT_DIR and friends; the probes locate the repository from cwd only.
const GIT_LOCATION_ENV = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX"];
function gitExec(signal: AbortSignal): Exec {
  const decode = async (stream: ReadableStream<Uint8Array>) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(await new Response(stream).arrayBuffer());
  return async (command, args, options) => {
    const env = { ...process.env };
    for (const name of GIT_LOCATION_ENV) delete env[name];
    // The guard reads git stderr ("not a git repository"); force the C locale so a translated message cannot turn it into an error.
    for (const name of ["LC_ALL", "LANGUAGE"]) delete env[name];
    env.LC_ALL = "C";
    try {
      const child = Bun.spawn([command, ...args], { cwd: options.cwd, env, stdout: "pipe", stderr: "pipe", stdin: options.stdin ?? "ignore", signal });
      const [stdout, stderr, code] = await Promise.all([decode(child.stdout), decode(child.stderr), child.exited]);
      return { code, stdout, stderr };
    } catch (error) {
      return { code: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
    }
  };
}

async function worktree(cwd: string, owned?: readonly string[], nonDoc = false) {
  const git = await selectGitExecutor(cwd);
  const exec = gitExec(AbortSignal.timeout(10_000));
  const rootResult = await exec(git.command, ["rev-parse", "--show-toplevel"], { cwd });
  if (rootResult.code !== 0) {
    if (/not a git repository/i.test(rootResult.stderr ?? "")) return undefined;
    throw new Error(rootResult.stderr?.trim() || "Cannot resolve the Git worktree.");
  }
  const root = git.toPosix(rootResult.stdout.replace(/\r?\n$/, ""));
  const status = await exec(git.command, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root });
  if (status.code !== 0) throw new Error(status.stderr?.trim() || "Cannot read Git status.");
  const paths = status.stdout.split("\0").filter((entry) => entry.length > 3).map((entry) => entry.slice(3)).filter((path) => {
    if (!isCodeFile(path) && path !== ".finalize-checks.json" && !(nonDoc && !isDocFile(path))) return false;
    if (!owned) return true;
    const local = relative(cwd, join(root, path)).split(sep).join("/");
    return local !== ".." && !local.startsWith("../") && !isAbsolute(local) && isPathOwned(owned, local);
  });
  const changes = paths.length ? (await collectChanges(exec, git.command, root, paths)).changed : [];
  return { root, git: git.command, exec, changes };
}

// Brief text alone is forgeable. An isolated Maker is a different Git worktree of the same repository
// than the parent Main session; a shared-checkout Maker resolves to the parent's root and never qualifies.
async function isolatedFromParent(manager: Manager, tree: Worktree): Promise<boolean> {
  const parentFile = manager.getHeader()?.parentSession;
  if (!parentFile || !isAbsolute(parentFile)) return false;
  try {
    const { SessionManager } = await import("@oh-my-pi/pi-coding-agent");
    const parentCwd = (await SessionManager.open(parentFile, undefined, undefined, { throwIfMissing: true })).getHeader()?.cwd;
    if (!parentCwd || !isAbsolute(parentCwd)) return false;
    const gitOut = async (cwd: string, ...args: string[]) => {
      const result = await tree.exec(tree.git, args, { cwd });
      return result.code === 0 ? resolve(result.stdout.trim()) : undefined;
    };
    const [parentRoot, parentCommon, common] = await Promise.all([
      gitOut(parentCwd, "rev-parse", "--path-format=absolute", "--show-toplevel"),
      gitOut(parentCwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
      gitOut(tree.root, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    ]);
    return !!parentRoot && !!parentCommon && parentCommon === common && parentRoot !== resolve(tree.root);
  } catch { return false; }
}

type Worktree = NonNullable<Awaited<ReturnType<typeof worktree>>>;

type Target = { path: string; text: string };

// Paths and added text of an edit/write call; an edit body line before any `[path#TAG]` header has no owner.
function editTargets({ toolName, input }: Call): Target[] | undefined {
  const args = (input ?? {}) as { path?: unknown; content?: unknown; input?: unknown };
  const direct = typeof args.path === "string" ? args.path : undefined;
  if (toolName === "write") return direct && typeof args.content === "string" ? [{ path: direct, text: args.content }] : undefined;
  if (toolName !== "edit" || typeof args.input !== "string") return undefined;
  const text = new Map<string, string[]>();
  let current = direct;
  for (const line of args.input.split(/\r?\n/)) {
    const header = /^\[(.+?)#[0-9A-Fa-f]{4}\]/.exec(line);
    if (header) { current = header[1]!; continue; }
    const trimmed = line.trim();
    if (!trimmed || trimmed === "*** Begin Patch" || trimmed === "*** End Patch") continue;
    if (!current) return undefined;
    text.set(current, [...(text.get(current) ?? []), line]);
  }
  const targets = [...text].map(([path, lines]) => ({ path, text: lines.join("\n") }));
  return targets.length ? targets : undefined;
}

// The lines a call adds and removes: a write is diffed against the file on disk; an edit adds its non-operator body lines and removes the lines of each range it names.
function churn(call: Call, target: Target & { rel: string }, root: string) {
  let old: string[] = [];
  try { old = readFileSync(join(root, target.rel), "utf8").replace(/\r?\n$/, "").split(/\r?\n/); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (call.toolName === "write") {
    const next = target.text.replace(/\r?\n$/, "").split(/\r?\n/);
    const left = new Map<string, number>();
    for (const line of old) left.set(line, (left.get(line) ?? 0) + 1);
    const added = next.filter((line) => { const n = left.get(line) ?? 0; if (n) left.set(line, n - 1); return !n; });
    const removed = [...left].flatMap(([line, n]) => Array<string>(n).fill(line));
    return { added, removed };
  }
  const added = target.text.split("\n").filter((line) => !/^\s*(?:PUT|CUT|REM|MV)\b/.test(line)).map((line) => line.replace(/^\+/, ""));
  const removed: string[] = [];
  for (const range of target.text.matchAll(/^\s*\w+\s+\S*?(\d+)\.=(\d+)/gm)) {
    const from = Number(range[1]);
    const to = Number(range[2]);
    removed.push(...Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => old[from - 1 + i] ?? ""));
  }
  return { added, removed };
}

// Real location of a path that may not exist yet: realpath of its nearest existing ancestor plus the missing tail.
function realish(path: string): string {
  const tail: string[] = [];
  for (let current = path; ; current = dirname(current)) {
    try { return join(realpathSync(current), ...tail.reverse()); } catch { tail.push(basename(current)); }
    if (dirname(current) === current) return path;
  }
}

function inside(root: string, path: string): boolean {
  const rel = relative(realish(root), realish(path));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const LITERAL_TEMP_HINT = process.platform === "win32"
  ? "For throwaway evidence, use a literal drive-absolute path under the system temp directory, with forward slashes."
  : "For throwaway evidence, use a literal /tmp path (or an absolute path under the system temp directory), not a relative or computed target.";
const SMALL_TEMP_REFUSAL = `Main may not use shell/eval to change the repository. ${LITERAL_TEMP_HINT}`;

// Throwaway files: absolute targets under a temp root (os.tmpdir(), /tmp, the session artifact dir) that resolve, symlinks included,
// outside every Git worktree. Such rm/rmdir/touch/mkdir pieces and redirect/tee sinks are neutralised before Main's write classifier runs.
const TEMP_UNSAFE = /['"\\$`(){}]/;
const TEMP_SINK = /(?<![<>=])(?:&|\d*)>>?\|?[ \t]*(?![ \t>&=])([^ \t\r\n;&|]+)|(?:^|[;&|\n])\s*tee\b([^;&|\n]*)/g;

async function inGitWorktree(dir: string): Promise<boolean> {
  let current = dir;
  while (!lstatExists(current)) { const up = dirname(current); if (up === current) return true; current = up; }
  const git = await selectGitExecutor(current);
  const result = await gitExec(AbortSignal.timeout(10_000))(git.command, ["rev-parse", "--show-toplevel"], { cwd: current });
  return !(result.code !== 0 && /not a git repository/i.test(result.stderr ?? ""));
}

function lstatExists(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}

// Where an operation on `path` really lands: follows a final symlink chain (dangling ones included), then resolves the ancestors.
// A link text holding `..` cannot be resolved lexically, so it lands nowhere safe ("/").
function landing(path: string): string {
  for (let hops = 0; hops < 40; hops++) {
    try {
      if (!lstatSync(path).isSymbolicLink()) break;
      const text = readlinkSync(path);
      if (/(?:^|\/)\.\.(?:\/|$)/.test(text)) return "/";
      path = resolve(realish(dirname(path)), text);
    } catch { break; }
  }
  return realish(path);
}

// A recursive delete is safe only when the whole subtree was examined and holds no repository. Anything unexamined counts as one.
function holdsRepository(dir: string): boolean {
  let budget = 20000;
  const walk = (path: string): boolean => {
    let entries: import("node:fs").Dirent[];
    try { entries = readdirSync(path, { withFileTypes: true }); } catch { return true; }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name.includes("\uFFFD") || --budget < 0) return true;
      if (entry.isDirectory() && walk(join(path, entry.name))) return true;
    }
    return false;
  };
  try { return lstatSync(dir).isDirectory() ? walk(dir) : false; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}

const RM_FLAGS = new Map<string, RegExp>([["rm", /^-[fFrRvd]+$|^--(?:force|recursive|verbose)$/], ["rmdir", /^-v$/], ["mkdir", /^-[pv]+$|^--(?:parents|verbose)$/], ["touch", /^$/]]);

async function tempExempt(call: Call, ctx: ExtensionContext): Promise<Call> {
  const original = ((call.input ?? {}) as { command?: string }).command ?? "";
  if (call.toolName !== "bash" || TEMP_UNSAFE.test(original) || /\bshopt\b|\bset\s+[-+]O|GLOBIGNORE/.test(original) || !/\/|\btee\b/.test(original)) return call;
  const roots = [tmpdir(), "/tmp", (ctx.sessionManager as { getArtifactsDir?: () => string | null | undefined }).getArtifactsDir?.()]
    .filter((root): root is string => !!root).map(realish);
  // One concrete path: strictly inside a temp root both by its own location and by where it lands, outside every worktree.
  const safe = async (target: string, writing: boolean): Promise<boolean> => {
    if (!isAbsolute(target) || /(?:^|\/)\.\.(?:\/|$)/.test(target) || /[*?[\]{}<>]/.test(target)) return false;
    const spots = [realish(dirname(target)), landing(target)];
    if (!roots.some((root) => inside(root, spots[0]!) && inside(root, spots[1]!) && spots[1] !== root)) return false;
    if (writing) try { if (lstatSync(spots[1]!).isFile() && lstatSync(spots[1]!).nlink > 1) return false; } catch { /* new file */ }
    for (const spot of spots) {
      let isDir = false;
      try { isDir = lstatSync(spot).isDirectory(); } catch { /* missing: judge its parent */ }
      if (await inGitWorktree(isDir ? spot : dirname(spot))) return false;
    }
    return true;
  };
  // A basename glob is expanded here, so every entry the shell would pick is checked itself; no match leaves the literal name.
  const expand = (path: string): string[] | undefined => {
    if (!/[*?[\]]/.test(path)) return [path];
    if (/[*?[\]{}]/.test(dirname(path)) || /[[\]{}]/.test(basename(path)) || /(?:^|\/)\.\.(?:\/|$)/.test(path)) return undefined;
    // dot:true makes the match set a superset of what Bash picks with or without dotglob; no match fails closed.
    try { const found = [...new Bun.Glob(basename(path)).scanSync({ cwd: dirname(path), onlyFiles: false, dot: true })].map((name) => join(dirname(path), name)); return found.length && !found.some((name) => name.includes("\uFFFD")) ? found : undefined; } catch { return undefined; }
  };
  const pieces = original.split(/(;|&&|\n)/);
  for (let index = 0; index < pieces.length; index += 2) {
    const piece = pieces[index]!;
    const tokens = piece.trim().split(/\s+/);
    const name = tokens[0] ?? "";
    const allowed = RM_FLAGS.get(name);
    if (allowed && !/[|&<>]/.test(piece)) {
      const operands: string[] = [];
      const flags: string[] = [];
      let ended = false;
      for (const token of tokens.slice(1)) {
        if (!ended && token === "--") ended = true;
        else if (!ended && token.startsWith("-")) { if (operands.length) flags.push("-!"); else flags.push(token); }
        else operands.push(token);
      }
      const recursive = flags.some((flag) => /^-[a-zA-Z]*[rR]|^--recursive$/.test(flag));
      let ok = operands.length > 0 && flags.every((flag) => allowed.test(flag));
      for (const operand of operands) {
        const paths = ok ? expand(operand) : undefined;
        if (!paths) { ok = false; break; }
        for (const path of paths) if (ok) ok = await safe(path, name === "touch") && !(recursive && holdsRepository(landing(path)));
      }
      if (ok) pieces[index] = "true";
      continue;
    }
    let next = piece;
    for (const sink of piece.matchAll(TEMP_SINK)) {
      const targets = sink[1] ? [sink[1]] : (sink[2] ?? "").trim().split(/\s+/).filter((item) => item && !item.startsWith("-"));
      for (const target of targets) if (target !== "/dev/null" && await safe(target, true)) next = next.replace(new RegExp(`(?<![^ \\t>|])${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=[ \\t;&|]|$)`, "g"), "/dev/null");
    }
    pieces[index] = next;
  }
  return { ...call, input: { ...(call.input as object), command: pieces.join("") } };
}

// SMALL accepts a narrow literal grammar, never expanded shell input. In
// particular, an earlier segment cannot create a symlink for a later target.
const SMALL_WORD = /(?:[^\s'"\\$`();&|<>#*?\[\]{}]+|'[^']*'|"(?:[^"\\$`]|\\[^\r\n])*")+/y;
const SMALL_OPERATOR = /(?:[0-9]+>&[0-9]+|(?:&|[0-9]*)>>?\|?|<>|>&|&&|\|\||[;|\n])/y;
const READ_COMMANDS = new Set(["cat", "ls", "which", "pwd", "stat", "wc", "head", "tail", "true", "false", ":"]);
const SMALL_FLAGS = new Map([...RM_FLAGS,
  ["touch", /^-(?:[acm]+|d|t)$|^--(?:no-create|date(?:=.*)?|time=(?:access|atime|use|modify|mtime))$/],
  ["truncate", /^-[cos]$|^--(?:no-create|io-blocks|size(?:=.*)?)$/],
  ["cp", /^-[fnv]+$|^--(?:force|no-clobber|verbose)$/],
  ["mv", /^-[fnv]+$|^--(?:force|no-clobber|verbose)$/],
  ["tee", /^-[ai]+$|^--(?:append|ignore-interrupts)$/],
]);
type TempTarget = { path: string; recursive?: boolean; directory?: boolean; regular?: boolean; existingFile?: boolean; transferName?: string; sink?: boolean };

const GIT_QUERY_FLAGS = /^(?:--(?:stat|shortstat|numstat|name-only|name-status|summary|oneline|decorate(?:=(?:short|full|no))?|graph|no-patch|patch|quiet|cached|staged|no-ext-diff|no-textconv|(?:format|author|committer|since|until|after|before|grep)=.*|pretty(?:=.*)?|max-count=\d+|unified=\d+)|-[pnq]|-\d+)$/;
const GIT_WRAPPERS = new Set(["command", "env", "exec", "nice", "nohup", "sudo", "time", "timeout", "!"]);

function neutralGit(words: readonly string[], cwd: string, remotes: { cwd: string; name: string }[]): boolean {
  let index = 1, noPager = false, changedDir = false;
  while (true) {
    if (words[index] === "--no-pager" && !noPager) {
      noPager = true;
      index++;
    } else if (words[index] === "-C" && !changedDir) {
      const dir = words[index + 1];
      if (!dir || /^[-~]/.test(dir) || dir.split(/[\\/]/).includes("..")) return false;
      cwd = resolve(cwd, dir);
      changedDir = true;
      index += 2;
    } else break;
  }
  const command = words[index++];
  const args = words.slice(index);
  if (command === "status" || command === "rev-parse") return true;
  if (command === "fetch" || command === "ls-remote") {
    const flags = command === "fetch"
      ? /^(?:-[qv]|--(?:quiet|prune|tags|all|dry-run|no-tags))$/
      : /^(?:-q|--(?:heads|tags|refs))$/;
    let operands = false;
    for (const arg of args) {
      if ((command === "fetch" || !operands) && flags.test(arg)) continue;
      if (!arg || arg.startsWith("-")) return false;
      if (command === "fetch" && !operands) {
        const named = /^[\w][\w.-]*$/.test(arg);
        const url = /^(?:https|ssh):\/\/[^/\s:][^\s]*$/.test(arg);
        const scp = /^[\w][\w.-]*@(?:[\w][\w.-]*|\[[0-9a-f:.]+\]):[^:\s][^\s]*$/i.test(arg);
        if (!named && !url && !scp) return false;
        if (named) remotes.push({ cwd, name: arg });
      } else if (arg.includes(":") || (command === "fetch" && arg === "tag")) return false;
      operands = true;
    }
    return true;
  }
  if (command !== "log" && command !== "show" && command !== "diff") return false;
  for (const arg of args) {
    if (arg === "--") return true;
    if (arg.startsWith("-") && !GIT_QUERY_FLAGS.test(arg)) return false;
  }
  return true;
}

// Treat one literal cat heredoc body as data; leave its output redirect for the shell target checker.
function literalHeredoc(command: string): string | undefined {
  if (!command.includes("<<")) return command;
  const first = command.indexOf("\n");
  if (first < 0) return command;
  const opener = command.slice(0, first);
  const cat = /^[ \t]*cat[ \t]+/.exec(opener);
  if (!cat) return command;
  let index = cat[0].length;
  const redirect = /^>>?[ \t]*/.exec(opener.slice(index));
  if (redirect) {
    SMALL_WORD.lastIndex = index + redirect[0].length;
    if (!SMALL_WORD.exec(opener)) return command;
    index = SMALL_WORD.lastIndex;
    while (opener[index] === " " || opener[index] === "\t") index++;
  }
  const marker = /^<<[ \t]*(?:'(\w+)'|"(\w+)"|(\w+))(?=[ \t>&|;]|$)/.exec(opener.slice(index));
  if (!marker) return command;
  const bodyAndTail = command.slice(first + 1);
  const end = new RegExp(`(?:^|\\n)${marker[1] ?? marker[2] ?? marker[3]}(?=\\n|$)`).exec(bodyAndTail);
  if (!end || (marker[3] && /[$`\\]/.test(bodyAndTail.slice(0, end.index)))) return;
  return `${opener.slice(0, index)}${opener.slice(index + marker[0].length)}${bodyAndTail.slice(end.index + end[0].length)}`;
}

function shellTempTargets(command: string, strictRecipe: boolean, cwd: string) {
  const targets: TempTarget[] = [];
  const remotes: { cwd: string; name: string }[] = [];
  let changesDir = false;
  let words: string[] = [];
  const literal = (word: string) => word.replace(/'([^']*)'|"([^"]*)"/g, (_m, single, double) => single ?? double);
  function finish(): boolean {
    const [name = "", first = ""] = words;
    const program = literal(name);
    if (program === "git") return neutralGit(words.map(literal), cwd, remotes);
    const directoryCommand = /^(?:cd|pushd|popd)$/;
    if (directoryCommand.test(program) || ((program === "builtin" || program === "command") &&
        words.slice(1).some((word) => directoryCommand.test(literal(word))))) changesDir = true;
    if (basename(program) === "git") return false;
    // Do not let wrappers hide a Git command from the subcommand checks.
    if ((GIT_WRAPPERS.has(basename(program)) || /^[A-Za-z_]\w*=/.test(program)) &&
        words.slice(1).some((word) => basename(literal(word)) === "git")) return false;
    if (!strictRecipe) return true;
    const flags = SMALL_FLAGS.get(name);
    if (!flags) return !name || READ_COMMANDS.has(name) ||
      name === "echo" ||
      (name === "printf" && (() => {
        const format = literal(first === "--" ? words[2] ?? "" : first);
        return !format.startsWith("-") && !/%[#0+ '.\d*-]*n/.test(format);
      })());
    const operands: string[] = [];
    let ended = false, recursive = false;
    for (let index = 1; index < words.length; index++) {
      const word = literal(words[index]!);
      if (!ended && word === "--") { ended = true; continue; }
      if (!ended && word.startsWith("-")) {
        if (operands.length || !flags.test(word)) return false;
        if (name === "rm" && /^-[a-zA-Z]*[rR]|^--recursive$/.test(word)) recursive = true;
        if ((name === "touch" && ["-d", "-t", "--date"].includes(word)) ||
            (name === "truncate" && ["-s", "--size"].includes(word))) {
          if (++index >= words.length) return false;
        }
      } else operands.push(word);
    }
    if (name === "cp" || name === "mv") {
      if (operands.length !== 2) return false;
      targets.push({ path: operands[0]!, existingFile: true }, { path: operands[1]!, transferName: basename(operands[0]!) });
    } else {
      if (!operands.length && name !== "tee") return false;
      targets.push(...operands.map((path) => ({ path, recursive, directory: name === "mkdir", sink: name === "tee" })));
    }
    return true;
  }
  let redirect = false;
  for (let index = 0; index < command.length;) {
    if (command[index] === " " || command[index] === "\t") { index++; continue; }
    SMALL_OPERATOR.lastIndex = SMALL_WORD.lastIndex = index;
    const operator = SMALL_OPERATOR.exec(command)?.[0];
    const word = operator ? undefined : SMALL_WORD.exec(command)?.[0];
    if (operator) {
      if (redirect) return;
      if (/^[;&|\n]/.test(operator) && !operator.startsWith("&>")) {
        if (!finish()) return;
        words = [];
      } else if (!/^\d+>&\d+$/.test(operator)) redirect = true;
    } else if (word) {
      if (redirect) { targets.push({ path: literal(word), sink: true }); redirect = false; }
      else words.push(word);
    } else return;
    index += (operator ?? word)!.length;
  }
  if (!redirect && finish() && (!changesDir || !remotes.length)) return { targets, remotes };
}

// For SMALL, refuse links below the canonical temp root, special files, and
// hard links: lexical siblings can change between segments of a command.
async function smallTempTargets(targets: readonly TempTarget[]): Promise<boolean> {
  // A directory creation can change a later source's type through a second
  // spelling of the same location. Require it in a separate recipe.
  if (targets.some((target) => target.existingFile) && targets.some((target) => target.directory)) return false;
  const windows = process.platform === "win32";
  const roots = (windows ? [tmpdir()] : [...new Set([tmpdir(), "/tmp"])]).flatMap((root) => {
    const real = resolve(realish(root));
    if (dirname(real) === real) return [];
    const base = resolve(root);
    return base === real ? [{ prefix: `${real}${sep}`, real }] : [{ prefix: `${base}${sep}`, real }, { prefix: `${real}${sep}`, real }];
  });
  const transferredFiles = new Set<string>();
  for (const { path, recursive, regular, existingFile, transferName, sink } of targets) {
    if (path === "/dev/null" && sink) continue;
    if (!isAbsolute(path) || /(?:^|[\\/])\.\.?(?:[\\/]|$)|[*?[\]{}<>$`\\\0\r\n]/.test(path)) return false;
    // Git Bash's /tmp is not necessarily the drive's /tmp. Require an unambiguous native path on Windows.
    if (windows && (!/^[a-z]:\//i.test(path) || path.slice(2).includes(":"))) return false;
    // Normalize separators but keep root case exact. A case-sensitive NTFS
    // directory may have a distinct sibling that win32.relative aliases.
    const normalized = resolve(path);
    const root = roots.find(({ prefix }) => normalized.startsWith(prefix));
    if (!root) return false;
    const parts = normalized.slice(root.prefix.length).split(sep);
    if (windows && parts.some((part) => /[ .]$|^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(part))) return false;
    let current = root.real, isDir = true;
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      try {
        const stat = lstatSync(current);
        isDir = stat.isDirectory();
        if (!isDir && (index < parts.length - 1 || !stat.isFile() || stat.nlink !== 1)) return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
        if (existingFile && (index < parts.length - 1 || !transferredFiles.has(current))) return false;
        isDir = false;
      }
    }
    if (((regular || existingFile) && isDir) || await inGitWorktree(isDir ? current : dirname(current))) return false;
    if (recursive && holdsRepository(current)) return false;
    if (transferName) {
      const destination = isDir ? join(current, transferName) : current;
      if (isDir && !await smallTempTargets([{ path: destination.split(sep).join("/"), regular: true }])) return false;
      // No admitted operation creates links or can turn this destination into a directory.
      transferredFiles.add(destination);
    }
  }
  return true;
}

const EVAL_STRING = String.raw`(?:"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*')`;
const EVAL_PATH = String.raw`(?:"([^"\\\r\n]*)"|'([^'\\\r\n]*)')`;
const EVAL_BRIDGED_WRITE = new RegExp(String.raw`^\s*(?:await\s+)?tool\.write\(\s*\{\s*path:\s*${EVAL_PATH}\s*,\s*content:\s*${EVAL_STRING}\s*,?\s*\}\s*\)\s*;?\s*$`);
const EVAL_LITERAL_WRITES = [
  new RegExp(String.raw`^\s*(?:await\s+)?(?:Bun\.)?write\(\s*${EVAL_PATH}\s*,\s*${EVAL_STRING}\s*\)\s*;?\s*$`),
  EVAL_BRIDGED_WRITE,
  new RegExp(String.raw`^\s*Path\(\s*${EVAL_PATH}\s*\)\.write_text\(\s*${EVAL_STRING}\s*\)\s*$`),
];

function literalEvalPath(expression: RegExp, input: unknown) {
  const match = expression.exec((input as { code?: string } | undefined)?.code ?? "");
  return match?.[1] ?? match?.[2];
}

async function smallShellDecision(call: Call, cwd: string): Promise<string | undefined> {
  const { command = "", code = "", cwd: shellCwd } = (call.input ?? {}) as { command?: string; code?: string; cwd?: string };
  if (call.toolName === "bash") {
    const opaque = /(?:^|[;&|(\n])\s*(?:(?:command|sudo)\s+)?(?:mktemp|xargs|eval)(?=\s|$)|\bfind\b[^;&|\n]*\s-(?:exec|execdir|ok|okdir)\b/;
    const needsTemp = writes(call, true) || opaque.test(command) || /<>|>&(?![ \t]*(?:\d+|-)(?=[ \t\n;&|<>]|$))/.test(command);
    const gitRecipe = /(?:^|[\s/;&|])git(?=[\s;&|<>]|$)/.test(command.replace(/['"]/g, ""));
    if (!needsTemp && !gitRecipe) return;
    const recipe = literalHeredoc(command);
    const parsed = recipe === undefined ? undefined : shellTempTargets(recipe, needsTemp, resolve(cwd, shellCwd ?? "."));
    if (!parsed || (needsTemp && !parsed.targets.length) || !await smallTempTargets(parsed.targets)) return SMALL_TEMP_REFUSAL;
    // Git falls back to a local path when the name has no URL. Ask for the
    // config key only, and require a nonempty URL without reading its value.
    for (const remote of parsed.remotes) {
      const git = await selectGitExecutor(remote.cwd);
      const key = `^remote\\.${remote.name.replaceAll(".", "\\.")}\\.url$`;
      const result = await gitExec(AbortSignal.timeout(10_000))(git.command, ["config", "--name-only", "--get-regexp", key, "."], { cwd: remote.cwd });
      if (result.code !== 0 || !result.stdout.trim()) return SMALL_TEMP_REFUSAL;
    }
    return;
  }
  if (!writes(call, true) && !/\bwrite\s*\(|\bsh\s*\(/.test(code)) return;
  for (const expression of EVAL_LITERAL_WRITES) {
    const path = literalEvalPath(expression, call.input);
    if (path && await smallTempTargets([{ path, regular: true }])) return;
  }
  return SMALL_TEMP_REFUSAL;
}

// Prose drafts are required for docs; SMALL allows (the shell form `draft ...` reaches this check as a draft tool call when it runs) them only where it already lets Main write the doc directly.
async function draftDecision(output: string | undefined, cwd: string): Promise<string | undefined> {
  if (!output) return "The draft output path could not be determined.";
  if (output !== output.trim()) return "The draft output path has leading or trailing whitespace.";
  // Only the worktree root matters here; do not read every uncommitted entry.
  const git = await selectGitExecutor(cwd);
  const top = await gitExec(AbortSignal.timeout(10_000))(git.command, ["rev-parse", "--show-toplevel"], { cwd });
  if (top.code !== 0) return "The draft output is outside a readable Git worktree.";
  const tree = { root: git.toPosix(top.stdout.replace(/\r?\n$/, "")) };
  if (output.split(/[\\/]/).includes("..")) return `${output} must not contain ".." segments.`;
  // A dangling link (final or intermediate) would let a write create its target elsewhere: refuse.
  for (let current = resolve(cwd, output); dirname(current) !== current; current = dirname(current)) {
    let link = false;
    try { link = lstatSync(current).isSymbolicLink(); } catch { continue; }
    if (link) { try { realpathSync(current); } catch { return `${output} passes through a dangling symbolic link.`; } }
  }
  const abs = realish(resolve(cwd, output)); // judge the real destination, not a link's spelling
  if (!inside(tree.root, abs)) return `${output} resolves outside the repository worktree.`;
  return isDocFile(relative(realish(tree.root), abs).split(sep).join("/")) ? undefined : "Main may not use draft to change the repository outside docs.";
}

async function smallDecision(call: Call, cwd: string): Promise<string | undefined> {
  if (call.toolName === "write" && /^local:\/\//i.test((call.input as { path?: string } | undefined)?.path ?? "")) return;
  if (call.toolName === "draft") return draftDecision((call.input as { output?: string } | undefined)?.output, cwd);
  if (call.toolName === "bash" || call.toolName === "eval") return smallShellDecision(call, cwd);
  if (!writes(call, call.toolName === "draft" || call.toolName === "lsp")) return;
  if (call.toolName !== "edit" && call.toolName !== "write") return `Main may not use ${call.toolName} to change the repository.`;
  const targets = editTargets(call);
  if (!targets) return "The edit target path could not be determined.";
  // Absolute temp paths use the same checks as shell/eval. Do not normalize away traversal or links.
  const repoTargets: Target[] = [];
  for (const target of targets) {
    const path = target.path.split(sep).join("/");
    // Move has a second destination that is not a hashline header.
    if (call.toolName === "edit" && /^\s*MV\b/m.test(target.text)) return "Main may not move files with edit.";
    if (!await smallTempTargets([{ path, regular: true }])) repoTargets.push(target);
  }
  if (!repoTargets.length) return;
  const tree = await worktree(cwd, undefined, true);
  const root = realish(tree?.root ?? cwd);
  const owned = repoTargets.map((target) => {
    const abs = resolve(cwd, target.path);
    const real = realish(abs);
    return { ...target, rel: relative(root, real).split(sep).join("/"), outside: !inside(root, real) };
  });
  if (owned.some((target) => target.outside)) return `${owned.find((target) => target.outside)!.path} resolves outside the repository worktree.`;
  const code = owned.filter((target) => !isDocFile(target.rel));
  if (!code.length) return;
  if (!tree) return "This edit is outside a readable Git worktree, so its size cannot be checked.";
  if (call.toolName === "edit" && code.some(({ text }) => /^\s*REM\s*$/m.test(text))) return "Main may not remove code files with edit.";
  const gated = reviewRequirements(tree.changes, []);
  if (gated.length) return `Uncommitted file(s) already need cross-review: ${gated.map((item) => item.path).join(", ")}.`;
  const changes = code.map((target) => ({ target, ...churn(call, target, tree.root) }));
  for (const { target, added, removed } of changes) {
    if (target.rel === ".finalize-checks.json") return "The root check configuration is gated.";
    const lines = [...added.map((text) => ({ text, removed: false })), ...removed.map((text) => ({ text, removed: true }))].map((item, index) => ({ line: index + 1, comment: false, ...item }));
    const hits = detectMarkers(target.rel, lines as never);
    if (hits.length) return `${target.rel} would hit gate marker ${hits[0]!.trigger}.`;
  }
  const size = reviewSize(tree.changes);
  const dirty = new Set(tree.changes.filter(isGateTarget).map(({ path }) => path));
  for (const { target, added, removed } of changes) {
    if (!isGateTarget({ path: target.rel, binary: false }) || (!added.length && !removed.length)) continue;
    if (call.toolName === "write" && !dirty.has(target.rel)) {
      let old: string | undefined;
      try { old = readFileSync(join(tree.root, target.rel), "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (old !== undefined && trivialSincePass(target.rel, old, target.text)) continue;
    }
    if (!dirty.has(target.rel)) { size.files++; dirty.add(target.rel); }
    size.lines += added.length + removed.length;
  }
  if (sizeRequiresReview(size)) return `This would reach the cross-review size threshold (${size.files} gated files, about ${size.lines} changed gated lines).`;
}
function writes({ toolName, input }: Call, strict = false): boolean {
  const args = (input ?? {}) as { path?: string; command?: string; code?: string; action?: string; apply?: boolean };
  if (toolName === "write" && /^(?:agent:\/\/|proc:\/\/)/i.test(args.path ?? "")) return false;
  if (strict && toolName === "write" && /^local:\/\//i.test(args.path ?? "")) return false;
  if (["write", "edit", "ast_edit", "resolve"].includes(toolName)) return true;
  if (strict && (toolName === "draft" ||
      (toolName === "lsp" && ((["rename", "rename_file"].includes(args.action ?? "") && args.apply !== false) ||
        (args.action === "code_actions" && args.apply === true))))) return true;
  if (toolName === "bash") {
    // Ignore operators inside strings and escaped operators. Keep literal sink
    // paths so verification may discard output (ON also allows logs).
    const command = (args.command ?? "").replace(/\\[^\r\n]|'[^']*'|"(?:\\.|[^"\\])*"/g, (value) => {
      const literal = value.slice(1, -1);
      return /^(?:\/dev\/null|[\w./-]+\.log)$/.test(literal) ? literal : "_quoted_";
    });
    const mutations = /(?:^|[;&|\n]\s*|\b(?:sudo|command)\s+)\s*(?:touch|mkdir|rmdir|rm|mv|cp|install|truncate|patch|dd)\b|\b(?:sed|perl)\b[^;&|\n]*\s-i\b|\bgit\s+(?:apply|restore|checkout)\b/m;
    if (mutations.test(command)) return true;
    if (strict && (
      /\bgit\s+(?:(?:-C|-c)\s+\S+\s+)*(?:add|am|apply|checkout|cherry-pick|clean|commit|init|merge|mv|pull|rebase|reset|restore|revert|rm|stash|switch)\b/.test(command) ||
      /(?:^|[;&|(\n])\s*(?:(?:nohup|xargs)\s+(?:-\S+\s+)*)?(?:touch|mkdir|rmdir|rm|mv|cp|install|truncate|patch|dd|ln|unlink)\b/m.test(command) ||
      /\bfind\b[^;&|\n]*\s-delete\b|\btar\s+(?:--extract\b|-?[a-z]*x[a-z]*(?=\s|$))/.test(command)
    )) return true;
    const redirects = strict ? command.replaceAll(">|", ">") : command;
    for (const write of redirects.matchAll(/(?<![<>=])(?:&|\d*)>>?[ \t]*(?![ \t>&=])([^ \t\r\n;&|]+)|(?:^|[;&|\n])\s*tee\b([^;&|\n]*)/g)) {
      if (write[1]) {
        if (write[1] !== "/dev/null" && (strict || !write[1].endsWith(".log"))) return true;
      } else if ((write[2] ?? "").trim().split(/\s+/).some((target) => target && target !== "--" && target !== "-a" && target !== "/dev/null" && (strict || (target !== "log" && !target.endsWith(".log"))))) {
        return true;
      }
    }
    return false;
  }
  if (toolName !== "eval") return false;
  const code = args.code ?? "";
  if (/\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|write_text|write_bytes|unlink(?:Sync)?|rename(?:Sync)?|makedirs|mkdir(?:Sync)?)\s*\(|\b(?:Bun\.write|tool\.(?:write|edit|ast_edit))\s*\(|\bopen\s*\([^\n,]+,\s*['"][wax]/.test(code)) return true;
  // Shell dispatch through eval is opaque to this classifier. Run read-only commands with bash directly.
  return strict && /\b(?:rm(?:Sync)?|rmdir(?:Sync)?|rmtree|remove|copyFile(?:Sync)?|cp(?:Sync)?|(?:os\.(?:system|popen)|subprocess\.(?:run|Popen|call|check_call|check_output))|Bun\.spawn(?:Sync)?|tool\.bash)\s*\(/.test(code);
}

function terminalSuccess({ toolName, input }: Call): boolean {
  if (toolName !== "yield") return false;
  const args = (input ?? {}) as { type?: string | readonly string[]; error?: unknown; data?: unknown };
  return !(typeof args.error === "string" && args.error.trim() && args.data === undefined) &&
    !(Array.isArray(args.type) && args.type.length > 0);
}

async function missingReview(tree: Worktree, baseline: Baseline, sessionId: string, highRisk: boolean) {
  const prior = new Map(baseline.files);
  const changes = tree.changes.filter(({ path, blob }) => prior.get(path) !== blob);
  const required = reviewRequirements(changes, highRisk ? changes.filter(isGateTarget).map(({ path }) => path) : []);
  if (required.length === 0) return;
  const records = readCrossReviewRecords(ledgerPath());
  const rounds = records.filter((record) => record.type === "cross-review");
  const successors = new Map<string, number>();
  for (const { previousReviewId } of rounds) {
    if (previousReviewId) successors.set(previousReviewId, (successors.get(previousReviewId) ?? 0) + 1);
  }
  const byReviewId = new Map(rounds.map((round) => [round.reviewId, round]));
  const mixedAncestors = new Set<string>();
  for (const round of rounds) {
    const parent = round.previousReviewId ? byReviewId.get(round.previousReviewId) : undefined;
    if (parent && parent.sessionId !== round.sessionId) {
      for (const ancestor of chainOf(records, parent.reviewId) ?? []) mixedAncestors.add(ancestor.reviewId);
    }
  }
  const root = realish(tree.root);
  const sameRoot = (candidate: string) => !!candidate && isAbsolute(candidate) && realish(candidate) === root;
  const passes = passedResolvesInRoot(records, tree.root);
  const currentInputs = new Map<string, string>();
  async function inputsMatch(inputs: readonly CrossReviewFile[] = []) {
    const unread = inputs.filter(({ path }) => !currentInputs.has(path));
    if (unread.length > 0) {
      for (const [path, blob] of await currentInputBlobs(tree.exec, tree.git, tree.root, unread.map(({ path }) => path))) {
        currentInputs.set(path, blob);
      }
    }
    return inputs.every(({ path, blob }) => currentInputs.get(path) === blob);
  }
  const eligible = [];
  for (const record of rounds) {
    if (record.sessionId !== sessionId || !record.passable || !sameRoot(record.root)) continue;
    const chain = chainOf(records, record.reviewId);
    if (!chain?.every((round) => round.passable && sameRoot(round.root))) continue;
    const mixedSession = chain.some((round) => round.sessionId !== sessionId);
    if (mixedSession) {
      // Only a verified retry may hand a chain to a new Maker, and only a
      // surviving Main resolve can cover that Maker's current blobs.
      const tip = record as typeof record & { retryOf?: string; planFingerprint?: string };
      const failed = tip.retryOf ? byReviewId.get(tip.retryOf) : undefined;
      const attempt = failed as (typeof failed & { attempt?: { parent?: string }; planFingerprint?: string });
      const originalSession = chain[0]!.sessionId;
      if (!originalSession || originalSession === sessionId || chain.slice(0, -1).some((round) => round.sessionId !== originalSession)) continue;
      if (record.probeResults?.length || !record.previousReviewId || !attempt?.attempt ||
          attempt.passable || attempt.previousReviewId || attempt.attempt.parent !== record.previousReviewId ||
          !tip.planFingerprint || attempt.planFingerprint !== tip.planFingerprint || !sameRoot(attempt.root) ||
          successors.has(record.reviewId) || chain.some((round) => (successors.get(round.reviewId) ?? 0) > 1)) continue;
    }
    if (highRisk && !chain.some((round) => round.highRisk)) continue;
    const files = new Map(chain.flatMap((round) => round.probeResults?.length ? [] : round.files.map(({ path, blob }) => [path, blob] as const)));
    if (!mixedSession && !chain.some((round) => mixedAncestors.has(round.reviewId)) && !record.probeResults?.length &&
        required.every(({ path, blob }) => files.get(path) === blob) && await inputsMatch(record.inputs)) {
      const chainId = chain[0]!.reviewId;
      // Later rounds can carry unchanged blobs without showing them again. Only
      // a surviving resolve can restore a blob a resolve already revoked.
      const revoked = records.some((row) => row.type === "cross-review-resolve" && row.pass === false &&
        (row.chain[0] ?? row.reviewId) === chainId &&
        required.some(({ path, blob }) => row.files.some((file) => file.path === path && file.blob === blob)));
      if (!revoked) return;
    }
    if (!successors.has(record.reviewId) &&
        chain.every((round) => (successors.get(round.reviewId) ?? 0) <= 1)) {
      eligible.push({ record, chain, files, mixedSession });
    }
  }
  const covered = new Set<string>();
  const pending = new Map<string, { reviewId: string; action: "resolve" | "delta" | "ack" }>();
  const testAcks = new Map<string, string[]>();
  const deltaPaths = new Map<string, string[]>();
  const currentCode = new Map(tree.changes.map(({ path, blob, binary }) => [path, binary ? undefined : blob]));
  const priority = { resolve: 0, delta: 1, ack: 2 };
  for (const { record, chain, files, mixedSession } of eligible) {
    for (const pass of passes) {
      if (pass.reviewId !== record.reviewId || pass.chain.length !== chain.length ||
          !chain.every(({ reviewId }, index) => pass.chain[index] === reviewId) || !await inputsMatch(pass.inputs)) continue;
      const resolved = new Map(pass.files.map(({ path, blob }) => [path, blob] as const));
      const acknowledged = new Map(pass.unreviewedAcknowledgements?.map(({ path, blob }) => [path, blob] as const));
      const originalInputs = record.inputs ?? [];
      const resolvedInputs = pass.inputs ?? [];
      // A resolve may bind a changed test at the exact blob it checked and acknowledged; no other input can change.
      if (resolvedInputs.length !== originalInputs.length || !originalInputs.every(({ path, blob }) =>
        resolvedInputs.some((input) => input.path === path && (input.blob === blob || (isTestFile(path) && acknowledged.get(path) === input.blob))))) continue;
      for (const { path, blob } of required) {
        if (resolved.get(path) === blob && (files.get(path) === blob || acknowledged.get(path) === blob)) covered.add(path);
      }
      if (covered.size === required.length) return;
    }
    if (mixedSession) continue;
    const reviewedInputsMatch = await inputsMatch(record.inputs);
    const canDelta = !deltaBlockReason(chain);
    if (!reviewedInputsMatch) {
      const stale = (record.inputs ?? []).filter(({ path, blob }) => currentInputs.get(path) !== blob);
      if (!stale.every(({ path }) => isTestFile(path) && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(currentInputs.get(path) ?? ""))) continue;
      if (!canDelta) testAcks.set(record.reviewId, stale.map(({ path }) => path));
    }
    if (canDelta && !reviewedInputsMatch) {
      // A delta needs an actual file change, even if that file was restored to the
      // Maker baseline or a different chain already covers the current blob.
      const unread = [...files.keys()].filter((path) => !currentCode.has(path));
      for (const [path, blob] of await currentInputBlobs(tree.exec, tree.git, tree.root, unread)) currentCode.set(path, blob);
      const changed = [...files].filter(([path, blob]) => {
        const current = currentCode.get(path);
        return current !== blob && (current === "deleted" || /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(current ?? ""));
      }).map(([path]) => path);
      if (!changed.length) continue;
      deltaPaths.set(record.reviewId, changed);
    }
    for (const { path, blob } of required) {
      const reviewed = files.get(path);
      if (reviewed === undefined || (reviewed !== blob && !canDelta && !isCodeFile(path))) continue;
      const action = canDelta && (reviewed !== blob || !reviewedInputsMatch) ? "delta" : reviewed === blob ? "resolve" : "ack";
      const existing = pending.get(path);
      if (!existing || priority[action] < priority[existing.action]) pending.set(path, { reviewId: record.reviewId, action });
    }
  }
  const groups = new Map<string, { reviewId: string; action: "resolve" | "delta" | "ack"; paths: string[] }>();
  const paths: string[] = [];
  for (const { path } of required) {
    if (covered.has(path)) continue;
    const next = pending.get(path);
    if (!next) { paths.push(path); continue; }
    const needsTestAck = testAcks.has(next.reviewId);
    const action = needsTestAck && next.action === "resolve" ? "ack" : next.action;
    const key = `${next.reviewId}:${action}`;
    const group = groups.get(key) ?? { reviewId: next.reviewId, action, paths: [] };
    if (!needsTestAck || next.action !== "resolve") group.paths.push(path);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (group.action === "ack") group.paths.push(...(testAcks.get(group.reviewId) ?? []));
    if (group.action === "delta") {
      for (const path of deltaPaths.get(group.reviewId) ?? []) if (!group.paths.includes(path)) group.paths.push(path);
    }
  }
  // Track append-only ledger activity for this Maker's own review chains.
  const ownRounds = new Set<string>();
  for (const record of rounds) {
    if (record.sessionId === sessionId && typeof record.root === "string" && sameRoot(record.root)) ownRounds.add(record.reviewId);
  }
  let resolveCount = 0;
  for (const record of records) {
    if (record.type === "cross-review-resolve" &&
        (ownRounds.has(record.reviewId) || (Array.isArray(record.chain) && record.chain.some((id) => ownRounds.has(id))))) resolveCount++;
  }
  const missingGroups = [...groups.values()];
  const state = JSON.stringify([
    tree.changes.map(({ path, blob }) => [path, blob]).sort(), [...currentInputs].sort(), [...ownRounds], resolveCount,
    [...paths].sort(), missingGroups.map(({ reviewId, action, paths }) => [reviewId, action, [...paths].sort()]).sort(),
  ]);
  return { paths, groups: missingGroups, state };
}

export default function thinMain(pi: ExtensionAPI): void {
  const makerModes = new WeakMap<Manager, Promise<boolean>>();
  const baselines = new WeakMap<Manager, Promise<void>>();
  const lastReviewRefusal = new WeakMap<Manager, string>();
  const rejectedYields = new Map<string, string>();
  // tool.write inside an eval cell traverses the write tool's guard again.
  const evalWrites = new Map<string, { manager: Manager; path: string }>();
  function refuse(call: Call & { toolCallId: string }, reason: string) {
    if (call.toolName !== "yield") return { block: true, reason };
    // The core treats a blocked yield as a non-error terminal result. Instead, let
    // native yield reject an unsupported root key before accepting any data.
    rejectedYields.set(call.toolCallId, reason);
    return { input: { thinMainRejected: true } };
  }

  pi.on("tool_result", (event) => {
    if (event.toolName === "eval") evalWrites.delete(event.toolCallId);
    if (event.toolName !== "yield") return;
    const reason = rejectedYields.get(event.toolCallId);
    rejectedYields.delete(event.toolCallId);
    // Keep a refused call non-terminal even if native yield returns success in a future core.
    if (reason) return { content: [{ type: "text", text: reason }], details: {}, isError: true };
  });
  pi.on("agent_end", () => { rejectedYields.clear(); evalWrites.clear(); });

  async function toggle(args: string, ctx: ExtensionContext) {
    if (ctx.agent.kind !== "main") return;
    const value = args.trim();
    if (value === "on" || value === "off" || value === "strict" || value === "small") {
      pi.appendEntry(MODE, value === "strict" || value === "small" ? value : value === "on");
      await ctx.sessionManager.ensureOnDisk();
    } else if (value !== "status" && value !== "") {
      ctx.ui.notify("Usage: /thin-main small|on|off|strict|status", "warning");
      return;
    }
    ctx.ui.notify(`Thin Main is ${mainLevel(ctx.sessionManager).toUpperCase()} for this session.`, "info");
  }
  pi.registerCommand("thin-main", {
    description: "Set Thin Main for this session: /thin-main small|on|off|strict|status",
    handler: toggle,
  });
  async function selectVerifier(args: string, ctx: ExtensionContext) {
    if (ctx.agent.kind !== "main") return;
    const value = args.trim();
    if (value === "gated" || value === "conditional") {
      pi.appendEntry(VERIFIER_POLICY, value);
      await ctx.sessionManager.ensureOnDisk();
    } else if (value !== "status" && value !== "") {
      ctx.ui.notify("Usage: /verifier-policy gated|conditional|status", "warning");
      return;
    }
    ctx.ui.notify(`Verifier policy is ${verifierPolicy(ctx.sessionManager)} for this session.`, "info");
  }
  pi.registerCommand("verifier-policy", {
    description: "Set the Verifier policy for this session: /verifier-policy gated|conditional|status",
    handler: selectVerifier,
  });
  // The web prompt path emits genuine RPC input even when its builtin slash dispatcher
  // does not handle an extension command. Do not act on injected or agent messages.
  pi.on("input", async (event, ctx) => {
    if (ctx.agent.kind !== "main" || event.source !== "rpc") return;
    const match = /^\/(thin-main|verifier-policy)(?:[ \t]+([^\r\n]*))?$/.exec(event.text.trim());
    if (!match) return;
    await (match[1] === "thin-main" ? toggle : selectVerifier)(match[2] ?? "", ctx);
    return { action: "handled" };
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    const level = mainLevel(ctx.sessionManager);
    if (level === "off") return;
    if (entryData(ctx.sessionManager, MODE) === undefined) pi.appendEntry(MODE, level === "strict" || level === "small" ? level : true);
    const guidance = level === "strict" ? STRICT_GUIDANCE : level === "small" ? SMALL_GUIDANCE : `Thin Main is ON. ${GUIDANCE} Put HIGH_RISK: yes in the Maker brief for declared material risk. Direct writes stop once the current uncommitted code reaches the existing cross-review size threshold.`;
    const policy = verifierPolicy(ctx.sessionManager);
    return { systemPrompt: [...event.systemPrompt, policy === "gated" ? guidance
      : level === "on" ? `${guidance}\n${CONDITIONAL_VERIFIER} Dispatch NORMAL_ASTRA for Anthropic/DeepSeek authors and NORMAL_OPUS for OpenAI authors, with the same read-only brief and frozen-revision checks as the gated policy.` : conditionalGuidance(guidance)] };
  });

  pi.on("tool_call", async (event, ctx) => {
    const main = ctx.agent.kind === "main";
    const finishing = terminalSuccess(event);
    if (!main && (ctx.agent.name !== "maker" || (event.toolName === "yield" && !finishing))) return;
    try {
      const manager = ctx.sessionManager;
      if (main) {
        const level = mainLevel(manager);
        if (level === "off") return;
        if (level === "small") {
          const parent = event.parentToolCallId ? evalWrites.get(event.parentToolCallId) : undefined;
          if (event.toolName === "write" && parent?.manager === manager &&
              editTargets(event)?.[0]?.path === parent.path && await smallTempTargets([{ path: parent.path, regular: true }])) return;
          const why = await smallDecision(event, ctx.cwd);
          if (!why && event.toolName === "eval") {
            const path = literalEvalPath(EVAL_BRIDGED_WRITE, event.input);
            if (path) evalWrites.set(event.toolCallId, { manager, path });
          }
          return why ? { block: true, reason: `[Thin Main SMALL] ${why} ${GUIDANCE}` } : undefined;
        }
        const call = level === "strict" ? await tempExempt(event, ctx) : event;
        if (!writes(call, level === "strict")) return;
        if (level === "strict") return { block: true, reason: `[Thin Main STRICT] Main cannot make filesystem changes. ${GUIDANCE}` };
        const tree = await worktree(ctx.cwd);
        if (!tree) return;
        const size = reviewSize(tree.changes);
        if (sizeRequiresReview(size)) return { block: true, reason: `[Thin Main] The current uncommitted diff has ${size.files} gated code file(s) and ${size.lines} changed lines. ${GUIDANCE}` };
        return;
      }
      if (!(await childMode(manager))) return;
      const prior = entryData(manager, BASELINE) as Baseline | undefined;
      if (prior && !finishing) return;
      const brief = ownBrief(ctx);
      if (!brief.owned.length) {
        if (!writes(event) && !finishing) return;
        return refuse(event, "[Thin Main] No Maker OWNED_PATHS were found in the dispatch brief. Ask Main to dispatch with TASK_GUARD and explicit ownership.");
      }
      if (!prior) {
        // All calls wait for the same pre-write snapshot; concurrent hooks cannot reset it.
        let pending = baselines.get(manager);
        if (!pending) {
          pending = worktree(ctx.cwd, brief.owned).then((tree) => {
            if (tree) pi.appendEntry(BASELINE, { root: tree.root, files: tree.changes.map(({ path, blob }) => [path, blob]) });
          }).finally(() => baselines.delete(manager));
          baselines.set(manager, pending);
        }
        await pending;
        return;
      }
      const tree = await worktree(ctx.cwd, brief.owned);
      if (!tree) throw new Error("Maker worktree is no longer available.");
      if (prior.root !== tree.root) throw new Error("Maker worktree changed after its review baseline was recorded.");
      // Main reviews the integrated tree once; a pass bound to this worktree root cannot be resolved or counted.
      if (brief.isolated && await isolatedFromParent(manager, tree)) return;
      const missing = await missingReview(tree, prior, ctx.sessionManager.getSessionId(), brief.highRisk);
      if (!missing) {
        lastReviewRefusal.delete(manager);
        return;
      }
      const localPaths = (paths: string[]) => JSON.stringify(paths.map((path) => relative(ctx.cwd, join(tree.root, path)).split(sep).join("/")));
      const instructions = missing.groups.map(({ reviewId, action, paths }) => {
        if (action === "ack") return `No further code review can run in ${reviewId}. Send Main this reviewId, each changed path ${JSON.stringify(paths)} (repository-relative), and the check you ran on that exact content for cross_review resolve with unreviewedAcknowledgements. Yield again after Main records a pass.`;
        if (action === "resolve") return `Send Main reviewId ${reviewId} for resolve on the already reviewed paths ${JSON.stringify(paths)} (repository-relative), with the focused check and finding evidence.`;
        return `Run cross_review with action:"review", previousReviewId:${JSON.stringify(reviewId)}, files:${localPaths(paths)}; use previousReviewId for an eligible delta and report the resulting reviewId and finding evidence to Main.`;
      });
      if (missing.paths.length) instructions.push(`Run cross_review with action:"review", files:${localPaths(missing.paths)}, your own model selector in authors, acceptance and checks${brief.highRisk ? ", and highRisk:true" : ""}. No remote or commit is needed. Report the reviewId and finding evidence to Main for resolve.`);
      const repeated = lastReviewRefusal.get(manager) === missing.state;
      lastReviewRefusal.set(manager, missing.state);
      const waitForMain = missing.groups.some(({ action }) => action === "resolve" || action === "ack");
      const retryNotice = repeated
        ? ` Nothing changed since the previous refusal, so yielding again cannot pass; follow the listed steps${waitForMain ? " and wait for Main's reply (agent message)" : ""} before yielding again.`
        : "";
      return refuse(event, `[Thin Main] Completion requires a cross_review chain for the current content. ${instructions.join(" ")}${retryNotice}`);
    } catch (error) {
      return refuse(event, `[Thin Main] Unable to check the current worktree or session state: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  function childMode(manager: Manager) {
    let pending = makerModes.get(manager);
    if (!pending) {
      pending = makerEnabled(manager);
      makerModes.set(manager, pending);
    }
    return pending;
  }
}
