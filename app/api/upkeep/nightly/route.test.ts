import { expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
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
