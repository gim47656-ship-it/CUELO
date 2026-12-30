import { expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mode = process.env.CUELO_WORKTREE_BOUNDARY_CASE;
if (!mode) {
  for (const name of ["route", "quota", "queue", "startup"]) test(`worktree boundary ${name}`, () => {
    const result = spawnSync(process.execPath, ["run", import.meta.filename], {
      cwd: process.cwd(), env: { ...process.env, CUELO_WORKTREE_BOUNDARY_CASE: name }, encoding: "utf8", timeout: 30_000,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain(`BOUNDARY OK ${name}`);
  });
} else {
  const root = mkdtempSync(join(tmpdir(), "cuelo-worktree-boundary-"));
  process.env.CUELO_EXTERNAL_UPDATE_ROOT = root;
  const id = "a0000000-0000-0000-0000-000000000001";
  try {
    if (mode === "route") {
      const git = (...args: string[]) => {
        const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
        if (result.exitCode) throw new Error(result.stderr.toString());
      };
      git("init", "-q", "--initial-branch=main"); git("config", "user.name", "Test"); git("config", "user.email", "test@example.invalid");
      writeFileSync(join(root, "base"), "base"); git("add", "."); git("commit", "-qm", "base");
      mock.module("../rpc-manager", () => ({
        getLiveSessionWorktreeUses: () => [], reserveWorktreeRemoval: () => ({ busy: [], release() {} }),
        startNewRpcSession: async (_request: unknown, cwd: string) => ({ realSessionId: id, session: { cwd, isAlive: () => true, send: async () => ({}) } }),
      }));
      mock.module("../session-reader", () => ({ invalidateSessionListCache() {}, listAllSessions: async () => [] }));
      mock.module("../file-access", () => ({ allowFileRoot() {}, getAllowedFileRoots: async () => [root], isExistingFilePathAllowed: () => true }));
      mock.module("../omp-runtime", () => ({ findModelWithRecovery() {}, getOmpRuntime() {}, getSettingsForCwd: async () => ({}) }));
      mock.module("../services/usage-runtime", () => ({ readUsageSnapshot() { throw new Error("unexpected usage read"); } }));
      mock.module("../update-maintenance", () => ({ getUpdateMutationBlock: () => null }));
      const { POST } = await import("../../app/api/agent/new/route");
      for (const flag of [true, undefined, false]) {
        const response = await POST(new Request("http://localhost:30141/api/agent/new", {
          method: "POST", headers: { "Content-Type": "application/json", Host: "localhost:30141", Origin: "http://localhost:30141" },
          body: JSON.stringify({ cwd: root, type: "ensure_session", ...(flag === undefined ? {} : { autoWorktree: flag }) }),
        }));
        const body = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(200);
        if (flag === true) expect(body.cwd).toMatch(/-worktrees\/wt-s-\d{8}-[a-f0-9]{8}$/);
        else expect(body.cwd).toBe(root);
        console.log(`POST autoWorktree=${flag}: ${flag === true ? "fresh wt/s" : "main"}`);
      }
    } else if (mode === "quota") {
      const { AccountPinError } = await import("../rpc/model-account");
      const starts: Record<string, unknown>[] = [];
      const prompts: unknown[] = [];
      let reads = 0;
      let scenario = "tight";
      let role: string | undefined = "openai-codex/gpt-6.3-astra";
      const settingsCwds: (string | undefined)[] = [];
      mock.module("../rpc-manager", () => ({
        getLiveSessionWorktreeUses: () => [], reserveWorktreeRemoval: () => ({ busy: [], release() {} }),
        startNewRpcSession: async (_key: unknown, cwd: string, options: Record<string, unknown>) => {
          starts.push(options);
          if (scenario === "pin" && options.accountOauthPosition !== undefined) throw new AccountPinError("not available");
          return { realSessionId: id, session: { cwd, isAlive: () => true, send: async (command: { type: string }) => {
            if (command.type === "prompt") prompts.push(command);
            return {};
          } } };
        },
      }));
      mock.module("../session-reader", () => ({ invalidateSessionListCache() {}, listAllSessions: async () => [] }));
      mock.module("../file-access", () => ({ allowFileRoot() {}, getAllowedFileRoots: async () => [root], isExistingFilePathAllowed: () => true }));
      mock.module("../update-maintenance", () => ({ getUpdateMutationBlock: () => null }));
      mock.module("../omp-runtime", () => ({
        getOmpRuntime: async () => ({}),
        getSettingsForCwd: async (cwd?: string) => { settingsCwds.push(cwd); return { getModelRole: () => role }; },
        findModelWithRecovery: async () => scenario === "missing" ? { miss: { provider: "anthropic", selector: "missing", providerKnown: false } } : {},
      }));
      mock.module("../services/usage-runtime", () => ({ readUsageSnapshot: async () => {
        reads++;
        if (scenario === "error") throw new Error("offline");
        if (scenario === "timeout") return new Promise(() => {});
        const limits = (usedFraction: number) => [{ id: "7d", scope: { windowId: "7d" }, amount: { usedFraction } }];
        if (scenario.startsWith("opus")) return { status: 200, body: JSON.stringify({ reports: [
          { provider: "anthropic", oauthPosition: 0, limits: [...limits(0.1),
            { id: "opus", scope: { tier: "opus", windowId: "7d" }, ...(scenario === "opus-tight" ? { status: "exhausted" } : { amount: { usedFraction: 0.1 } }) }] },
          { provider: "openai-codex", oauthPosition: 1, limits: limits(0.4) },
        ] }) };
        return { status: 200, body: JSON.stringify({ stale: scenario === "stale", reports: [
          { provider: "openai-codex", limits: limits(scenario === "ample" ? 0 : 1) },
          { provider: "anthropic", oauthPosition: 1, limits: limits(0.4) },
        ] }) };
      } }));
      const { POST } = await import("../../app/api/agent/new/route");
      const create = async (extra: Record<string, unknown>, status = 200) => {
        const response = await POST(new Request("http://localhost:30141/api/agent/new", {
          method: "POST", headers: { "Content-Type": "application/json", Host: "localhost:30141" },
          body: JSON.stringify({ cwd: root, type: "ensure_session", autoWorktree: false, ...extra }),
        }));
        const body = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(status);
        return body;
      };
      for (const useQuotaGuard of [undefined, false]) {
        expect((await create({ useQuotaGuard })).quotaGuard).toBeUndefined();
        expect(starts.pop()).toEqual({});
      }
      const explicit = { provider: "custom", modelId: "chosen" };
      const opt = { useQuotaGuard: true };
      expect(await create({ ...opt, ...explicit, oauthPosition: 0 })).toMatchObject({ oauthPosition: 0, quotaGuard: { applied: false } });
      expect(starts.pop()).toEqual({ initialModel: explicit, accountOauthPosition: 0 });
      expect(reads).toBe(0);
      const model = { provider: "anthropic", modelId: "claude-opus-5-6" };
      const first = await create({ ...opt, createRequestId: id });
      expect(first).toMatchObject({ oauthPosition: 1, quotaGuard: { ...model, applied: true, alias: "Claude 2", left: 60, count: 1, total: 1, max: 0, primaryProvider: "openai-codex", targetProvider: "anthropic" } });
      expect(starts.pop()).toMatchObject({ initialModel: model, accountOauthPosition: 1, thinkingLevel: "auto" });
      await create({ ...opt, thinkingLevel: "high" });
      expect(starts.pop()?.thinkingLevel).toBe("high");
      for (scenario of ["ample", "error", "stale", "timeout", "missing", "pin"]) {
        const result = await create({ ...opt, type: "prompt", message: scenario });
        expect(result.quotaGuard.applied).toBe(false);
        if (scenario === "stale") expect(result.quotaGuard.reason).toBe("usage_unavailable");
        expect(result.oauthPosition).toBeUndefined();
        expect(starts.pop()).toEqual({});
        expect(prompts.splice(0)).toEqual([{ type: "prompt", message: scenario }]);
        if (scenario === "pin") expect(starts.pop()?.accountOauthPosition).toBe(1);
        expect(starts).toEqual([]);
      }
      await create({ ...explicit, oauthPosition: 0 }, 500);
      expect(starts.splice(0)).toEqual([{ initialModel: explicit, accountOauthPosition: 0 }]);
      scenario = "ample";
      expect((await create({ ...opt, createRequestId: id })).quotaGuard).toEqual(first.quotaGuard);
      expect(starts).toEqual([]);

      role = "anthropic/claude-opus-5-6:auto";
      scenario = "opus-tight";
      const astra = { provider: "openai-codex", modelId: "gpt-6.3-astra" };
      expect(await create(opt)).toMatchObject({ oauthPosition: 1, quotaGuard: { ...astra, applied: true, alias: "Codex 2", left: 60, count: 1, total: 1, max: 0, primaryProvider: "anthropic", targetProvider: "openai-codex" } });
      expect(starts.pop()).toMatchObject({ initialModel: astra, accountOauthPosition: 1 });
      expect(settingsCwds.at(-1)).toBe(root);
      expect((await create({ ...opt, ...explicit })).quotaGuard).toEqual({ applied: false, reason: "explicit_model" });
      expect(starts.pop()).toEqual({ initialModel: explicit });
      for (const [nextScenario, nextRole] of [
        ["opus-healthy", role], ["opus-tight", undefined], ["opus-tight", "deepseek/deepseek-flash"],
      ] as const) {
        scenario = nextScenario; role = nextRole;
        const before = reads;
        const result = await create(opt);
        expect(result.quotaGuard).toEqual({ applied: false, reason: "no_recommendation" });
        expect(result.oauthPosition).toBeUndefined();
        expect(starts.splice(0)).toEqual([{}]);
        expect(reads - before).toBe(nextScenario === "opus-healthy" ? 1 : 0); // No usage read without a supported default.
      }
    } else if (mode === "queue") {
      mock.module("../rpc-manager", () => ({
        getDrainableRpcSessionIds: () => [id], getDialogRpcSessionIds: () => [], getRpcSession: () => ({ isAlive: () => true, drainState: () => ({}), stopForDrain: async () => ({ held: [] }) }), startRpcSession() {},
      }));
      mock.module("../session-reader", () => ({ buildSessionContext() {}, getSessionEntries() {}, resolveSessionPath() {} }));
      mock.module("../subagent-revive", () => ({ restoreReleasedChildren() {} }));
      mock.module("../update-wake", () => ({ notifyUpdateFailureToInitiator() {}, SERVER_FAILURE_CLIENT_ID: "test", wakeInitiatorWithoutReturningTab() {} }));
      const { handleInterruptRequest } = await import("../update-interrupt");
      mkdirSync(join(root, "interrupts"));
      writeFileSync(join(root, "interrupts", "request.json"), JSON.stringify({ id: "boundary", atUtc: new Date().toISOString() }));
      expect(await handleInterruptRequest(new Set(), new Set())).toBe(true);
      const { pendingResumeIds } = await import("./maintenance");
      expect(await pendingResumeIds()).toEqual(new Set([id]));
      console.log("real interrupt writer -> pendingResumeIds preserves queued session");
    } else if (mode === "startup") {
      const events: string[] = [];
      const { promise: gate, resolve: release } = Promise.withResolvers<void>();
      const { promise: finished, resolve: swept } = Promise.withResolvers<void>();
      mock.module("../attachment-cleanup", () => ({ ensureAttachmentCleanupScheduler() {} }));
      mock.module("../session-busy-state", () => ({ ensureSessionBusyStateWriter: async () => {} }));
      // Do not warm real models or load the RPC manager against the partial worktree runtime below.
      const usage = Promise.withResolvers<void>();
      const sidechat = Promise.withResolvers<void>();
      mock.module("../services/usage-runtime", () => ({ startUsageBackgroundJobs: usage.resolve }));
      mock.module("../services/sidechat-runtime", () => ({ startSidechatBackgroundJobs: sidechat.resolve }));
      mock.module("../update-interrupt", () => ({ recoverAbruptStop: async () => { events.push("recovery-start"); await gate; events.push("recovery-done"); return { queued: [id] }; } }));
      mock.module("./runtime", () => ({ maintainRecordedSessionWorktrees: async () => { events.push("sweep"); swept(); } }));
      process.env.NEXT_RUNTIME = "nodejs";
      const { register } = await import("../../instrumentation");
      await register();
      expect(events).not.toContain("sweep"); // Readiness is not blocked by recovery or cleanup.
      release(); await finished;
      expect(events).toEqual(["recovery-start", "recovery-done", "sweep"]);
      await Promise.all([usage.promise, sidechat.promise]);
      console.log("register returned before recovery; sweep followed recovery completion");
    }
    console.log(`BOUNDARY OK ${mode}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
    if (existsSync(`${root}-worktrees`)) rmSync(`${root}-worktrees`, { recursive: true, force: true });
  }
}
