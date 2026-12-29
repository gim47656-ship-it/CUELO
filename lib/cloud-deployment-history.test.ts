import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCloudHistoryReader, readCloudHistory } from "./cloud-deployment-history";

const start = Date.parse("2026-01-10T11:00:00Z");
const from = start + 150_000;
const to = from + 7_800;
const id = "1".repeat(32);
const second = "2".repeat(32);
const revision = "a".repeat(40);
const publicRevision = "b".repeat(40);
const next = "c".repeat(40);
const previous = "d".repeat(40);
const ready = { at: to, revision, publicRevision };
const firstLog = `START 2026-01-10T11:00:00Z trigger=timer
PREBUILD v1.2.3
unrelated build output
PREBUILT v1.2.3
REQUEST ${id}
PROFILE_SYNC ${revision} backup before
READY v1.2.3
`;
const nextLog = `START 2026-01-10T12:00:00Z trigger=button
PREBUILT v1.2.4
REQUEST ${second}
`;

function receipt(requestId = id, offset = 0, old = previous, target = publicRevision) {
  const stageHash = createHash("sha256").update(`wsl-git:${target}:${requestId}`).digest("hex");
  const finishedAtUtc = new Date(to + offset).toISOString();
  return {
    requestId, stageHash, schemaVersion: 2, kind: "wsl-update", completionContractVersion: 1,
    logPath: "/var/log/cuelo-cloud-update/update.log", startedAtUtc: new Date(from + offset).toISOString(), finishedAtUtc,
    revision: { from: old, to: target }, success: true, error: null, status: "succeeded", phase: "RESUME_PENDING",
    deployment: {
      requestId, stageHash, completionContractVersion: 1, completed: true, writeSafe: true, completedAtUtc: finishedAtUtc,
      service: { requestId, stageHash, ready: true, exact: true },
      rollback: { kind: "git-revision", revision: old, transactionRecorded: true },
    },
  };
}

const temp: string[] = [];
afterEach(() => {
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "cloud-history-"));
  temp.push(dir);
  const root = join(dir, "external-update");
  mkdirSync(join(root, "results"), { recursive: true });
  const log = join(dir, "update.log");
  const writeLog = (text: string) => writeFileSync(log, text);
  const writeActive = (requestId: string) => writeFileSync(join(root, "active.json"), JSON.stringify({ requestId }));
  const result = (key: string) => join(root, "results", `${key}.json`);
  const writeResult = (key: string, value: unknown) => writeFileSync(result(key), JSON.stringify(value));
  const installed = { revision, publicRevision };
  const reader = createCloudHistoryReader(log, async () => installed);
  writeLog(firstLog);
  writeActive(id);
  writeResult(id, receipt());
  return { log, writeLog, result, writeActive, writeResult, installed, read: () => reader(join(dir, "agent")) };
}

test("non-cloud checkout does not read cloud deployment files", async () => {
  expect(await readCloudHistory(join(tmpdir(), "agent"))).toBeNull();
});

test("build time and unsupported READY are not deployments; shared reads retain receipt times and both identities", async () => {
  const fx = fixture();
  fx.writeLog(`START 2026-01-08T12:00:00Z trigger=timer\nREADY v0.1.0\n${firstLog}START 2026-01-10T12:30:00Z trigger=timer\nUP_TO_DATE 1.2.3\n`);
  const [history, concurrent] = await Promise.all([fx.read(), fx.read()]);
  expect(concurrent).toBe(history);
  expect(history).toEqual({
    current: ready, ready: [ready], coveredFrom: from, cutovers: [{ from, to }], warnings: [],
    events: [{ at: from, kind: "start", revision: null }, { at: to, kind: "ready", revision }],
  });
  fx.installed.publicRevision = next;
  const mismatch = await fx.read();
  expect(mismatch.current).toBeNull();
  expect(mismatch.warnings.join()).toContain("일치하지");
  fx.installed.publicRevision = publicRevision;
  fx.installed.revision = previous;
  expect((await fx.read()).current).toBeNull();
});

