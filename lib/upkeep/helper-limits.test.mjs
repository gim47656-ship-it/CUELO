import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectHelperLimits, helperLines, isLimitDetail } from "./helper-limits.ts";
import { buildNightlyExport, planInboxRun, readNightlyInbox } from "./nightly-inbox.ts";
import { inspectWorkspace, workspaceAge } from "./workspace.ts";
import { execFileSync } from "node:child_process";
import { readdirSync, renameSync, symlinkSync, utimesSync, realpathSync } from "node:fs";

const fixture = JSON.parse(readFileSync(new URL("./fixture-report.json", import.meta.url), "utf8"));
const NOW = new Date("2026-11-08T00:00:00.000Z");
const H = 3_600_000, DAY = 24 * H;
const iso = (h) => new Date(NOW.getTime() - h * H).toISOString();

test("M3 line grammar and limit classification match measure-sessions.py", () => {
  const text = [
    "gpt-5.5 실패: 429 usage limit reached",
    "anthropic/claude-x 실패：RESOURCE_EXHAUSTED",
    "gemini-3 건너뜀: 한도 냉각 중",
    "gpt-5.5 실패: network timeout",
    "gpt-5.5 실패: 요청 취소",
    "  indented 실패: 429",
    "gpt-5.5 오류: 429",
    "gpt-5.5 실패 429",
  ].join("\n");
  assert.deepEqual(helperLines(text), [
    { model: "gpt-5.5", kind: "실패", limit: true },
    { model: "anthropic/claude-x", kind: "실패", limit: true },
    { model: "gemini-3", kind: "건너뜀", limit: true },
    { model: "gpt-5.5", kind: "실패", limit: false },
    { model: "gpt-5.5", kind: "실패", limit: false },
  ]);
  for (const d of ["429", "限额", "usage limit", "한도", "RESOURCE_EXHAUSTED", "冷却"]) assert.equal(isLimitDetail(d), true, d);
  assert.equal(isLimitDetail("Usage Limit"), false); // case-sensitive like the Python rule
});

const entry = (h, tool, text, id) => JSON.stringify({ type: "message", id, timestamp: iso(h), message: { role: "toolResult", toolName: tool, isError: true, content: [{ type: "text", text }] } });
const exit = (h) => JSON.stringify({ type: "custom", customType: "session_exit", timestamp: iso(h), data: {} });

function pc(files) {
  const root = mkdtempSync(join(tmpdir(), "helper-limits-"));
  const sessions = join(root, "sessions", "-cwd");
  mkdirSync(sessions, { recursive: true });
  for (const [name, lines] of Object.entries(files)) {
    const parses = (l) => { try { JSON.parse(l); return true; } catch { return false; } };
    const withHeader = !lines[0] || !parses(lines[0]) || lines[0].includes('"type":"session"') ? lines : [JSON.stringify({ type: "session", id: name, timestamp: iso(100) }), ...lines];
    writeFileSync(join(sessions, name), withHeader.join("\n") + "\n");
    utimesSync(join(sessions, name), NOW, NOW); // fixed fixture mtime: independent of the machine clock
  }
  return { root, dir: join(root, "sessions") };
}

