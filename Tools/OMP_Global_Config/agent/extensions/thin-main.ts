import { lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { selectGitExecutor } from "../tools/git-finalizer/wsl-git";
import { messageText } from "./lib/message-text";
import { extractGuardBlock, isPathOwned, parseOwnedPaths, readGuardField } from "./command-guard/task-guard";
import { collectSessionRuns } from "./cross-review";
import { delegationHint, warmDelegationRouter } from "./lib/delegation-router";
import { chainOf, collectChanges, collectStatus, currentInputBlobs, isCodeFile, isGateTarget, isTestFile, ledgerPath, nextReview, passedResolvesInRoot, publicationHold, retainReviewObligations, reviewRequirements, type Exec, type NextReview } from "./lib/cross-review";
import { readCrossReviewRecords, type CrossReviewFile, type CrossReviewRecord } from "./lib/routing-ledger";

const MODE = "thin-main-mode";
const BASELINE = "thin-main-maker-baseline";
const GUIDANCE = "Dispatch a Maker with task and a TASK_GUARD brief. Keep review resolution and git_finalize with Main.";
const PROFILES = "Profiles: simple edits/docs and read-only research LIGHT_SONNET; routine code NORMAL_SONNET; coupled implementation HARD_CODE_OPUS; complex code HARD_CODE_ASTRA; architectural redesign REDESIGN_ASTRA; routine UI NORMAL_SONNET; complex or visual UI HARD_UI_OPUS. Give exact output and test paths. On legacy installs omit the model for routine code/UI; use LIGHT_ASTRA if Sonnet is missing. Verifier: NORMAL_FABLE (Opus 5.6) for OpenAI authors, NORMAL_ASTRA for Anthropic authors and DeepSeek authors. deep:true only for complex cross-source skim or demanding technical draft.";
const SWARM_BODY = `Parallelize only independent slices.
${PROFILES}
For a gate marker or HIGH_RISK: yes, the authoring Maker runs cross_review (review) with its own selector, acceptance and checks. Main resolves and finalizes.
Makers return concise results, evidence and artifact paths. Judge those without re-reading their work.`;
type Level = "off" | "small" | "strict";
const FINISH = "Reuse passing checks on unchanged inputs. Fill evidence gaps for each user requirement and required gate, then stop. Report blockers; skip speculative upgrades.";
const STRICT_GUIDANCE = `Thin Main is STRICT: coordinate only. Dispatch routine work too; prefer one Maker with ordered steps. ${FINISH} ${SWARM_BODY}`;
const SMALL_GUIDANCE = `Thin Main: do ordinary single tasks yourself; a localized fix and its regression check are one unit of work. Handle one or two local slices sequentially yourself when files, contracts and checks are settled. Avoid process commentary.
Auto: before splitting, compare solo with one Maker owning the whole eligible scope, counting Main coordination, Makers, helpers and integration at equal quality. Delegate optional work only for a credible 20% saving in wall time, model-priced cost or Main Astra spend (e.g., offloading to flat-rate Claude Makers) with at most 10% growth in each of the others. Prefer solo for small modules, scriptable scans or uncertain gains. Keep explicit assignments and required reviews.
Delegating: stop scoping once ownership, shared contracts, safety boundaries and acceptance are clear; give the goal and constraints, not a worked solution. The Maker investigates, designs, implements, tests and fixes its scope. Check evidence per acceptance criterion; follow up only on gaps, conflicts, changed inputs and integration. Approvals and final acceptance stay with Main.
Batch independent questions about one input into one call and known independent lookups into one turn; after editing, run independent checks together, keeping each exit status. Split at data dependencies, approval boundaries, shared writes or resource contention; never merge separate review gates.
Keep checks compact at the changed boundary: reuse a focused real-dependency reproduction as the regression test, don't duplicate coverage elsewhere, and for larger changes share validation logic across entry points and check edge cases together.
Consult rule://subagent before delegation. Launch required independent verification once its implementation snapshot is fixed, overlapping your own checks on separate paths; give it a concrete uncovered risk and ask for the smallest decisive probe and a brief result. Incorporate findings before required cross_review; don't reopen an unchanged PASS.
${FINISH}`;
type Manager = ExtensionContext["sessionManager"];
type Baseline = { root: string | null; files: [string, string][]; includesTests?: true; readOnly?: true; typedLinks?: true };
type Call = { toolName: string; input: unknown };

function entryData(manager: Manager, type: string): unknown {
  const entry = manager.getBranch().findLast((item) => item.type === "custom" && item.customType === type);
  return entry?.type === "custom" ? entry.data : undefined;
}

// An unset or unrecognized OMP_THIN_MAIN returns undefined: Main then uses the default small level and
// non-Main sessions stay off. Unknown values are never treated as off; the eval runner rejects them instead.
function envLevel(): Level | undefined {
  switch (process.env.OMP_THIN_MAIN) {
    case "0":
    case "off": return "off";
    case "1":
    case "small": return "small";
    case "strict": return "strict";
  }
}

function mainLevel(manager: Manager): Level {
  const entry = entryData(manager, MODE);
  if (entry === "strict") return "strict";
  if (entry === "small" || entry === true) return "small";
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

/** A message the core marked as sent by this Maker's own parent; a sibling's message never carries the mark. */
function parentMessage(entry: ReturnType<Manager["getBranch"]>[number]): string[] {
  if (entry.type !== "custom_message" || entry.customType !== "irc:incoming") return [];
  const details = entry.details as { fromParent?: unknown; message?: unknown } | undefined;
  return details?.fromParent === true && typeof details.message === "string" ? [details.message] : [];
}

function ownBrief(ctx: ExtensionContext) {
  const branch = ctx.sessionManager.getBranch();
  const steps = branch.flatMap((entry) => entry.type === "message" && entry.message.role === "user" && !entry.message.synthetic && !entry.message.steering ? [messageText(entry.message)] : []);
  const text = steps[0] ?? "";
  const block = extractGuardBlock(text)?.block ?? "";
  const highRisk = /^HIGH_RISK:[\t ]*(?:yes|true)[\t ]*$/im.test(text);
  return {
    owned: parseOwnedPaths(readGuardField(block, "OWNED_PATHS")), isolated: /^ISOLATED:[\t ]*(?:yes|true)[\t ]*$/im.test(text), highRisk,
    // Main may take the review in the brief, a later step or a message. git_finalize cannot see a HIGH_RISK brief, so that review stays here.
    mainReviews: !highRisk && [...steps, ...branch.flatMap(parentMessage)].some((item) => /^REVIEW:[\t ]*main[\t ]*$/im.test(item)),
  };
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

async function worktree(cwd: string, owned: readonly string[], scan = true) {
  const realCwd = realpathSync(cwd);
  const git = await selectGitExecutor(realCwd);
  const exec = gitExec(AbortSignal.timeout(10_000));
  const rootResult = await exec(git.command, ["rev-parse", "--show-toplevel"], { cwd: realCwd });
  if (rootResult.code !== 0) {
    if (/not a git repository/i.test(rootResult.stderr ?? "")) return undefined;
    throw new Error(rootResult.stderr?.trim() || "Cannot resolve the Git worktree.");
  }
  const root = git.toPosix(rootResult.stdout.replace(/\r?\n$/, ""));
  if (!scan) return { root, realCwd, git: git.command, exec, changes: [] };
  const status = await collectStatus(exec, git.command, root);
  const paths = [...status.keys()].filter((path) => {
    if (!isCodeFile(path) && !isTestFile(path) && path !== ".finalize-checks.json") return false;
    const local = relative(realCwd, join(root, path)).split(sep).join("/");
    return local !== ".." && !local.startsWith("../") && !isAbsolute(local) && isPathOwned(owned, local);
  });
  const changes = paths.length ? (await collectChanges(exec, git.command, root, paths, status)).changed : [];
  return { root, realCwd, git: git.command, exec, changes };
}

// A brief alone is not proof: require a separate linked worktree or the core's
// detached task sandbox borrowing the parent's Git objects.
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
    if (!parentRoot || !parentCommon || !common || parentRoot === resolve(tree.root)) return false;
    if (parentCommon === common) return true;

    // detachGitDir gives the native sandbox its own HEAD, index and common dir.
    const header = manager.getHeader();
    const file = manager.getSessionFile();
    if (header?.forkTrigger !== "task" || !file || basename(tree.root) !== "m" ||
        common !== join(tree.root, ".git") || realpathSync(header.cwd) !== realpathSync(tree.root)) return false;
    const owner = await Bun.file(join(dirname(tree.root), ".omp-isolation-owner.json")).json();
    if (owner?.pid !== process.pid || !owner.id || owner.id !== basename(file, ".jsonl")) return false;
    // The direct source comes first, followed by any alternates it inherited.
    const [objects] = (await Bun.file(join(common, "objects/info/alternates")).text()).split(/\r?\n/, 1);
    return isAbsolute(objects) && realpathSync(objects) === realpathSync(join(parentCommon, "objects"));
  } catch { return false; }
}

type Worktree = NonNullable<Awaited<ReturnType<typeof worktree>>>;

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
    // paths so verification may discard output.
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

/** A symlink and a regular file can share a blob; the Maker baseline must still see the type change. */
const baselineBlob = ({ blob, symlink }: { blob: string; symlink?: true }) => symlink ? `link:${blob}` : blob;

async function missingReview(tree: Worktree, baseline: Baseline, manager: Manager, { highRisk, isolated, mainReviews }: ReturnType<typeof ownBrief>) {
  // The shared tree keeps every obligation in the ledger, and git_finalize enforces the same ones on these blobs.
  if (mainReviews) return;
  const prior = new Map(baseline.files);
  // Older snapshots can lack test entries; don't attribute unrecorded tests to a resumed Maker.
  // Untyped (legacy) entries cannot tell a symlink from a regular file with the same blob, so they never prove a path clean.
  const changes = tree.changes.filter((change) => {
    const before = prior.get(change.path);
    const same = baseline.typedLinks && before === baselineBlob(change);
    return !same && (before !== undefined || baseline.includesTests || !isTestFile(change.path));
  });
  if (!changes.length) return;
  let required = reviewRequirements(changes, highRisk ? changes.filter(isGateTarget).map(({ path }) => path) : []);
  const currentInputs = new Map<string, string>();
  const readInputs = async (paths: string[]) => {
    for (const [path, blob] of await currentInputBlobs(tree.exec, tree.git, tree.root, paths.filter((path) => !currentInputs.has(path)))) {
      currentInputs.set(path, blob);
    }
    return currentInputs;
  };
  const ledger = readCrossReviewRecords(ledgerPath(), true);
  const { records } = await retainReviewObligations(changes, required, tree.root, ledger, collectSessionRuns(manager.getBranch()), readInputs);
  // Main reviews new obligations on the integrated tree; keep known failures local to their paths.
  if (required.length && isolated && await isolatedFromParent(manager, tree)) required = required.filter(({ priorReview }) => priorReview);
  if (!required.length) return;
  const expected = new Map(changes.map((change) => [change.path, baselineBlob(change)]));
  const sessionId = manager.getSessionId();
  const rounds = records.filter((record): record is CrossReviewRecord => record.type === "cross-review");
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
  async function inputsMatch(inputs: readonly CrossReviewFile[] = []) {
    await readInputs(inputs.map(({ path }) => path));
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
    const files = new Map(chain.flatMap((round) => round.probeResults?.length ? [] : round.files.map((file) => [file.path, baselineBlob(file)] as const)));
    if (!mixedSession && !chain.some((round) => mixedAncestors.has(round.reviewId)) && !record.probeResults?.length &&
        required.every(({ path, priorReview }) => !priorReview && expected.has(path) && files.get(path) === expected.get(path)) && await inputsMatch(record.inputs)) {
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
  const stops = new Map<string, NextReview>();
  const currentCode = new Map(tree.changes.map((file) => [file.path, file.binary ? undefined : baselineBlob(file)]));
  const priority = { resolve: 0, delta: 1, ack: 2 };
  for (const { record, chain, files, mixedSession } of eligible) {
    for (const pass of passes) {
      if (pass.reviewId !== record.reviewId || pass.chain.length !== chain.length ||
          !chain.every(({ reviewId }, index) => pass.chain[index] === reviewId) || !await inputsMatch(pass.inputs)) continue;
      const resolved = new Map(pass.files.map((file) => [file.path, baselineBlob(file)] as const));
      const acknowledged = new Map(pass.unreviewedAcknowledgements?.map(({ path, blob }) => [path, blob] as const));
      const originalInputs = record.inputs ?? [];
      const resolvedInputs = pass.inputs ?? [];
      // A resolve may bind a changed test at the exact blob it checked and acknowledged; no other input can change.
      if (resolvedInputs.length !== originalInputs.length || !originalInputs.every(({ path, blob }) =>
        resolvedInputs.some((input) => input.path === path && (input.blob === blob || (isTestFile(path) && acknowledged.get(path) === input.blob))))) continue;
      for (const { path, blob } of required) {
        const key = expected.get(path);
        if (key !== undefined && resolved.get(path) === key && (files.get(path) === key || acknowledged.get(path) === blob)) covered.add(path);
      }
      if (covered.size === required.length) return;
    }
    if (mixedSession) continue;
    const reviewedInputsMatch = await inputsMatch(record.inputs);
    const slot = nextReview(records, chain);
    if (slot.hold) stops.set(record.reviewId, slot);
    const canDelta = slot.next === "delta";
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
        return current !== blob && (current === "deleted" || /^(?:link:)?(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(current ?? ""));
      }).map(([path]) => path);
      if (!changed.length) continue;
      deltaPaths.set(record.reviewId, changed);
    }
    for (const { path, blob } of required) {
      const reviewed = files.get(path);
      const current = expected.get(path);
      if (reviewed === undefined || current === undefined || (reviewed.startsWith("link:") !== current.startsWith("link:") && blob !== "deleted") ||
          (reviewed !== current && !canDelta && !isCodeFile(path))) continue;
      const action = canDelta && (reviewed !== current || !reviewedInputsMatch) ? "delta" : reviewed === current ? "resolve" : "ack";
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
  // Never send a Maker to open a review its work unit can no longer run. HOLD only when every missing path is held,
  // judged path by path so one spent path never lets the Maker skip another that can still be reviewed.
  const holds = paths.map(path => publicationHold(records, tree.root, required.find(file => file.path === path)!));
  const held = paths.filter((_, index) => holds[index]?.startsWith("HOLD:"));
  const retries = [...new Set(holds.filter((reason): reason is string => !!reason && !reason.startsWith("HOLD:")))];
  const fresh = paths.filter((_, index) => !holds[index]);
  const groupsHeld = missingGroups.every(group => stops.has(group.reviewId));
  const hold = !fresh.length && !retries.length && groupsHeld && (held.length > 0 || missingGroups.length > 0);
  // The HOLD flag is part of the state, so only a refusal that already told the Maker about HOLD counts as repeated.
  const state = JSON.stringify([
    tree.changes.map(({ path, blob }) => [path, blob]).sort(), [...currentInputs].sort(), [...ownRounds], resolveCount,
    [...paths].sort(), missingGroups.map(({ reviewId, action, paths }) => [reviewId, action, [...paths].sort()]).sort(), !!hold,
  ]);
  return { paths, held, fresh, retries, heldReason: holds.find(reason => reason?.startsWith("HOLD:")), groups: missingGroups, stops, state, hold };
}

export default function thinMain(pi: ExtensionAPI): void {
  const makerModes = new WeakMap<Manager, Promise<boolean>>();
  const baselines = new WeakMap<Manager, Promise<Baseline>>();
  const lastReviewRefusal = new WeakMap<Manager, string>();
  const rejectedYields = new Map<string, string>();
  function refuse(call: Call & { toolCallId: string }, reason: string) {
    if (call.toolName !== "yield") return { block: true, reason };
    // The core treats a blocked yield as a non-error terminal result. Instead, let
    // native yield reject an unsupported root key before accepting any data.
    rejectedYields.set(call.toolCallId, reason);
    return { input: { thinMainRejected: true } };
  }

  pi.on("tool_result", (event) => {
    if (event.toolName !== "yield") return;
    const reason = rejectedYields.get(event.toolCallId);
    rejectedYields.delete(event.toolCallId);
    // Keep a refused call non-terminal even if native yield returns success in a future core.
    if (reason) return { content: [{ type: "text", text: reason }], details: {}, isError: true };
  });
  pi.on("agent_end", () => { rejectedYields.clear(); });
  const clearBaseline = (_event: unknown, { sessionManager }: ExtensionContext) => {
    baselines.delete(sessionManager);
    makerModes.delete(sessionManager);
    lastReviewRefusal.delete(sessionManager);
  };
  pi.on("session_tree", clearBaseline);
  pi.on("session_switch", clearBaseline);

  async function toggle(args: string, ctx: ExtensionContext) {
    if (ctx.agent.kind !== "main") return;
    const value = args.trim();
    if (value === "on" || value === "off" || value === "strict" || value === "small") {
      pi.appendEntry(MODE, value === "off" ? false : value === "on" ? "small" : value);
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
  // The web prompt path emits genuine RPC input even when its builtin slash dispatcher
  // does not handle an extension command. Do not act on injected or agent messages.
  pi.on("input", async (event, ctx) => {
    if (ctx.agent.kind !== "main" || event.source !== "rpc") return;
    const match = /^\/thin-main(?:[ \t]+([^\r\n]*))?$/.exec(event.text.trim());
    if (!match) return;
    await toggle(match[1] ?? "", ctx);
    return { handled: true };
  });

  pi.on("session_start", (_event, ctx) => {
    if (ctx.agent.kind === "main" && mainLevel(ctx.sessionManager) === "small") warmDelegationRouter();
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    const level = mainLevel(ctx.sessionManager);
    if (level === "off") return;
    if (entryData(ctx.sessionManager, MODE) === undefined) pi.appendEntry(MODE, level);
    const systemPrompt = [...event.systemPrompt, level === "strict" ? STRICT_GUIDANCE : SMALL_GUIDANCE];
    if (level !== "small" || event.reason !== "prompt" || !event.prompt.trim()) return { systemPrompt };
    return delegationHint(event.prompt).then(message => ({ systemPrompt, message }));
  });

  pi.on("tool_call", async (event, ctx) => {
    const main = ctx.agent.kind === "main";
    const finishing = terminalSuccess(event);
    const reading = event.toolName === "read" || event.toolName === "grep" || event.toolName === "glob";
    if (!main && (ctx.agent.name !== "maker" || (event.toolName === "yield" && !finishing))) return;
    try {
      const manager = ctx.sessionManager;
      if (main) {
        if (mainLevel(manager) !== "strict") return;
        if (writes(await tempExempt(event, ctx), true)) return { block: true, reason: `[Thin Main STRICT] Main cannot make filesystem changes. ${GUIDANCE}` };
        return;
      }
      const mode = childMode(manager);
      if (!(await mode)) return;
      if (makerModes.get(manager) !== mode) throw new Error("Maker branch changed while loading its review baseline.");
      let prior = baselines.get(manager);
      if (!prior) {
        const stored = entryData(manager, BASELINE) as Baseline | undefined;
        if (stored) baselines.set(manager, prior = Promise.resolve(stored));
      }
      let established = prior ? await prior : undefined;
      // A concurrent call may have replaced the root-only entry with the pre-write snapshot.
      while (baselines.get(manager) !== prior) {
        if (makerModes.get(manager) !== mode) throw new Error("Maker branch changed while loading its review baseline.");
        prior = baselines.get(manager);
        if (!prior) throw new Error("Maker branch changed while loading its review baseline.");
        established = await prior;
      }
      if (established && !finishing && (reading || !established.readOnly)) return;
      const brief = ownBrief(ctx);
      if (!brief.owned.length) {
        if (!writes(event) && !finishing) return;
        return refuse(event, "[Thin Main] No Maker OWNED_PATHS were found in the dispatch brief. Ask Main to dispatch with TASK_GUARD and explicit ownership.");
      }
      if ((!established || established.readOnly) && !finishing) {
        // Only explicit read-only tools get the cheap root pin. Bash, eval and arbitrary tools
        // (including nested tools) wait for the same baseline before they can change any bytes.
        const pending = worktree(ctx.cwd, brief.owned, !reading).then((tree) => {
          if (baselines.get(manager) !== pending) throw new Error("Maker branch changed while recording its review baseline.");
          if (established?.root && tree?.root !== established.root) throw new Error("Maker worktree changed after its review baseline was recorded.");
          const baseline: Baseline = {
            root: tree?.root ?? null,
            files: tree?.changes.map((change) => [change.path, baselineBlob(change)]) ?? [],
            includesTests: true,
            typedLinks: true,
            ...(reading ? { readOnly: true as const } : {}),
          };
          pi.appendEntry(BASELINE, baseline);
          return baseline;
        }).catch((error: unknown) => {
          if (baselines.get(manager) === pending) {
            if (prior) baselines.set(manager, prior); else baselines.delete(manager);
          }
          throw error;
        });
        baselines.set(manager, pending);
        await pending;
        return;
      }
      let baseline = established;
      if (baseline?.readOnly) {
        const tree = await worktree(ctx.cwd, brief.owned, false);
        if (baselines.get(manager) !== prior) throw new Error("Maker branch changed while checking its review baseline.");
        if (baseline.root !== null && tree?.root !== baseline.root) throw new Error("Maker worktree changed after its review baseline was recorded.");
        if (baseline.root === null && tree) {
          baseline = { ...baseline, root: tree.root };
          pi.appendEntry(BASELINE, baseline);
          baselines.set(manager, Promise.resolve(baseline));
        }
        return;
      }
      if (!baseline) {
        // A terminal attempt may not adopt already present writes as its pre-write snapshot.
        baseline = { root: null, files: [], includesTests: true };
        pi.appendEntry(BASELINE, baseline);
        baselines.set(manager, prior = Promise.resolve(baseline));
      }
      const tree = await worktree(ctx.cwd, brief.owned);
      if (baselines.get(manager) !== prior) throw new Error("Maker branch changed while checking its review baseline.");
      if (!tree) {
        if (baseline.root !== null) throw new Error("Maker worktree is no longer available.");
        return;
      }
      if (baseline.root === null) {
        // Pin the first available root without adopting any work already performed.
        baseline = { ...baseline, root: tree.root };
        pi.appendEntry(BASELINE, baseline);
        baselines.set(manager, prior = Promise.resolve(baseline));
      } else if (baseline.root !== tree.root) {
        throw new Error("Maker worktree changed after its review baseline was recorded.");
      }
      const missing = await missingReview(tree, baseline, manager, brief);
      if (baselines.get(manager) !== prior) throw new Error("Maker branch changed while checking its review baseline.");
      if (!missing) {
        lastReviewRefusal.delete(manager);
        return;
      }
      const localPaths = (paths: string[]) => JSON.stringify(paths.map((path) => relative(tree.realCwd, join(tree.root, path)).split(sep).join("/")));
      const instructions = missing.groups.map(({ reviewId, action, paths }) => {
        const failed = missing.stops.get(reviewId)?.failedAttempt;
        if (failed) return `Report HOLD on ${reviewId}: incomplete attempt ${failed} cannot cover ${JSON.stringify(paths)}. Send the errors to Main; do not acknowledge the failed review as a pass.`;
        if (action === "ack") return `No further code review can run in ${reviewId}. Send Main this reviewId, each changed path ${JSON.stringify(paths)} (repository-relative), and the check you ran on that exact content for cross_review resolve with unreviewedAcknowledgements.`;
        if (action === "resolve") return `Send Main reviewId ${reviewId} for resolve on the already reviewed paths ${JSON.stringify(paths)} (repository-relative), with the focused check and finding evidence.`;
        return `Run cross_review with action:"review", previousReviewId:${JSON.stringify(reviewId)}, files:${localPaths(paths)}; use previousReviewId for an eligible delta and report the resulting reviewId and finding evidence to Main.`;
      });
      // Held paths are reported, never reviewed; the others get their own review so a spent path cannot block them.
      instructions.push(...missing.retries);
      if (missing.held.length) instructions.push(`${missing.heldReason} Report this HOLD, the paths ${JSON.stringify(missing.held)} and their open findings to Main instead of running another review on them.`);
      if (missing.fresh.length) instructions.push(`Run cross_review with action:"review", files:${localPaths(missing.fresh)}, your own model selector in authors, acceptance and checks${brief.highRisk ? ", and highRisk:true" : ""}. No remote or commit is needed. Report the reviewId and finding evidence to Main for resolve.`);
      if (missing.fresh.length || missing.retries.length || missing.groups.some(({ action }) => action === "delta")) {
        instructions.push("If Main previously told you not to review, ask Main to send you the line REVIEW: main, or follow the review steps above.");
      }
      const repeated = lastReviewRefusal.get(manager) === missing.state;
      // HOLD is final: after one refusal that told the Maker to report it, an unchanged yield completes instead of looping.
      // Publication stays blocked by the git_finalize gate.
      const report = JSON.stringify(event.input);
      // Resolve is Main-only and Main waits for this report, so refusing it would leave both waiting. A failed attempt or a
      // spent call or time budget is a HOLD instead.
      const mainOnly = !missing.paths.length && missing.groups.every(({ reviewId, action }) => {
        const stop = missing.stops.get(reviewId);
        return action !== "delta" && (!stop || (!!stop.capped && !stop.failedAttempt));
      });
      const named = missing.groups.every(({ reviewId }) => report.includes(reviewId));
      if (named && (mainOnly || (missing.hold && repeated && (!missing.groups.length || /\bHOLD\b/.test(report))))) {
        lastReviewRefusal.delete(manager);
        return;
      }
      lastReviewRefusal.set(manager, missing.state);
      const retryNotice = mainOnly ? " Nothing else is needed from you: yield now with each reviewId and any open finding in the report. Main resolves after you finish."
        : missing.hold ? " If the current evidence cannot close the findings, report HOLD with each reviewId and remaining blockers to Main as partial completion, not a pass."
        : repeated ? " Nothing changed since the previous refusal, so yielding again cannot pass; follow the listed steps before yielding again." : "";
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