test("rejects missing, malformed, misbound or unconfirmed receipts, including in-place edits after a warm read", async () => {
  const fx = fixture();
  expect((await fx.read()).current).toEqual(ready);
  const valid = receipt();
  for (const replacement of [
    { ...valid, success: false }, { ...valid, requestId: second }, { ...valid, revision: { from: previous, to: next } },
    { ...valid, startedAtUtc: valid.finishedAtUtc }, { ...valid, startedAtUtc: "2026-01-01T10:30:00Z" },
    { ...valid, deployment: { ...valid.deployment, completed: false } },
    ...[{ exact: false }, { ready: false }, { requestId: second }, { stageHash: "0".repeat(64) }].map(change => ({
      ...valid, deployment: { ...valid.deployment, service: { ...valid.deployment.service, ...change } },
    })),
  ]) {
    fx.writeResult(id, replacement);
    expect((await fx.read()).ready).toEqual([]);
  }
  fx.writeResult(id, valid);
  expect((await fx.read()).current).toEqual(ready);
  writeFileSync(fx.result(id), "{");
  expect((await fx.read()).current).toBeNull();
  rmSync(fx.result(id));
  expect((await fx.read()).ready).toEqual([]);
  rmSync(fx.log);
  expect((await fx.read()).warnings.length).toBeGreaterThan(0);
});

test("does not stitch across requests, accept an incomplete line, or extend a stale deployment", async () => {
  const fx = fixture();
  for (const log of [
    firstLog.replace("READY v1.2.3", "READY v1.2.4"), firstLog.slice(0, -1), firstLog.replace("PREBUILT", "PREBUILD"),
    firstLog.replace("PROFILE_SYNC", "START 2026-01-10T11:01:00Z trigger=button\nPROFILE_SYNC"),
    firstLog.replace("READY", "PROFILE_RESTORED\nREADY"), firstLog + firstLog,
  ]) {
    fx.writeLog(log);
    expect((await fx.read()).ready).toEqual([]);
  }
  fx.writeActive(second);
  fx.writeLog(firstLog);
  expect((await fx.read()).current).toBeNull();
  fx.writeLog(firstLog + nextLog);
  const missing = await fx.read();
  expect(missing.ready).toEqual([ready]);
  expect(missing.current).toBeNull();
  expect(missing.events.at(-1)?.revision).toBeNull();
  fx.writeResult(second, { ...receipt(second, 3_600_000, publicRevision, next), success: false, status: "failed", phase: "FAILED", error: "stale" });
  expect((await fx.read()).current).toBeNull();
});

test("a verified rollback restores an earlier pairing without changing READY; failed recovery leaves an unknown interval", async () => {
  const fx = fixture();
  const offset = 3_600_000;
  const failed = { ...receipt(second, offset, publicRevision, next), deployment: undefined, success: false, status: "failed", phase: "FAILED" };
  fx.writeActive(second);
  fx.writeResult(second, { ...failed, error: `update failed during sync; rolled back to ${publicRevision}` });
  fx.writeLog(`${firstLog}${nextLog}PROFILE_RESTORED\nROLLED_BACK ${publicRevision}\n`);
  const restored = await fx.read();
  expect(restored.ready).toEqual([ready]);
  expect(restored.current).toEqual(ready);
  expect(restored.cutovers).toEqual([{ from, to }, { from: from + offset, to: to + offset }]);
  expect(restored.events.slice(-2)).toEqual([
    { at: from + offset, kind: "start", revision }, { at: to + offset, kind: "rolled-back", revision },
  ]);
  fx.writeResult(second, { ...failed, error: "update failed during sync; rollback failed, operator recovery required" });
  fx.writeLog(`${firstLog}${nextLog}PROFILE_RESTORED\nROLLBACK_FAILED ${publicRevision}\n`);
  const unknown = await fx.read();
  expect(unknown.current).toBeNull();
  expect(unknown.events.at(-1)).toEqual({ at: to + offset, kind: "rollback-failed", revision: null });
  expect(unknown.ready).toEqual([ready]);
});
