import { test } from "node:test";
import assert from "node:assert/strict";
import { utimesSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { collectAccountStart } from "./account-start.ts";
import { buildNightlyExport, planInboxRun, readNightlyInbox } from "./nightly-inbox.ts";

const fixture = JSON.parse(readFileSync(new URL("./fixture-report.json", import.meta.url), "utf8"));
const NOW = new Date("2026-11-08T00:00:00.000Z");
const H = 3_600_000;
const at = (h) => NOW.getTime() - h * H;
const iso = (h) => new Date(at(h)).toISOString();

/** 가짜 PC 하나: 별도 임시 HOME 아래 agent.db와 세션 디렉터리. */
function pc({ usage, creds, sessions }) {
  const home = mkdtempSync(join(tmpdir(), "acct-start-"));
  const agent = join(home, "agent");
  mkdirSync(join(agent, "sessions", "-cwd"), { recursive: true });
  const db = new Database(join(agent, "agent.db"));
  db.run("create table usage_history (id integer primary key autoincrement, recorded_at integer, provider text, account_key text, limit_id text, used_fraction real, status text, resets_at integer)");
  db.run("create table auth_credentials (id integer primary key, provider text, identity_key text)");
  for (const [h, email, limit, f, status = "ok", reset] of usage) db.run("insert into usage_history (recorded_at,provider,account_key,limit_id,used_fraction,status,resets_at) values (?,?,?,?,?,?,?)", [at(h), "anthropic", `oauth|account:x|email:${email}|org:o`, limit, f, status, reset === undefined ? at(h) + 100 * H : reset]);
  for (const [id, email] of creds) db.run("insert into auth_credentials values (?,?,?)", [id, "anthropic", `email:${email}|org:o`]);
  db.close();
  sessions.forEach(([name, h, cred, extra = []], i) => {
    const lines = [{ type: "session", id: `S${i}`, timestamp: iso(h), cwd: "/secret/path" }];
    if (extra.includes("nocred")) lines.push({ type: "message", message: { role: "assistant", provider: "anthropic", timestamp: at(h - 0.01) } });
    if (cred !== null) lines.push({ type: "message", message: { role: "assistant", provider: "anthropic", credentialId: cred, model: extra.includes("opus") ? "claude-opus-5-5" : undefined, timestamp: at(h - 0.01), content: "SECRET CONVERSATION" } });
    const dir = extra.includes("child") ? join(agent, "sessions", "-cwd", "parent") : join(agent, "sessions", "-cwd");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${name}.jsonl`);
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n"));
    utimesSync(file, new Date(at(h)), new Date(at(h))); // fixture clock, not the machine clock
  });
  return { home, agent, sessionsDir: join(agent, "sessions") };
}
const U = (h, e, w, f5 = 0.1) => [[h, e, "anthropic:7d", w], [h, e, "anthropic:5h", f5]];

test("account start: lowest / not lowest / undecidable / no-claude / child / old sessions", async () => {
  const p = pc({
    usage: [...U(50, "a@x", 0.5), ...U(50, "b@x", 0.2), ...U(50, "c@x", 0.1, 0.9), ...U(50, "d@x", 1.0, 0.1).map((r) => (r[2] === "anthropic:7d" ? [...r, "exhausted"] : r))],
    creds: [[1, "a@x"], [2, "b@x"], [3, "c@x"], [4, "d@x"]],
    sessions: [
      ["lowest", 10, 2], // b = lowest (c has 5h>=85% so goes last)
      ["notlowest", 9, 1], // a while b lower
      ["fivehour-last", 8, 3], // c 5h>=85% while a,b exist -> not lowest
      ["blocked", 7, 4], // exhausted account -> undecidable
      ["unknowncred", 6, 99], // credential gone -> undecidable
      ["nousage", 200, 2], // outside window (>7d)
      ["noclaude", 5, null],
      ["child", 4, 1, ["child"]], // sub-session, ignored
    ],
  });
  try {
    const agg = await collectAccountStart(p.agent, p.sessionsDir, NOW.getTime());
    assert.deepEqual({ ...agg, from: undefined, to: undefined }, { from: undefined, to: undefined, sessions: 6, notLowest: 2, undecidable: 2, withoutClaude: 1 });
    assert.ok(!JSON.stringify(agg).match(/@x|SECRET|S\d|path/));
  } finally { rmSync(p.home, { recursive: true, force: true }); }
});

test("account start: ties, missing 5h sample, removed account, unidentified first response, start-time sampling, scan failure", async () => {
  const p = pc({
    usage: [...U(50, "a@x", 0.5), ...U(50, "b@x", 0.6), [50, "c@x", "anthropic:7d", 0.1], ...U(50, "gone@x", 0.0)],
    creds: [[1, "a@x"], [2, "b@x"], [3, "c@x"]],
    sessions: [["tie", 10, 1]],
  });
  try {
    // c (weekly 0.1) has no 5h sample -> could rank ahead or not: undecidable; removed account "gone" ignored
    const agg = await collectAccountStart(p.agent, p.sessionsDir, NOW.getTime());
    assert.deepEqual([agg.sessions, agg.notLowest, agg.undecidable], [1, 0, 1]);
    // tie only (a and b identical, 5h known) -> undecidable
    const tie = pc({ usage: [...U(50, "a@x", 0.3), ...U(50, "b@x", 0.3)], creds: [[1, "a@x"], [2, "b@x"]], sessions: [["t", 10, 1]] });
    // truncated JSON line after the header -> first response unidentified, not "no Claude"
    const trunc = pc({ usage: U(50, "a@x", 0.3), creds: [[1, "a@x"]], sessions: [["t", 10, null]] });
    writeFileSync(join(trunc.sessionsDir, "-cwd", "t.jsonl"), readFileSync(join(trunc.sessionsDir, "-cwd", "t.jsonl"), "utf8") + '\n{"type":"message"');
    try {
      const t = await collectAccountStart(tie.agent, tie.sessionsDir, NOW.getTime());
      assert.deepEqual([t.sessions, t.notLowest, t.undecidable], [1, 0, 1]);
      const u = await collectAccountStart(trunc.agent, trunc.sessionsDir, NOW.getTime());
      assert.deepEqual([u.sessions, u.undecidable, u.withoutClaude], [1, 1, 0]);
    } finally { for (const d of [tie, trunc]) rmSync(d.home, { recursive: true, force: true }); }
    assert.equal(await collectAccountStart(p.agent, join(p.home, "nonexistent"), NOW.getTime()), null);
  } finally { rmSync(p.home, { recursive: true, force: true }); }
  // an account without a credential now may have been a better choice then: undecidable, never a decided pass; missing-5h competitor with a higher weekly cannot make a violation
  const q = pc({
    usage: [...U(50, "a@x", 0.4), ...U(50, "gone@x", 0.1), [50, "c@x", "anthropic:7d", 0.9]],
    creds: [[1, "a@x"], [3, "c@x"]],
    sessions: [["s", 10, 1], ["noid", 9, 1, ["nocred"]]],
  });
  // a sample recorded after session start (10:00) but before the first reply must not change the ranking
  const r = pc({ usage: [...U(50, "a@x", 0.1), ...U(50, "b@x", 0.5)], creds: [[1, "a@x"], [2, "b@x"]], sessions: [["s", 10, 1]] });
  const db = new Database(join(r.agent, "agent.db"));
  db.run("insert into usage_history (recorded_at,provider,account_key,limit_id,used_fraction,status,resets_at) values (?,?,?,?,?,?,?)", [at(10) + 18_000, "anthropic", "oauth|email:a@x|org:o", "anthropic:7d", 0.9, "ok", at(10) + 100 * H]);
  db.close();
  try {
    const agg = await collectAccountStart(q.agent, q.sessionsDir, NOW.getTime());
    assert.deepEqual([agg.sessions, agg.notLowest, agg.undecidable], [2, 0, 2]); // s: better removed account -> undecidable; noid -> unidentified first response
    const late = await collectAccountStart(r.agent, r.sessionsDir, NOW.getTime());
    assert.deepEqual([late.sessions, late.notLowest, late.undecidable], [1, 0, 0]);
  } finally { for (const d of [q, r]) rmSync(d.home, { recursive: true, force: true }); }
});

test("account start: stale/missing samples are undecidable; no usage data -> null", async () => {
  const stale = pc({ usage: [...U(300, "a@x", 0.5), ...U(300, "b@x", 0.2)], creds: [[1, "a@x"], [2, "b@x"]], sessions: [["s", 10, 1]] });
  const none = pc({ usage: [], creds: [[1, "a@x"]], sessions: [["s", 10, 1]] });
  try {
    // samples exist but expired before the session start -> counted, undecidable
    const agg = await collectAccountStart(stale.agent, stale.sessionsDir, NOW.getTime());
    assert.deepEqual([agg.sessions, agg.notLowest, agg.undecidable], [1, 0, 1]);
    // samples older than the 14d lookback are not loaded -> no data at all
    const ancient = pc({ usage: U(900, "a@x", 0.5), creds: [[1, "a@x"]], sessions: [["s", 10, 1]] });
    try { assert.equal(await collectAccountStart(ancient.agent, ancient.sessionsDir, NOW.getTime()), null); } finally { rmSync(ancient.home, { recursive: true, force: true }); }
    assert.equal(await collectAccountStart(none.agent, none.sessionsDir, NOW.getTime()), null);
    assert.equal(await collectAccountStart(join(none.home, "missing"), none.sessionsDir, NOW.getTime()), null);
  } finally { for (const p of [stale, none]) rmSync(p.home, { recursive: true, force: true }); }
});

test("two fake PCs plus an old bundle reach the cloud prompt; absent field reads as not measured", async () => {
  const home = pc({ usage: [...U(50, "a@x", 0.5), ...U(50, "b@x", 0.2)], creds: [[1, "a@x"], [2, "b@x"]], sessions: [["s1", 10, 2], ["s2", 9, 1], ["s3", 8, 99]] });
  const office = pc({ usage: [], creds: [[1, "a@x"]], sessions: [["s1", 10, 1]] });
  const inbox = mkdtempSync(join(tmpdir(), "acct-inbox-"));
  try {
    const mk = async (source, p, omit) => buildNightlyExport({ source, now: NOW, report: fixture, skillCandidates: [], errorsBySignature: {}, accountStart: omit ? undefined : await collectAccountStart(p.agent, p.sessionsDir, NOW.getTime()) });
    const bundles = [await mk("home", home), await mk("office", office), await mk("old", home, true)];
    assert.deepEqual(bundles[0].accountStart && [bundles[0].accountStart.sessions, bundles[0].accountStart.notLowest, bundles[0].accountStart.undecidable], [3, 1, 1]);
    assert.equal(bundles[1].accountStart, undefined);
    for (const b of bundles) writeFileSync(join(inbox, `${b.source}.json`), JSON.stringify(b));
    const { bundles: read } = readNightlyInbox(inbox, NOW);
    const prompt = planInboxRun(read, { date: "2026-11-07", sessionId: "p", worktree: "/w", startedAt: iso(24), regressionReviewDate: "2026-11-06", sources: {} }, NOW, [], "/r", "/o", { status: "ok", repo: "x/y", issues: [], partial: false }).prompt;
    const block = (s) => { const i = prompt.indexOf(`# ${s}\n`); return prompt.slice(i, prompt.indexOf("\n# ", i + 1)); };
    assert.match(block("home"), /## 새 세션 첫 계정 선택[\s\S]*새 Main 세션 3개 중 첫 계정이 집계 당시 1순위가 아니었던 세션 1개, 판정 못 함 1개, Claude 응답이 없어 대상이 아닌 세션 0개/);
    for (const s of ["office", "old"]) assert.match(block(s), /## 새 세션 첫 계정 선택[\s\S]*미측정으로 둡니다\. 0건이나 성공으로 읽지 않습니다/);
    console.log(block("home").split("\n").filter((l) => l.startsWith("- 새 Main")).join("\n"));
    // malformed field (notLowest > sessions) is dropped as not measured
    const bad = { ...bundles[0], source: "bad", accountStart: { ...bundles[0].accountStart, notLowest: 9 } };
    writeFileSync(join(inbox, "bad.json"), JSON.stringify(bad));
    assert.equal(readNightlyInbox(inbox, NOW).bundles.find((b) => b.source === "bad").accountStart, undefined);
  } finally { for (const d of [home.home, office.home, inbox]) rmSync(d, { recursive: true, force: true }); }
});

test("account start: BOM header counts; unreadable header leaves the source unmeasured; GET passes the aggregate to the bundle", async () => {
  const bom = pc({ usage: U(50, "a@x", 0.3), creds: [[1, "a@x"]], sessions: [["a", 10, 1], ["b", 9, 1]] });
  const bad = pc({ usage: U(50, "a@x", 0.3), creds: [[1, "a@x"]], sessions: [["a", 10, 1], ["b", 9, 1]] });
  try {
    const f = join(bom.sessionsDir, "-cwd", "a.jsonl");
    writeFileSync(f, "\uFEFF" + readFileSync(f, "utf8"));
    utimesSync(f, new Date(at(10)), new Date(at(10)));
    assert.equal((await collectAccountStart(bom.agent, bom.sessionsDir, NOW.getTime())).sessions, 2);
    const g = join(bad.sessionsDir, "-cwd", "a.jsonl");
    writeFileSync(g, '{"type":"sess');
    utimesSync(g, new Date(at(10)), new Date(at(10)));
    assert.equal(await collectAccountStart(bad.agent, bad.sessionsDir, NOW.getTime()), null);
    writeFileSync(g, readFileSync(join(bom.sessionsDir, "-cwd", "b.jsonl"), "utf8").replace(/"timestamp":"[^"]*"/, '"timestamp":"not-a-date"'));
    utimesSync(g, new Date(at(10)), new Date(at(10)));
    assert.equal(await collectAccountStart(bad.agent, bad.sessionsDir, NOW.getTime()), null);
  } finally { for (const d of [bom, bad]) rmSync(d.home, { recursive: true, force: true }); }
  // the export route must collect the aggregate and hand it to buildNightlyExport
  const route = readFileSync(new URL("../../app/api/upkeep/nightly/export/route.ts", import.meta.url), "utf8");
  assert.match(route, /collectAccountStart\(agentDir, sessionsDir, now\.getTime\(\)\)\.catch\(\(\) => null\)/);
  assert.match(route, /buildNightlyExport\(\{[\s\S]*\n\s+accountStart,\n[\s\S]*\}\);/);
});

test("account start: a removed-credential account that is provably worse does not make a start undecidable", async () => {
  const q = pc({ usage: [...U(50, "a@x", 0.4), ...U(50, "gone@x", 0.9)], creds: [[1, "a@x"]], sessions: [["s", 10, 1]] });
  try {
    const agg = await collectAccountStart(q.agent, q.sessionsDir, NOW.getTime());
    assert.deepEqual([agg.sessions, agg.notLowest, agg.undecidable], [1, 0, 0]);
  } finally { rmSync(q.home, { recursive: true, force: true }); }
});

test("account start: pace slack (elapsed - used) decides, unstarted 0% sits at 0, then weekly and 5h used", async () => {
  const W = 7 * 24 * H;
  const R = (elapsed) => at(10) + (1 - elapsed) * W; // reset time giving this elapsed share at the 10h session start
  const P = (e, w, reset, f5 = 0.1) => [[11, e, "anthropic:7d", w, "ok", reset], [11, e, "anthropic:5h", f5]];
  const run = async (usage, creds, sessions) => {
    const p = pc({ usage, creds, sessions });
    try {
      const agg = await collectAccountStart(p.agent, p.sessionsDir, NOW.getTime());
      return [agg.sessions, agg.notLowest, agg.undecidable];
    } finally { rmSync(p.home, { recursive: true, force: true }); }
  };
  // a: half used, half the week gone (slack 0) beats b: 20% used, 1/7 gone (slack < 0), though b is weekly-lowest
  const ab = [...P("a@x", 0.5, R(0.5)), ...P("b@x", 0.2, R(1 / 7))];
  assert.deepEqual(await run(ab, [[1, "a@x"], [2, "b@x"]], [["a", 10, 1]]), [1, 0, 0]);
  assert.deepEqual(await run(ab, [[1, "a@x"], [2, "b@x"]], [["b", 10, 2]]), [1, 1, 0]);
  // unstarted 0% (no reset) counts as 0 elapsed: ahead of over-pace d, behind under-pace e
  const idle = [[10.5, "c@x", "anthropic:7d", 0, "ok", null], [10.5, "c@x", "anthropic:5h", 0, "ok", null]];
  const cd = [...idle, ...P("d@x", 0.4, R(1 / 7))];
  assert.deepEqual(await run(cd, [[3, "c@x"], [4, "d@x"]], [["c", 10, 3], ["d", 10, 4]]), [2, 1, 0]);
  assert.deepEqual(await run([...idle, ...P("e@x", 0.3, R(6 / 7))], [[3, "c@x"], [5, "e@x"]], [["c", 10, 3]]), [1, 1, 0]);
  // 5h used >= 85% goes last even with the larger slack; equal slack and weekly: lower 5h used first
  assert.deepEqual(await run([...P("a@x", 0.5, R(0.9), 0.85), ...P("b@x", 0.5, R(0.5))], [[1, "a@x"], [2, "b@x"]], [["a", 10, 1]]), [1, 1, 0]);
  assert.deepEqual(await run([...P("a@x", 0.5, R(0.9), 0.84), ...P("b@x", 0.5, R(0.5))], [[1, "a@x"], [2, "b@x"]], [["a", 10, 1]]), [1, 0, 0]);
  const five = [...P("a@x", 0.4, R(0.5), 0.1), ...P("b@x", 0.4, R(0.5), 0.3)];
  assert.deepEqual(await run(five, [[1, "a@x"], [2, "b@x"]], [["a", 10, 1], ["b", 10, 2]]), [2, 1, 0]);
  // equal pace through different float paths (20% at 20% elapsed vs 50% at 50%) ties on slack, so lower weekly used wins
  assert.deepEqual(await run([...P("a@x", 0.2, R(0.2)), ...P("b@x", 0.5, R(0.5))], [[1, "a@x"], [2, "b@x"]], [["a", 10, 1], ["b", 10, 2]]), [2, 1, 0]);
  // the model's own weekly meter narrows a's slack (min applicable: -0.4), so b with more weekly used but slack 0 comes first
  const opus = [...P("a@x", 0.3, R(0.5)), [11, "a@x", "anthropic:7d:opus", 0.9, "ok", R(0.5)], ...P("b@x", 0.5, R(0.5))];
  assert.deepEqual(await run(opus, [[1, "a@x"], [2, "b@x"]], [["a", 10, 1, ["opus"]], ["b", 10, 2, ["opus"]]]), [2, 1, 0]);
});
