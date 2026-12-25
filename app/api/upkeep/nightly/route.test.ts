import { expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import * as rpc from "@/lib/rpc-manager";
import { NIGHTLY_WEEKLY_SECTION } from "@/lib/upkeep/nightly";
import * as worktrees from "@/lib/worktree";
import { POST } from "./route";

const now = new Date("2026-11-01T19:30:00.000Z");
const cases = [
  { label: "current", offset: 0 },
  { label: "tolerated", offset: 300_000 },
  { label: "over", offset: 300_001, warns: true },
  { label: "tomorrow", offset: 86_400_000, warns: true },
  { label: "eight-days", offset: -691_200_000 },
  { label: "stale", offset: -691_200_001, stale: true },
];

test("nightly dry run logs future timestamps for the operator and still plans work from those sources", async () => {
  const root = mkdtempSync(join(tmpdir(), "cuelo-nightly-route-"));
  const inbox = join(root, "inbox");
  const agentDir = join(root, "agent");
  const repo = join(root, "repo");
  const env = { CUELO_NIGHTLY_INBOX_DIR: inbox, CUELO_NIGHTLY_OUTBOX_DIR: join(root, "outbox"), CUELO_NIGHTLY_REPO: repo };
  const previousEnv = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  const previousAgentDir = getAgentDir();
  const log = spyOn(console, "log");
  // The real route plans normally with issue discovery unavailable; no external request leaves the test.
  const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline in route smoke"));
  const accepted: { source: string; skillsScannedAt: string }[] = [];
  const expectedWarnings: string[] = [];
  try {
    for (const dir of [inbox, agentDir, repo]) mkdirSync(dir);
    Object.assign(process.env, env);
    setAgentDir(agentDir);
    setSystemTime(now);
    for (const version of [1, 2]) {
      for (const { label, offset, warns, stale } of cases) {
        const source = `v${version}-${label}`;
        const generatedAt = new Date(now.getTime() + offset).toISOString();
        const file = `${source}.json`;
        writeFileSync(join(inbox, file), JSON.stringify({
          version, source, generatedAt, skillCandidates: [], toolFailures: [],
          problems: [{ id: "fixture/retained", title: "Retained evidence" }],
          ...(version === 2 ? { skillUsage: { rows: [], unused: [] }, failureExcerpts: [] } : {}),
        }));
        if (!stale) accepted.push({ source, skillsScannedAt: generatedAt });
        if (warns) expectedWarnings.push(`[upkeep/nightly] inbox warning ${file}: generatedAt ${generatedAt} is ${offset} ms ahead of collector time (bundle kept)`);
      }
    }

    const response = await POST(new Request("http://127.0.0.1:30141/api/upkeep/nightly?mode=inbox&dryRun=1", {
      method: "POST", headers: { host: "127.0.0.1:30141" },
    }));
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.action).toBe("planned");
    accepted.sort((a, b) => a.source.localeCompare(b.source));
    expect(body.plan.sources.map(({ source, skillsScannedAt }: (typeof accepted)[number]) => ({ source, skillsScannedAt }))).toEqual(accepted);
    expect(body.plan.jobs.problems).toEqual(accepted.map(({ source }) => `${source}:fixture/retained`));
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines.filter((line) => line.includes("inbox warning"))).toEqual(expectedWarnings);
    expect(lines.filter((line) => line.includes("inbox skipped"))).toEqual([
      "[upkeep/nightly] inbox skipped v1-stale.json: stale",
      "[upkeep/nightly] inbox skipped v2-stale.json: stale",
    ]);
    expect(readdirSync(inbox)).toHaveLength(12);
    expect(readdirSync(agentDir)).toEqual([]);
    expect(readdirSync(repo)).toEqual([]);
  } finally {
    fetch.mockRestore();
    log.mockRestore();
    setSystemTime();
    setAgentDir(previousAgentDir);
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("a nightly run that ended in a model error is picked up again after a restart, a completed one is not", async () => {
  const root = mkdtempSync(join(tmpdir(), "cuelo-nightly-recovery-"));
  const inbox = join(root, "inbox");
  const agentDir = join(root, "agent");
  const repo = join(root, "repo");
  const env = { CUELO_NIGHTLY_INBOX_DIR: inbox, CUELO_NIGHTLY_OUTBOX_DIR: join(root, "outbox"), CUELO_NIGHTLY_REPO: repo };
  const previousEnv = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  const previousAgentDir = getAgentDir();
  const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline in route smoke"));
  // No provider: the session only records the prompt it was handed.
  const prompts: string[] = [];
  const ids = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
  const start = spyOn(rpc, "startNewRpcSession").mockImplementation(async () => ({
    realSessionId: ids[prompts.length]!,
    session: { send: async ({ message }: { message: string }) => { prompts.push(message); }, shutdown: async () => {} },
  }) as never);
  const add = spyOn(worktrees, "addWorktree").mockImplementation(async () => ({ path: join(root, `wt${prompts.length}`) }) as never);
  const night = async (day: number, stopReason: string) => {
    const at = new Date(now.getTime() + day * 86_400_000);
    setSystemTime(at);
    writeFileSync(join(inbox, "pc.json"), JSON.stringify({
      version: 2, source: "pc", generatedAt: at.toISOString(), toolFailures: [], problems: [], skillUsage: { rows: [], unused: [] }, failureExcerpts: [],
      // Only the first night's bundle range contains this candidate; later bundles repeat it, as a PC export does.
      skillCandidates: [{ timestamp: new Date(now.getTime() - 3_600_000).toISOString(), memory: "candidate-from-night-one", sessionId: "s" }],
    }));
    const response = await POST(new Request("http://127.0.0.1:30141/api/upkeep/nightly?mode=inbox", { method: "POST", headers: { host: "127.0.0.1:30141" } }));
    const { sessionId } = await response.json();
    const dir = join(agentDir, "sessions", "-w-");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${at.toISOString().replace(/[:.]/g, "-")}_${sessionId}.jsonl`), [
      { type: "session", version: 3, id: sessionId, cwd: "/w", timestamp: at.toISOString() },
      { type: "message", id: "a", parentId: null, timestamp: at.toISOString(), message: { role: "assistant", content: [], stopReason } },
    ].map((row) => JSON.stringify(row)).join("\n") + "\n");
    return prompts.at(-1)!;
  };
  try {
    for (const dir of [inbox, agentDir, repo]) mkdirSync(dir);
    Object.assign(process.env, env);
    setAgentDir(agentDir);
    const weekly = NIGHTLY_WEEKLY_SECTION.split("\n")[0]!;
    const first = await night(0, "error");
    const second = await night(1, "stop");
    const third = await night(2, "stop");
    expect(prompts).toHaveLength(3);
    for (const prompt of [first, second]) {
      expect(prompt).toContain("candidate-from-night-one");
      expect(prompt).toContain(weekly);
    }
    expect(third).not.toContain("candidate-from-night-one");
    expect(third).not.toContain(weekly);
  } finally {
    start.mockRestore();
    add.mockRestore();
    fetch.mockRestore();
    setSystemTime();
    setAgentDir(previousAgentDir);
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
