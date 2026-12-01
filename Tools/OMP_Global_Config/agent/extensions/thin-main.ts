import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { selectGitExecutor } from "../tools/git-finalizer/wsl-git";
import { messageText } from "../cuelo-plugins/requirement-carry/requirement-carry";
import { extractGuardBlock, isPathOwned, parseOwnedPaths, readGuardField } from "./command-guard/task-guard";
import { chainOf, collectChanges, currentInputBlobs, isCodeFile, isGateTarget, ledgerPath, reviewRequirements, reviewSize, sizeRequiresReview, spawnExec } from "./lib/cross-review";
import { readCrossReviewRecords } from "./lib/routing-ledger";

const MODE = "thin-main-mode";
const BASELINE = "thin-main-maker-baseline";
const GUIDANCE = "Dispatch a Maker with task and a TASK_GUARD brief. Keep review resolution and git_finalize with Main.";
const SWARM_GUIDANCE = `Thin Main is STRICT: coordinate only. Dispatch routine work too; prefer one Maker with ordered steps. Parallelize only independent slices.
Profiles: light NORMAL_DEEPSEEK; medium NORMAL_SONNET; heavy HARD_CODE_SOL / NORMAL_SOL; redesign HARD_ASTRA; explorer DeepSeek Flash (NORMAL_DEEPSEEK).
For 3+ gated code files, 50+ changed gated lines, a gate marker, or HIGH_RISK: yes, the authoring Maker runs cross_review (review) with its own selector, acceptance and checks. Also dispatch a separate Verifier: NORMAL_ASTRA for Anthropic/DeepSeek authors, NORMAL_OPUS for OpenAI authors. Give it a read-only TASK_GUARD brief with a unique cwd-relative verification report file in OWNED_PATHS, never the implementation paths. Have it run the declared acceptance checks on the frozen revision and report findings and evidence. Main resolves and finalizes.
Makers return concise results, evidence and artifact paths. Judge those without re-reading their work.`;
type Level = "off" | "on" | "strict";
type Manager = ExtensionContext["sessionManager"];
type Baseline = { root: string; files: [string, string][] };
type Call = { toolName: string; input: unknown };

function entryData(manager: Manager, type: string): unknown {
  const entry = manager.getBranch().findLast((item) => item.type === "custom" && item.customType === type);
  return entry?.type === "custom" ? entry.data : undefined;
}

function envLevel(): Level | undefined {
  switch (process.env.OMP_THIN_MAIN) {
    case "0":
    case "off": return "off";
    case "1": return "on";
    case "strict": return "strict";
  }
}

