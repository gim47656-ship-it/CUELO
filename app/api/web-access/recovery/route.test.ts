import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