test("counts limit failures, skips and same-session repeats; session_exit and other sessions reset", async () => {
  const p = pc({
    "a.jsonl": [
      entry(50, "draft", "gpt-5.5 실패: 429 usage limit\nclaude-y 실패: network", "1"),
      entry(49, "skim", "gpt-5.5 건너뜀: 한도 냉각 중", "2"),
      entry(48, "consult", "gpt-5.5 실패: 한도", "3"), // repeat 1
      exit(47),
      entry(46, "lab_preflight", "gpt-5.5 실패: 429", "4"), // after exit: not a repeat
      entry(45, "draft", "gpt-5.5 실패: 429", "5"), // repeat 2
      entry(44, "bash", "gpt-5.5 실패: 429", "6"), // not a helper tool
      entry(24 * 9, "draft", "gpt-5.5 실패: 429", "7"), // outside window
      "not json",
    ],
    "b.jsonl": [entry(40, "draft", "gpt-5.5 실패: 429", "8"), entry(50, "draft", "gpt-5.5 실패: 429 usage limit\nclaude-y 실패: network", "1")], // exact fork copy of a.jsonl entry 1: counted once
  });
  try {
    const r = await collectHelperLimits(p.dir, NOW.getTime());
    assert.deepEqual({ ...r, from: undefined, to: undefined }, { from: undefined, to: undefined, results: 6, withLimitFailure: 5, limitFailures: 5, skipped: 1, repeats: 2 });
    assert.equal(r.to, NOW.toISOString());
    assert.equal(JSON.stringify(r).includes("gpt"), false);
  } finally { rmSync(p.root, { recursive: true, force: true }); }
});

test("helpers run as bash commands count by dispatch, and their lines come from the bash output", async () => {
  const bash = (h, id, toolCommands, text) => JSON.stringify({ type: "message", id, timestamp: iso(h), message: { role: "toolResult", toolName: "bash", toolCallId: `c${id}`, content: [{ type: "text", text }], details: { exitCode: 0, toolCommands } } });
  const run = (tool, mode = "execute") => ({ tool, mode, exitCode: 0 });
  const p = pc({ "a.jsonl": [
    bash(9, "1", [run("draft"), run("skim")], "m 실패: 429\nok"),
    entry(8, "consult", "m 실패: 429", "2"), // same model in the same session, called directly: repeat
    bash(7, "3", [run("draft", "help")], "m 실패: 429"), // help runs no model
    bash(6, "4", [run("recall")], "m 실패: 429"), // quoted by another tool
    bash(5, "5", undefined, "m 실패: 429"), // plain shell output
  ] });
  try {
    const { from, to, ...counts } = await collectHelperLimits(p.dir, NOW.getTime());
    assert.deepEqual(counts, { results: 3, withLimitFailure: 2, limitFailures: 2, skipped: 0, repeats: 1 });
  } finally { rmSync(p.root, { recursive: true, force: true }); }
});

test("unreadable sessions dir is not measured; empty dir is all zeros", async () => {
  assert.equal(await collectHelperLimits(join(tmpdir(), "no-such-helper-limits-dir"), NOW.getTime()), null);
  const p = pc({});
  try { assert.deepEqual((({ from, to, ...rest }) => rest)(await collectHelperLimits(p.dir, NOW.getTime())), { results: 0, withLimitFailure: 0, limitFailures: 0, skipped: 0, repeats: 0 }); } finally { rmSync(p.root, { recursive: true, force: true }); }
});

test("workspaceAge counts detected and younger-than-3-days; unknown list is not measured", () => {
  const n = NOW.getTime();
  assert.equal(workspaceAge({ worktrees: null, branches: [], banks: [], warnings: [] }, n), null);
  // a detected tree whose session and git times are both unknown makes the whole count unmeasured, not "0 under 3 days"
  assert.equal(workspaceAge({ worktrees: [{ path: "/x", branch: null, lastActive: null, activeAt: null }], branches: [], banks: [], warnings: [] }, n), null);
  assert.deepEqual(workspaceAge({ worktrees: [], branches: [], banks: [], warnings: [] }, n), { detected: 0, younger: 0 });
  const w = (lastActive, activeAt) => ({ path: "/x", branch: null, lastActive, activeAt });
  assert.deepEqual(workspaceAge({ worktrees: [w(n - 9 * DAY, n - 9 * DAY), w(n - 5 * DAY, n - 3 * DAY), w(n - 5 * DAY, n - DAY), w(null, n - 2 * DAY)], branches: [], banks: [], warnings: [] }, n), { detected: 4, younger: 2 });
});

