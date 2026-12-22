import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearVerificationCache, issueRecoveryCode, setWebPassword } from "@/bin/web-auth-store.js";
import { rejectUnauthorizedRequest } from "@/lib/api-request-guard";
import { POST } from "./route";

const ENV_KEYS = ["CUELO_AUTH_FILE", "CUELO_PASSWORD"] as const;
let dir = "";
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  dir = mkdtempSync(join(tmpdir(), "cuelo-recovery-"));
  process.env.CUELO_AUTH_FILE = join(dir, "cuelo-auth.json");
  delete process.env.CUELO_PASSWORD;
});

afterEach(() => {
  clearVerificationCache();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(dir, { recursive: true, force: true });
});

test("an unreadable credential file is reported without revealing where it lives", async () => {
  writeFileSync(process.env.CUELO_AUTH_FILE!, "{ not json");
  const response = await POST(new Request("http://127.0.0.1:30141/api/web-access/recovery", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "request" }),
  }));
  expect(response.status).toBe(409);
  const body = await response.json() as { error: string };
  expect(body.error).toContain("could not be read");
  expect(body.error).not.toContain(dir);
  expect(body.error).not.toContain("cuelo-auth.json");
});

test("asking again while a code is pending keeps that code and still opens the form", async () => {
  setWebPassword("a-long-enough-password", { params: { cost: 16, keyLength: 32 } });
  const issued = issueRecoveryCode();
  if (!issued.ok) throw new Error("no code");
  const post = (body: object) => POST(new Request("http://127.0.0.1:30141/api/web-access/recovery", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  const again = await post({ action: "request" });
  expect([again.status, await again.json()]).toEqual([200, { ok: true, expiresAt: issued.expiresAt }]);
  for (let guess = 0; guess < 6; guess += 1) {
    expect((await post({ action: "complete", code: "0000-0000-0000", password: "brand-new-password" })).status).toBe(403);
  }
  const done = await post({ action: "complete", code: issued.code, password: "brand-new-password" });
  expect(done.status).toBe(200);

  // Strangers' wrong passwords do not keep the owner out right after the recovery.
  const open = (password: string, headers = {}) => rejectUnauthorizedRequest(new Request("http://127.0.0.1:30141/api/files", {
    headers: { host: "127.0.0.1:30141", authorization: `Basic ${btoa(`omp:${password}`)}`, ...headers },
  }), "/api/files");
  for (let guess = 0; guess < 10; guess += 1) await open(`wrong-${guess}`);
  expect((await open("brand-new-password"))?.status).toBe(429);
  expect(await open("brand-new-password", { cookie: done.headers.get("set-cookie")!.split(";")[0] })).toBeNull();
});
