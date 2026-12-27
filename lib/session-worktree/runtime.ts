import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, sep } from "node:path";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { getLiveSessionWorktreeUses, reserveWorktreeRemoval, startNewRpcSession, type AgentSessionWrapper, type RpcSessionStartOptions } from "../rpc-manager";
import { removedAutoWorktreeRoot, rollbackUnstartedWorktree, selectSessionWorktree, sweepSessionWorktrees, withRepositoryLock, type LiveUse, type Selection } from "./index";
import { findStaleAutoWorktrees, runWorktreeMaintenance, sessionWorktreeRoots } from "./maintenance";
import { listAllSessions } from "../session-reader";

import { AccountPinError } from "../rpc/model-account";
import type { MainPresetSelection } from "../hanse-resource-client";
import type { QuotaGuardProvider } from "../new-session-quota-guard";

export type QuotaGuardResult = { applied: false; reason: string } | (MainPresetSelection & {
  applied: true; oauthPosition: number; displayAlias: string; left: number; total: number; count: number; max: number | null;
  primaryProvider: QuotaGuardProvider; targetProvider: QuotaGuardProvider;
});
type Started = { session: AgentSessionWrapper; realSessionId: string; oauthPosition?: number; quotaGuard?: QuotaGuardResult } & Selection;
const globals = globalThis as typeof globalThis & {
  __cueloWorktreeRequests?: Map<string, { result: Promise<Started>; expires: number }>;
  __cueloResumeWorktrees?: Map<string, string>;
};
const pending = globals.__cueloResumeWorktrees ??= new Map<string, string>();
const host = {
  live: (): LiveUse[] => [...getLiveSessionWorktreeUses(), ...Array.from(pending, ([id, cwd]) => ({ id, cwd }))],
  // Read at call time: inside the rpc-manager -> registry -> wrapper -> runtime cycle the bundled facade export is still undefined here.
  reserve: (path: string) => reserveWorktreeRemoval(path),
  // Match the owner selectSessionWorktree records, also when the agent directory changed after import.
  get agentDir() { return getAgentDir(); },
};
export async function startSessionWithWorktree(
  requestId: string | undefined,
  cwd: string,
  options: RpcSessionStartOptions,
  selection: { issue?: unknown; autoWorktree?: boolean },
  quotaGuard?: QuotaGuardResult,
): Promise<Started> {
  const requests = globals.__cueloWorktreeRequests ??= new Map();
  for (const [key, entry] of requests) if (entry.expires <= Date.now()) requests.delete(key);
  if (requestId) {
    const prior = requests.get(requestId);
    if (prior) {
      const result = await prior.result;
      if (result.session.isAlive()) return result;
      requests.delete(requestId);
    }
  }
  const requestedAt = Date.now();
  const result = withRepositoryLock(cwd, async () => {
    const lockedAt = Date.now();
    const selected = await selectSessionWorktree(cwd, host, { ...selection, agentDir: getAgentDir() });
    const selectedAt = Date.now();
    try {
      // Keep both attempts inside one worktree reservation and cache the winning decision with the session.
      let started;
      if (quotaGuard?.applied) {
        const { provider, modelId, oauthPosition } = quotaGuard;
        try {
          started = await startNewRpcSession(requestId, selected.cwd, {
            ...options, initialModel: { provider, modelId }, accountOauthPosition: oauthPosition,
            requireRecommendedModel: true,
            thinkingLevel: options.thinkingLevel ?? "auto",
          });
        } catch (error) {
          if (!(error instanceof AccountPinError)) throw error;
          console.warn("[quota-guard] recommended account pin failed; using default", error.message);
          quotaGuard = { applied: false, reason: "pin_failed" };
        }
      }
      started ??= await startNewRpcSession(requestId, selected.cwd, options);
      // lockMs covers the repository lookup and waiting behind another holder of this repository's lock.
      console.info("[session-worktree] start timing", { cwd: started.session.cwd, lockMs: lockedAt - requestedAt,
        selectMs: selectedAt - lockedAt, startMs: Date.now() - selectedAt, createdWorktree: selected.created !== undefined });
      const oauthPosition = quotaGuard?.applied ? quotaGuard.oauthPosition : options.accountOauthPosition;
      return { ...started, ...selected, cwd: started.session.cwd, quotaGuard, oauthPosition };
    } catch (error) {
      await rollbackUnstartedWorktree(selected);
      throw error;
    }
  });
  if (requestId) {
    const entry = { result, expires: Date.now() + 10 * 60_000 };
    requests.set(requestId, entry);
    void result.catch(() => { if (requests.get(requestId) === entry) requests.delete(requestId); });
  }
  return result;
}

/** Existing-cwd resumes do not change. The lease bridges selection to runtime registration. */
export async function prepareResumedWorktree(manager: Pick<SessionManager, "getRecordedCwd" | "setCwdWithoutRelocation">): Promise<(() => void) | undefined> {
  const recorded = manager.getRecordedCwd();
  if (!recorded || existsSync(recorded)) return undefined;
  const root = removedAutoWorktreeRoot(recorded);
  if (!root) return undefined;
  return withRepositoryLock(root, async () => {
    const relocatedAt = Date.now();
    const suffix = recorded.slice(`${root}-worktrees${sep}`.length).split(sep).slice(1).join(sep);
    const requested = suffix && existsSync(join(root, suffix)) ? join(root, suffix) : root;
    const selected = await selectSessionWorktree(requested, host, { agentDir: getAgentDir() });
    console.info("[session-worktree] resume relocated", { from: recorded, to: selected.cwd, selectMs: Date.now() - relocatedAt });
    const id = `resume:${randomUUID()}`;
    pending.set(id, selected.cwd);
    try { manager.setCwdWithoutRelocation(selected.cwd); }
    catch (error) { pending.delete(id); await rollbackUnstartedWorktree(selected); throw error; }
    return () => { pending.delete(id); };
  });
}

export async function notifySessionWorktreeClosed(cwd: string): Promise<void> {
  try {
    const root = removedAutoWorktreeRoot(cwd) ?? cwd;
    const results = await sweepSessionWorktrees(root, host);
    for (const result of results) if (result.removed || result.reason?.includes("Error")) console.info("[session-worktree]", result);
  } catch (error) {
    console.error("[session-worktree] cleanup failed:", error);
  }
}
export function sweepUnusedSessionWorktrees(cwd: string) {
  return sweepSessionWorktrees(cwd, host);
}

export async function maintainRecordedSessionWorktrees(trigger: "startup" | "morning", dryRun = false): Promise<void> {
  if (dryRun) return;
  try {
    await runWorktreeMaintenance(trigger, host, await listAllSessions());
  } catch (error) { console.error("[session-worktree] maintenance failed:", error); }
}

export async function inspectRecordedStaleWorktrees() {
  const sessions = await listAllSessions();
  const roots = sessionWorktreeRoots([...sessions.map((s) => s.cwd), ...host.live().map((s) => s.cwd)]);
  return findStaleAutoWorktrees(roots, host, sessions);
}