test("two fake PCs plus an old bundle keep sources separate; absent or malformed fields read as 미측정", async () => {
  const home = pc({ "a.jsonl": [entry(5, "draft", "m 실패: 429", "1"), entry(4, "draft", "m 실패: 429", "2")] });
  const office = pc({ "a.jsonl": [entry(5, "skim", "m 실패: network", "1")] });
  const inbox = mkdtempSync(join(tmpdir(), "helper-inbox-"));
  try {
    const n = NOW.getTime();
    const mk = async (source, p, age, omit) => buildNightlyExport({ source, now: NOW, report: fixture, skillCandidates: [], errorsBySignature: {},
      helperLimits: omit ? undefined : await collectHelperLimits(p.dir, n), workspaceAge: omit ? undefined : age });
    const bundles = [await mk("home", home, { detected: 3, younger: 1 }), await mk("office", office, { detected: 0, younger: 0 }), await mk("old", home, null, true)];
    for (const b of bundles) writeFileSync(join(inbox, `${b.source}.json`), JSON.stringify(b));
    writeFileSync(join(inbox, "bad.json"), JSON.stringify({ ...bundles[0], source: "bad", helperLimits: { ...bundles[0].helperLimits, repeats: 5 }, workspaceAge: { detected: 1, younger: 2 } }));
    writeFileSync(join(inbox, "extra.json"), JSON.stringify({ ...bundles[0], source: "extra", helperLimits: { ...bundles[0].helperLimits, model: "gpt-5.5" }, workspaceAge: { detected: 1, younger: 0, path: "/x" } }));
    writeFileSync(join(inbox, "skipped.json"), JSON.stringify({ ...bundles[0], source: "skipped", workspaceAge: undefined, helperLimits: { ...bundles[0].helperLimits, results: 0, withLimitFailure: 0, limitFailures: 0, repeats: 0, skipped: 1 } }));
    const { bundles: read } = readNightlyInbox(inbox, NOW);
    for (const s of ["bad", "extra", "old", "skipped"]) { const b = read.find((x) => x.source === s); assert.equal(b.helperLimits, undefined, s); assert.equal(b.workspaceAge, undefined, s); }
    const prompt = planInboxRun(read, { date: "2026-11-07", sessionId: "p", worktree: "/w", startedAt: iso(24), regressionReviewDate: "2026-11-06", sources: {} }, NOW, [], "/r", "/o", { status: "ok", repo: "x/y", issues: [], partial: false }).prompt;
    const block = (s) => { const i = prompt.indexOf(`# ${s}\n`); return prompt.slice(i, prompt.indexOf("\n# ", i + 1)); };
    assert.match(block("home"), /도우미 결과 2개 중 한도 실패 줄이 있는 결과 2개\(한도 실패 2줄\), 건너뜀 0줄, 같은 세션 되부름 1건/);
    assert.match(block("home"), /탐지된 worktree 3개 중 마지막 사용이 3일 안인 것 1개/);
    assert.match(block("office"), /도우미 결과 1개 중 한도 실패 줄이 있는 결과 0개\(한도 실패 0줄\), 건너뜀 0줄, 같은 세션 되부름 0건/);
    assert.match(block("office"), /탐지된 worktree 0개 중 마지막 사용이 3일 안인 것 0개/);
    for (const s of ["old", "bad", "extra"]) {
      assert.match(block(s), /## 도우미 한도 복구 관찰[\s\S]*미측정으로 둡니다\. 0건이나 성공으로 읽지 않습니다/);
      assert.match(block(s), /## 남은 worktree 나이[\s\S]*미측정으로 둡니다\. 0개로 읽지 않습니다/);
    }
    for (const s of ["home", "office"]) console.log(s + "\n" + block(s).split("\n").filter((l) => /^- (도우미 결과|탐지된)/.test(l)).join("\n"));
  } finally { for (const d of [home.root, office.root, inbox]) rmSync(d, { recursive: true, force: true }); }
});

test("collector edge cases: time-ordered exit, text-block join, distinct call ids, symlinks, unparsable-only file", async () => {
  const call = (h, id, callId, text) => JSON.stringify({ type: "message", id, timestamp: iso(h), message: { role: "toolResult", toolName: "draft", toolCallId: callId, content: [{ type: "text", text }] } });
  // a delayed exit record written after both failures but timestamped before them does not suppress the repeat
  let p = pc({ "a.jsonl": [entry(5, "draft", "m 실패: 429", "a"), exit(8), entry(4, "draft", "m 실패: 429", "b")] });
  try { assert.equal((await collectHelperLimits(p.dir, NOW.getTime())).repeats, 1); } finally { rmSync(p.root, { recursive: true, force: true }); }
  // an exit stamped at the same instant as the second failure does not lie between the two failures
  p = pc({ "a.jsonl": [entry(5, "draft", "m 실패: 429", "a"), entry(4, "draft", "m 실패: 429", "b"), exit(4)] });
  try { assert.equal((await collectHelperLimits(p.dir, NOW.getTime())).repeats, 1); } finally { rmSync(p.root, { recursive: true, force: true }); }
  // text blocks are joined with a space like M3: a heading block does not create a line start
  p = pc({ "a.jsonl": [JSON.stringify({ type: "message", id: "1", timestamp: iso(2), message: { role: "toolResult", toolName: "draft", content: [{ type: "text", text: "summary" }, { type: "text", text: "m 실패: 429" }] } })] });
  try { assert.equal((await collectHelperLimits(p.dir, NOW.getTime())).limitFailures, 0); } finally { rmSync(p.root, { recursive: true, force: true }); }
  // same entry id and time with different call ids are distinct results
  p = pc({ "a.jsonl": [call(2, "x", "c1", "m 실패: 429")], "b.jsonl": [call(2, "x", "c2", "m 실패: 429")] });
  try { assert.equal((await collectHelperLimits(p.dir, NOW.getTime())).results, 2); } finally { rmSync(p.root, { recursive: true, force: true }); }
  // a symlinked .jsonl is not read
  p = pc({});
  const outside = join(p.root, "outside.jsonl");
  writeFileSync(outside, entry(2, "draft", "m 실패: 429", "z") + "\n");
  symlinkSync(outside, join(p.dir, "-cwd", "link.jsonl"));
  try { assert.equal((await collectHelperLimits(p.dir, NOW.getTime())).results, 0); } finally { rmSync(p.root, { recursive: true, force: true }); }
  // only-unparsable file -> not measured
  p = pc({ "a.jsonl": ['{"type":"message"'] });
  try { assert.equal(await collectHelperLimits(p.dir, NOW.getTime()), null); } finally { rmSync(p.root, { recursive: true, force: true }); }
});

test("detector to bundle: a fresh worktree is excluded by git activity, a 4-day-old one is detected and not younger", async () => {
  const root = mkdtempSync(join(tmpdir(), "ws-age-"));
  try {
    const now = Date.now();
    const git = (cwd, env, ...args) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "pipe", env: { ...process.env, ...env } });
    const repo = join(root, "repo");
    mkdirSync(repo);
    git(repo, {}, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a"), "a");
    git(repo, {}, "add", ".");
    git(repo, {}, "commit", "-qm", "a");
    const old = new Date(now - 4 * DAY);
    const oldTree = join(root, "wt-old"), freshTree = join(root, "wt-fresh");
    git(repo, { GIT_COMMITTER_DATE: `@${Math.floor(old.getTime() / 1000)} +0900` }, "worktree", "add", "-q", "-b", "wt/old", oldTree);
    git(repo, {}, "worktree", "add", "-q", "-b", "wt/fresh", freshTree);
    const path = (tree, name) => execFileSync("git", ["-C", tree, "rev-parse", "--path-format=absolute", "--git-path", name], { encoding: "utf8" }).trim();
    utimesSync(path(oldTree, "HEAD"), old, old);
    const found = await inspectWorkspace(realpathSync(repo), join(root, "agent"), {}, now);
    assert.deepEqual(found.worktrees.map((w) => w.branch), ["wt/old"]);
    assert.deepEqual(workspaceAge(found, now), { detected: 1, younger: 0 });
    // if the detector wrongly kept the fresh tree, the count would show it
    assert.deepEqual(workspaceAge({ ...found, worktrees: [...found.worktrees, { ...found.worktrees[0], branch: "wt/fresh", activeAt: now - 3600_000 }] }, now), { detected: 2, younger: 1 });
    const b = buildNightlyExport({ source: "s", now: new Date(now), report: fixture, skillCandidates: [], errorsBySignature: {}, workspaceAge: workspaceAge(found, now) });
    assert.deepEqual(b.workspaceAge, { detected: 1, younger: 0 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("repeat boundary: an exit at the first or second failure instant is not between them; one strictly between is", async () => {
  const at = async (files) => { const p = pc(files); try { return (await collectHelperLimits(p.dir, NOW.getTime())).repeats; } finally { rmSync(p.root, { recursive: true, force: true }); } };
  assert.equal(await at({ "a.jsonl": [entry(5, "draft", "m 실패: 429", "a"), exit(5), entry(4, "draft", "m 실패: 429", "b")] }), 1); // exit == T1
  assert.equal(await at({ "a.jsonl": [entry(5, "draft", "m 실패: 429", "a"), entry(4, "draft", "m 실패: 429", "b"), exit(4)] }), 1); // exit == T2
  assert.equal(await at({ "a.jsonl": [entry(5, "draft", "m 실패: 429", "a"), exit(4.5), entry(4, "draft", "m 실패: 429", "b")] }), 0); // strictly between
});

test("a regular file swapped for a symlink after listing is not read; a file just outside the mtime window with in-window events still counts", async () => {
  let p = pc({ "a.jsonl": [entry(2, "draft", "m 실패: 429", "a")] });
  const outside = join(p.root, "outside.jsonl");
  writeFileSync(outside, entry(2, "draft", "m 실패: 429", "z") + "\n");
  try {
    const swapped = await collectHelperLimits(p.dir, NOW.getTime(), { beforeOpen: (path) => { rmSync(path); symlinkSync(outside, path); } });
    assert.equal(swapped, null); // refused, never counted from outside the sessions dir
  } finally { rmSync(p.root, { recursive: true, force: true }); }
  p = pc({ "a.jsonl": [entry(2, "draft", "m 실패: 429", "a")] });
  const old = new Date(NOW.getTime() - 7.5 * DAY);
  try {
    utimesSync(join(p.dir, "-cwd", "a.jsonl"), old, old);
    assert.equal((await collectHelperLimits(p.dir, NOW.getTime())).results, 1); // inside the 1-day mtime margin
    const older = new Date(NOW.getTime() - 9 * DAY);
    utimesSync(join(p.dir, "-cwd", "a.jsonl"), older, older);
    assert.equal((await collectHelperLimits(p.dir, NOW.getTime())).results, 0); // beyond the margin: skipped by mtime
  } finally { rmSync(p.root, { recursive: true, force: true }); }
});

test("copied calls without an entry id dedup by toolCallId; distinct call ids stay distinct", async () => {
  const noId = (callId) => JSON.stringify({ type: "message", timestamp: iso(2), message: { role: "toolResult", toolName: "draft", toolCallId: callId, content: [{ type: "text", text: "m 실패: 429" }] } });
  const p = pc({ "a.jsonl": [noId("c1"), noId("c2")], "b.jsonl": [noId("c1")] });
  try { assert.equal((await collectHelperLimits(p.dir, NOW.getTime())).results, 2); } finally { rmSync(p.root, { recursive: true, force: true }); }
});

test("workspaceAge uses strict under-3-days: exactly 3 days old is not counted", () => {
  const n = NOW.getTime();
  const one = (activeAt) => workspaceAge({ worktrees: [{ path: "/x", branch: null, lastActive: null, activeAt }], branches: [], banks: [], warnings: [] }, n);
  assert.deepEqual(one(n - 3 * DAY), { detected: 1, younger: 0 });
  assert.deepEqual(one(n - 3 * DAY + 1), { detected: 1, younger: 1 });
});

test("zero results with positive skipped is rejected by the parser (unmeasured), while the same shape with one result is accepted", () => {
  const read = (results) => {
    const inbox = mkdtempSync(join(tmpdir(), "helper-skip-"));
    try {
      writeFileSync(join(inbox, "s.json"), JSON.stringify(buildNightlyExport({ source: "s", now: NOW, report: fixture, skillCandidates: [], errorsBySignature: {},
        helperLimits: { from: iso(7 * 24), to: NOW.toISOString(), results, withLimitFailure: 0, limitFailures: 0, skipped: 1, repeats: 0 } })));
      return readNightlyInbox(inbox, NOW).bundles[0].helperLimits;
    } finally { rmSync(inbox, { recursive: true, force: true }); }
  };
  assert.equal(read(0), undefined);
  assert.equal(read(1).skipped, 1);
});

test("temp repo with one fresh and one stale worktree: collector excludes the fresh one; rendered line shows 1 detected, 0 under 3 days; a wrongly kept fresh one would render 2 and 1", async () => {
  const root = mkdtempSync(join(tmpdir(), "ws-render-"));
  try {
    const now = NOW.getTime();
    const git = (cwd, env, ...args) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "pipe", env: { ...process.env, ...env } });
    const repo = join(root, "repo");
    mkdirSync(repo);
    git(repo, {}, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "a"), "a");
    git(repo, {}, "add", ".");
    git(repo, {}, "commit", "-qm", "a");
    const old = new Date(now - 4 * DAY), fresh = new Date(now - 3_600_000);
    const stale = join(root, "wt-stale"), young = join(root, "wt-young");
    git(repo, { GIT_COMMITTER_DATE: `@${Math.floor(old.getTime() / 1000)} +0900` }, "worktree", "add", "-q", "-b", "wt/stale", stale);
    git(repo, { GIT_COMMITTER_DATE: `@${Math.floor(fresh.getTime() / 1000)} +0900` }, "worktree", "add", "-q", "-b", "wt/young", young);
    const path = (tree, name) => execFileSync("git", ["-C", tree, "rev-parse", "--path-format=absolute", "--git-path", name], { encoding: "utf8" }).trim();
    utimesSync(path(stale, "HEAD"), old, old);
    utimesSync(path(young, "HEAD"), fresh, fresh);
    const found = await inspectWorkspace(realpathSync(repo), join(root, "agent"), {}, now);
    const render = (w) => {
      const inbox = mkdtempSync(join(tmpdir(), "ws-inbox-"));
      try {
        writeFileSync(join(inbox, "s.json"), JSON.stringify(buildNightlyExport({ source: "s", now: NOW, report: fixture, skillCandidates: [], errorsBySignature: {}, workspaceAge: w })));
        const { bundles } = readNightlyInbox(inbox, NOW);
        const prompt = planInboxRun(bundles, { date: "2026-11-07", sessionId: "p", worktree: "/w", startedAt: iso(24), regressionReviewDate: "2026-11-06", sources: {} }, NOW, [], "/r", "/o", { status: "ok", repo: "x/y", issues: [], partial: false }).prompt;
        return prompt.split("\n").filter((l) => l.startsWith("- 탐지된 worktree")).join();
      } finally { rmSync(inbox, { recursive: true, force: true }); }
    };
    assert.equal(render(workspaceAge(found, now)), "- 탐지된 worktree 1개 중 마지막 사용이 3일 안인 것 0개");
    const wrong = { ...found, worktrees: [...found.worktrees, { path: young, branch: "wt/young", lastActive: null, activeAt: fresh.getTime() }] };
    assert.equal(render(workspaceAge(wrong, now)), "- 탐지된 worktree 2개 중 마지막 사용이 3일 안인 것 1개");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("directory swapped to a symlink, final-component swap before the mtime check, and a header followed by a torn middle line are all unmeasured", async () => {
  let p = pc({ "a.jsonl": [entry(2, "draft", "m 실패: 429", "a")] });
  const sibling = join(p.root, "sibling");
  mkdirSync(sibling);
  writeFileSync(join(sibling, "a.jsonl"), [entry(2, "draft", "m 실패: 429", "x"), entry(1, "draft", "m 실패: 429", "y")].join("\n") + "\n");
  utimesSync(join(sibling, "a.jsonl"), NOW, NOW);
  try {
    assert.equal(await collectHelperLimits(p.dir, NOW.getTime(), { beforeOpen: () => { renameSync(join(p.dir, "-cwd"), join(p.root, "moved")); symlinkSync(sibling, join(p.dir, "-cwd")); } }), null);
  } finally { rmSync(p.root, { recursive: true, force: true }); }
  p = pc({ "a.jsonl": [entry(2, "draft", "m 실패: 429", "a")] });
  const oldFile = join(p.root, "old.jsonl");
  writeFileSync(oldFile, entry(2, "draft", "m 실패: 429", "z") + "\n");
  utimesSync(oldFile, new Date(NOW.getTime() - 30 * DAY), new Date(NOW.getTime() - 30 * DAY));
  try {
    assert.equal(await collectHelperLimits(p.dir, NOW.getTime(), { beforeOpen: (path) => { rmSync(path); symlinkSync(oldFile, path); } }), null);
  } finally { rmSync(p.root, { recursive: true, force: true }); }
  p = pc({ "a.jsonl": [JSON.stringify({ type: "session", id: "s", timestamp: iso(3) }), '{"type":"message"', entry(2, "draft", "m 실패: 429", "a")] });
  try { assert.equal(await collectHelperLimits(p.dir, NOW.getTime()), null); } finally { rmSync(p.root, { recursive: true, force: true }); }
  // two consecutive torn lines after a header: the first is not last
  p = pc({ "a.jsonl": ['{"type":"session"}', '{"type":', '{"id":'] });
  try { assert.equal(await collectHelperLimits(p.dir, NOW.getTime()), null); } finally { rmSync(p.root, { recursive: true, force: true }); }
  // a file removed right after open does not leak the fd, and the original directory restored after open is still rejected by inode
  p = pc({ "a.jsonl": [entry(2, "draft", "m 실패: 429", "a")] });
  const before = readdirSync("/proc/self/fd").length;
  try {
    assert.equal(await collectHelperLimits(p.dir, NOW.getTime(), { afterOpen: (path) => rmSync(path) }), null);
    // A leak adds an fd; another async handle in this process may close one meanwhile (seen under concurrent checks).
    assert.ok(readdirSync("/proc/self/fd").length <= before);
  } finally { rmSync(p.root, { recursive: true, force: true }); }
  p = pc({ "a.jsonl": [entry(2, "draft", "m 실패: 429", "a")] });
  try {
    // replace the file after open with a different inode at the same path
    assert.equal(await collectHelperLimits(p.dir, NOW.getTime(), { afterOpen: (path) => { rmSync(path); writeFileSync(path, entry(2, "draft", "m 실패: 429", "n") + "\n"); utimesSync(path, NOW, NOW); } }), null);
  } finally { rmSync(p.root, { recursive: true, force: true }); }
  // a torn final line only (session still being written) stays measured
  p = pc({ "a.jsonl": [entry(2, "draft", "m 실패: 429", "a"), '{"type":"message"'] });
  try { assert.equal((await collectHelperLimits(p.dir, NOW.getTime())).results, 1); } finally { rmSync(p.root, { recursive: true, force: true }); }
});

test("M3 fidelity: message timestamp fallback, headerless files ignored, exits from other sessions count, microsecond boundary", async () => {
  const hdr = JSON.stringify({ type: "session", id: "s", timestamp: iso(100) });
  const raw = (ts, text, id) => JSON.stringify({ type: "message", id, message: { role: "toolResult", toolName: "draft", timestamp: ts, content: [{ type: "text", text }] } });
  const run = async (files) => { const p = pc(files); try { return await collectHelperLimits(p.dir, NOW.getTime()); } finally { rmSync(p.root, { recursive: true, force: true }); } };
  let r = await run({ "a.jsonl": [hdr, raw(NOW.getTime() - 2 * H, "m 실패: 429", "1")] });
  assert.deepEqual([r.results, r.limitFailures], [1, 1]);
  r = await run({ "a.jsonl": [entry(2, "draft", "m 실패: 429", "1")].map((l) => l), "h.jsonl": [] });
  assert.equal(r.results, 1);
  const headerless = pc({});
  writeFileSync(join(headerless.dir, "-cwd", "n.jsonl"), entry(2, "draft", "m 실패: 429", "1") + "\n");
  utimesSync(join(headerless.dir, "-cwd", "n.jsonl"), NOW, NOW);
  try { assert.equal((await collectHelperLimits(headerless.dir, NOW.getTime())).results, 0); } finally { rmSync(headerless.root, { recursive: true, force: true }); }
  // an exit recorded in another session file between two failures suppresses the repeat
  r = await run({ "a.jsonl": [entry(5, "draft", "m 실패: 429", "a"), entry(4, "draft", "m 실패: 429", "b")], "b.jsonl": [exit(4.5)] });
  assert.equal(r.repeats, 0);
  // microsecond precision: exit .100900 is strictly after failure .100100 and before failure .101000
  const base = "2026-11-07T12:00:00";
  const at = (frac, id) => JSON.stringify({ type: "message", id, timestamp: `${base}.${frac}Z`, message: { role: "toolResult", toolName: "draft", content: [{ type: "text", text: "m 실패: 429" }] } });
  r = await run({ "a.jsonl": [at("100100", "1"), JSON.stringify({ type: "custom", customType: "session_exit", timestamp: `${base}.100900Z` }), at("101000", "2")] });
  assert.equal(r.repeats, 0);
  // fd is released when the hook throws right after open
  const p = pc({ "a.jsonl": [entry(2, "draft", "m 실패: 429", "a")] });
  const before = readdirSync("/proc/self/fd").length;
  try {
    for (let i = 0; i < 5; i++) assert.equal(await collectHelperLimits(p.dir, NOW.getTime(), { afterOpen: () => { throw new Error("stop"); } }), null);
    assert.ok(readdirSync("/proc/self/fd").length <= before);
  } finally { rmSync(p.root, { recursive: true, force: true }); }
});

test("header must sit within the first four physical lines; a torn line in a non-session file does not void valid sessions", async () => {
  const hdr = JSON.stringify({ type: "session", id: "s", timestamp: iso(100) });
  const p = pc({ "a.jsonl": [entry(2, "draft", "m 실패: 429", "a")] });
  const put = (name, lines) => { const f = join(p.dir, "-cwd", name); writeFileSync(f, lines.join("\n") + "\n"); utimesSync(f, NOW, NOW); };
  try {
    put("late.jsonl", ["", "", "", "", hdr, entry(2, "draft", "m 실패: 429", "b")]);
    put("n.jsonl", ["{}", "{}", "{}", "{}", "{", "{}"]);
    const r = await collectHelperLimits(p.dir, NOW.getTime());
    assert.equal(r.results, 1);
    put("ok.jsonl", ["", "", "", hdr, entry(2, "draft", "m 실패: 429", "c")]);
    assert.equal((await collectHelperLimits(p.dir, NOW.getTime())).results, 2);
  } finally { rmSync(p.root, { recursive: true, force: true }); }
});
