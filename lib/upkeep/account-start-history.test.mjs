import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { collectAccountStart } from "./account-start.ts";

// 검증자 사례(F1-F4): 선택기와 같은 모델별 주간 한도, 시작 전 비활성 계정, 조직이 다른 같은 이메일, 쓸 수 없는 머리.
const A = "email:a@example.invalid|org:1", B = "email:b@example.invalid|org:1", C = "email:a@example.invalid|org:2";
const windows = (key, w) => [[key, "anthropic:7d", w], [key, "anthropic:5h", 0.1]];

async function probe(accounts, samples, { invalid = false, model = "claude-opus-4-6" } = {}) {
  const now = Date.now(), t = now - 3_600_000;
  const root = mkdtempSync(join(tmpdir(), "acct-hist-"));
  const sessions = join(root, "sessions");
  mkdirSync(sessions, { recursive: true });
  const db = new Database(join(root, "agent.db"));
  db.run("CREATE TABLE auth_credentials(id INTEGER, provider TEXT, identity_key TEXT, disabled_cause TEXT, created_at INTEGER, updated_at INTEGER)");
  db.run("CREATE TABLE usage_history(id INTEGER PRIMARY KEY, provider TEXT, account_key TEXT, limit_id TEXT, recorded_at INTEGER, used_fraction REAL, status TEXT, resets_at INTEGER)");
  for (const [i, [key, disabled]] of accounts.entries()) db.run("INSERT INTO auth_credentials VALUES(?,?,?,?,?,?)", [i + 1, "anthropic", key, disabled ?? null, Math.floor(t / 1000) - 300, Math.floor(t / 1000) - 100]);
  for (const [key, limit, f] of samples) db.run("INSERT INTO usage_history VALUES(NULL,?,?,?,?,?,?,?)", ["anthropic", "oauth|" + key, limit, t - 300000, f, "ok", now + 86400000]);
  db.close();
  writeFileSync(join(sessions, "1.jsonl"), JSON.stringify({ type: "session", id: "s", timestamp: new Date(t).toISOString() }) + "\n" + JSON.stringify({ type: "message", message: { role: "assistant", provider: "anthropic", ...(model ? { model } : {}), credentialId: 1, timestamp: t + 100 } }));
  if (invalid) writeFileSync(join(sessions, "2.jsonl"), JSON.stringify({ type: "session", id: "x", timestamp: "not-a-date" }));
  try {
    const r = await collectAccountStart(root, sessions, now);
    return r && [r.sessions, r.notLowest, r.undecidable];
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("F1 model-scoped weekly cap decides the ranking like the selector", async () => {
  const s = [...windows(A, 0.4), ...windows(B, 0.2), [A, "anthropic:7d:opus", 0.1], [B, "anthropic:7d:opus", 0.9]];
  assert.deepEqual(await probe([[A], [B]], s), [1, 0, 0]);
  // a different model ignores the opus cap: B is lower on the shared weekly
  assert.deepEqual(await probe([[A], [B]], s, { model: "claude-sonnet-4-6" }), [1, 1, 0]);
  // scoped caps recorded but the start model unknown -> undecidable, never a violation
  assert.deepEqual(await probe([[A], [B]], s, { model: null }), [1, 0, 1]);
});

test("F2 a credential disabled before the start is not a candidate", async () => {
  assert.deepEqual(await probe([[A], [B, "deleted by user"]], [...windows(A, 0.4), ...windows(B, 0.2)]), [1, 0, 0]);
  assert.deepEqual(await probe([[A], [B]], [...windows(A, 0.4), ...windows(B, 0.2)]), [1, 1, 0]);
});

test("F3 the same email in different organizations stays two accounts", async () => {
  assert.deepEqual(await probe([[A], [C]], [...windows(A, 0.4), ...windows(C, 0.2)]), [1, 1, 0]);
});

test("F4 a valid header with an unusable date leaves the source unmeasured", async () => {
  assert.equal(await probe([[A]], windows(A, 0.4), { invalid: true }), null);
});
