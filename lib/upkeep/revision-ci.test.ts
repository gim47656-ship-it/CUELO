import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publicRevision } from "./public-revision.mjs";
import { ciForRevision } from "./revision-ci";

const source = "a".repeat(40), mirror = "b".repeat(40), other = "c".repeat(40);
const marker = `PUBLIC_COMMIT=gim47656-ship-it/CUELO@${mirror}`;
const own = { databaseId: 11, headSha: source, headBranch: "main", event: "push", workflowName: "CI",
  status: "completed", conclusion: "success", createdAt: "2026-12-01T00:00:00Z", displayTitle: "same title…" };
const publish = { ...own, databaseId: 12, workflowName: "Publish public mirror" };
const visible = { ...own, databaseId: 13, headSha: mirror };

test("publication parser accepts only the watcher marker, including its explicit none", () => {
  assert.equal(publicRevision(`publish\t${marker}\r\n`), mirror);
  assert.equal(publicRevision("PUBLIC_COMMIT=none (no public CI run)"), null);
  for (const log of ["", `${marker}\n${marker}`, `${marker}\nPUBLIC_COMMIT=none`]) {
    assert.throws(() => publicRevision(log), /Expected one PUBLIC_COMMIT/);
  }
  for (const log of [marker.slice(0, -1), marker.replace("CUELO@", "CUELO-private@"), `${marker}0`]) {
    assert.throws(() => publicRevision(log), /Unexpected public revision/);
  }
});

type Runs = (typeof own)[] | "offline";
async function lookup({ privateRuns = [own], publications = [publish], publicRuns = [visible], log = marker,
  revision = source, receipt }: { privateRuns?: Runs; publications?: Runs; publicRuns?: Runs; log?: string;
    revision?: string; receipt?: string | null } = {}) {
  const bin = mkdtempSync(join(tmpdir(), "revision-ci-"));
  const path = process.env.PATH;
  const reply = (runs: Runs) => runs === "offline" ? "exit 1" : `echo '${JSON.stringify(runs)}'`;
  try {
    writeFileSync(join(bin, "git"), `#!/bin/sh
[ "$*" = '-C . rev-parse --verify ${source.slice(0, 8)}^{commit}' ] || exit 1
echo ${source}
`, { mode: 0o755 });
    writeFileSync(join(bin, "gh"), `#!/bin/sh
echo "$*" >> "$0.calls"
[ "$1" = run ] || exit 1
op=$2; id=$3; shift 2
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) repo=$2;; --workflow) workflow=$2;; --commit) sha=$2;; --branch) branch=$2;; --event) event=$2;;
    --log) view=log;;
  esac
  shift
done
case "$op:$repo:$workflow:$branch:$event:$sha" in
  'list:gim47656-ship-it/CUELO-private:CI:main:push:${source}') ${reply(privateRuns)};;
  'list:gim47656-ship-it/CUELO-private:Publish public mirror:main:push:${source}') ${reply(publications)};;
  'list:gim47656-ship-it/CUELO:CI:main:push:${mirror}') ${reply(publicRuns)};;
  'view:gim47656-ship-it/CUELO-private::::') [ "$id:$view" = 12:log ] || exit 1; echo '${log}';;
  *) exit 1;;
esac
`, { mode: 0o755 });
    process.env.PATH = bin;
    const runs = await ciForRevision(".", revision, receipt);
    const calls = readFileSync(join(bin, "gh.calls"), "utf8");
    return { runs, calls };
  } finally {
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true });
  }
}

test("the exact published push is used even if its title changed; private abbreviations must resolve", async () => {
  const { runs, calls } = await lookup({ revision: source.slice(0, 8), receipt: null,
    publicRuns: [{ ...visible, displayTitle: "Sync from private workspace" }] });
  assert.deepEqual(runs?.map(r => [r.workflowName, r.headSha, r.conclusion]),
    [["비공개 CI", source, "success"], ["공개 CI", mirror, "success"]]);
  assert.doesNotMatch(calls, /displayTitle/);
  assert.doesNotMatch(JSON.stringify(runs), /PUBLIC_COMMIT|displayTitle|databaseId/);
  assert.equal(await ciForRevision("./missing-repo", source.slice(0, 9)), null);
});

test("a full receipt bypasses publication; no truncated public SHA can authorize a lookup", async () => {
  const { calls, runs } = await lookup({ receipt: mirror });
  assert.equal(calls.trim().split("\n").length, 2);
  assert.deepEqual(runs?.map(r => r.headSha), [source, mirror]);
  assert.equal((await lookup({ receipt: mirror.slice(0, 8) })).runs, null);
});

test("same-title foreign SHAs, ambiguous pushes, wrong workflows and missing conclusions are unknown", async () => {
  for (const publicRuns of [[{ ...visible, headSha: other }], [visible, visible],
    [{ ...visible, workflowName: "CI preview" }], [{ ...visible, conclusion: "" }]]) {
    assert.equal((await lookup({ publicRuns })).runs, null);
  }
  for (const publications of [[{ ...publish, headSha: other }], [publish, publish], [{ ...publish, event: "workflow_dispatch" }]]) {
    const { runs, calls } = await lookup({ publications });
    assert.equal(runs, null);
    assert.doesNotMatch(calls, /run view/);
  }
});

test("none, pending or failed publication and absent CI never borrow a previous successful run", async () => {
  for (const publications of [[], [{ ...publish, status: "queued", conclusion: "" }], [{ ...publish, conclusion: "failure" }]]) {
    const { runs, calls } = await lookup({ publications });
    assert.deepEqual(runs?.map(r => r.headSha), [source]);
    assert.doesNotMatch(calls, /run view/);
  }
  assert.deepEqual((await lookup({ log: "PUBLIC_COMMIT=none" })).runs?.map(r => r.headSha), [source]);
  assert.deepEqual((await lookup({ privateRuns: [], publicRuns: [] })).runs, []);
  assert.equal((await lookup({ log: "no marker" })).runs, null);
});

test("real pending and failed CI remain distinct from a failed lookup", async () => {
  const pending = await lookup({ publicRuns: [{ ...visible, status: "in_progress", conclusion: "" }] });
  assert.equal(pending.runs?.[1].status, "in_progress");
  assert.equal((await lookup({ publicRuns: "offline" })).runs, null);
  const failed = await lookup({ privateRuns: "offline", publicRuns: [{ ...visible, conclusion: "failure" }] });
  assert.deepEqual(failed.runs?.map(r => [r.headSha, r.conclusion]), [[mirror, "failure"]]);
  const privateFailure = await lookup({ privateRuns: [{ ...own, conclusion: "failure" }], publications: "offline" });
  assert.deepEqual(privateFailure.runs?.map(r => [r.headSha, r.conclusion]), [[source, "failure"]]);
});