function mainLevel(manager: Manager): Level {
  const entry = entryData(manager, MODE);
  if (entry === "strict") return "strict";
  if (entry === true) return "on";
  return entry == null ? envLevel() ?? "strict" : "off";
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

async function worktree(cwd: string, owned?: readonly string[]) {
  const git = await selectGitExecutor(cwd);
  const exec = spawnExec(AbortSignal.timeout(10_000));
  const rootResult = await exec(git.command, ["rev-parse", "--show-toplevel"], { cwd });
  if (rootResult.code !== 0) {
    if (/not a git repository/i.test(rootResult.stderr ?? "")) return undefined;
    throw new Error(rootResult.stderr?.trim() || "Cannot resolve the Git worktree.");
  }
  const root = git.toPosix(rootResult.stdout.trimEnd());
  const status = await exec(git.command, ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], { cwd: root });
  if (status.code !== 0) throw new Error(status.stderr?.trim() || "Cannot read Git status.");
  const paths = status.stdout.split("\0").filter((entry) => entry.length > 3).map((entry) => entry.slice(3)).filter((path) => {
    if (!isCodeFile(path) && path !== ".finalize-checks.json") return false;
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
  if (required.length === 0) return [];
  const records = readCrossReviewRecords(ledgerPath());
  for (const record of records) {
    if (record.type !== "cross-review" || record.sessionId !== sessionId || !record.passable || record.probeResults?.length ||
        resolve(record.root) !== resolve(tree.root)) continue;
    const chain = chainOf(records, record.reviewId);
    if (!chain?.every((round) => round.passable && resolve(round.root) === resolve(tree.root))) continue;
    if (highRisk && !chain.some((round) => round.highRisk)) continue;
    const files = new Map(chain.flatMap((round) => round.probeResults?.length ? [] : round.files.map(({ path, blob }) => [path, blob] as const)));
    if (!required.every(({ path, blob }) => files.get(path) === blob)) continue;
    const inputs = record.inputs ?? [];
    if (inputs.length) {
      const current = await currentInputBlobs(tree.exec, tree.git, tree.root, inputs.map(({ path }) => path));
      if (!inputs.every(({ path, blob }) => current.get(path) === blob)) continue;
    }
    return [];
  }
  return required.map(({ path }) => path);
}

export default function thinMain(pi: ExtensionAPI): void {
  const makerModes = new WeakMap<Manager, Promise<boolean>>();
  const baselines = new WeakMap<Manager, Promise<void>>();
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

  async function toggle(args: string, ctx: ExtensionContext) {
    if (ctx.agent.kind !== "main") return;
    const value = args.trim();
    if (value === "on" || value === "off" || value === "strict") {
      pi.appendEntry(MODE, value === "strict" ? value : value === "on");
      await ctx.sessionManager.ensureOnDisk();
    } else if (value !== "status" && value !== "") {
      ctx.ui.notify("Usage: /thin-main on|off|strict|status", "warning");
      return;
    }
    ctx.ui.notify(`Thin Main is ${mainLevel(ctx.sessionManager).toUpperCase()} for this session.`, "info");
  }
  pi.registerCommand("thin-main", {
    description: "Set Thin Main for this session: /thin-main on|off|strict|status",
    handler: toggle,
  });
  // The web prompt path emits genuine RPC input even when its builtin slash dispatcher
  // does not handle an extension command. Do not act on injected or agent messages.
  pi.on("input", async (event, ctx) => {
    if (ctx.agent.kind !== "main" || event.source !== "rpc") return;
    const match = /^\/thin-main(?:[ \t]+([^\r\n]*))?$/.exec(event.text.trim());
    if (!match) return;
    await toggle(match[1] ?? "", ctx);
    return { action: "handled" };
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.agent.kind !== "main") return;
    const level = mainLevel(ctx.sessionManager);
    if (level === "off") return;
    if (entryData(ctx.sessionManager, MODE) === undefined) pi.appendEntry(MODE, level === "strict" ? level : true);
    const guidance = level === "strict" ? SWARM_GUIDANCE : `Thin Main is ON. ${GUIDANCE} Put HIGH_RISK: yes in the Maker brief for declared material risk. Direct writes stop once the current uncommitted code reaches the existing cross-review size threshold.`;
    return { systemPrompt: [...event.systemPrompt, guidance] };
  });

  pi.on("tool_call", async (event, ctx) => {
    const main = ctx.agent.kind === "main";
    const finishing = terminalSuccess(event);
    if (!main && (ctx.agent.name !== "maker" || (event.toolName === "yield" && !finishing))) return;
    try {
      const manager = ctx.sessionManager;
      if (main) {
        const level = mainLevel(manager);
        if (level === "off" || !writes(event, level === "strict")) return;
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
      if (!missing.length) return;
      const files = missing.map((path) => relative(ctx.cwd, join(tree.root, path)).split(sep).join("/"));
      return refuse(event, `[Thin Main] Completion requires a cross_review chain for the current content. Run cross_review with action:"review", files:${JSON.stringify(files)}, your own model selector in authors, acceptance and checks${brief.highRisk ? ", and highRisk:true" : ""}; use previousReviewId for an eligible delta. No remote or commit is needed. Report the reviewId and finding evidence to Main for resolve.`);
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
