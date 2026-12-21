import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { proxy } from "../proxy";

const require = createRequire(import.meta.url);
const store = require("../bin/web-auth-store.js");

const PASSWORD = "a-long-enough-password";
const ENV_KEYS = ["CUELO_AUTH_FILE", "CUELO_PASSWORD"] as const;
let dir = "";
let saved: Record<string, string | undefined> = {};

// `proxy()` reads the server's own environment, so the test points it at a throwaway credential file.
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  dir = mkdtempSync(join(tmpdir(), "cuelo-proxy-"));
  process.env.CUELO_AUTH_FILE = join(dir, "cuelo-auth.json");
  delete process.env.CUELO_PASSWORD;
  store.setWebPassword(PASSWORD, { file: process.env.CUELO_AUTH_FILE, env: {}, params: { cost: 16, keyLength: 32 } });
});

afterEach(() => {
  store.clearVerificationCache();
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  rmSync(dir, { recursive: true, force: true });
});

function request(pathname: string, password?: string): NextRequest {
  const headers: Record<string, string> = { host: "127.0.0.1:30141" };
  if (password !== undefined) headers.authorization = `Basic ${Buffer.from(`omp:${password}`, "utf8").toString("base64")}`;
  return new NextRequest(`http://127.0.0.1:30141${pathname}`, { headers });
}

test("voice cues and stickers ask for the password before public/ or the asset-pack rewrite answers", async () => {
  for (const pathname of ["/audio/cues/manifest.json", "/audio/cues/done.mp3", "/stickers/pack/1.webp"]) {
    const refused = await proxy(request(pathname));
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toBe('Basic realm="cuelo", charset="UTF-8"');

    const allowed = await proxy(request(pathname, PASSWORD));
    expect(allowed.headers.get("x-middleware-next")).toBe("1");
  }
});

test("an unreadable credential file still fails closed with 503 on the asset paths", async () => {
  writeFileSync(process.env.CUELO_AUTH_FILE!, "{ not json");
  const response = await proxy(request("/audio/cues/manifest.json", PASSWORD));
  expect(response.status).toBe(503);
  expect(await response.text()).not.toContain(dir);
});
