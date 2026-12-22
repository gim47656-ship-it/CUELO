import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebAuthStoreOptions } from "../bin/web-auth-store.js";
import { guardRequest, rejectUnauthorizedRequest } from "./api-request-guard";

const require = createRequire(import.meta.url);
const store = require("../bin/web-auth-store.js");

const PASSWORD = "a-long-enough-password";
const dirs: string[] = [];
afterEach(() => {
  store.clearVerificationCache();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function authOptions(password: string | null): WebAuthStoreOptions & { file: string } {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-guard-"));
  dirs.push(dir);
  // An empty environment keeps the developer's CUELO_PASSWORD out of the decision.
  const options = { file: join(dir, "cuelo-auth.json"), env: {} as NodeJS.ProcessEnv, params: { cost: 16, keyLength: 32 } };
  if (password !== null) store.setWebPassword(password, options);
  return options;
}

function request(pathname: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://127.0.0.1:30141${pathname}`, { headers: { host: "127.0.0.1:30141", ...headers } });
}

const basic = (password: string) => `Basic ${Buffer.from(`omp:${password}`, "utf8").toString("base64")}`;

test("refuses an untrusted host or cross-site API call before any credential check", async () => {
  const locked = authOptions(PASSWORD);
  const foreign = await rejectUnauthorizedRequest(request("/api/attachments", { host: "evil.example" }), "/api/attachments", locked);
  expect(foreign?.status).toBe(403);
  expect(await foreign?.json()).toEqual({ error: "Untrusted API request" });

  const crossSite = await rejectUnauthorizedRequest(
    request("/api/attachments", { "sec-fetch-site": "cross-site", authorization: basic(PASSWORD) }),
    "/api/attachments",
    locked,
  );
  expect(crossSite?.status).toBe(403);

  const page = await rejectUnauthorizedRequest(request("/", { host: "evil.example" }), "/", locked);
  expect(page?.status).toBe(403);
  expect(await page?.text()).toBe("Untrusted request");
});

test("asks for the password with the Basic challenge and lets the right one through", async () => {
  const locked = authOptions(PASSWORD);
  const api = await rejectUnauthorizedRequest(request("/api/attachments"), "/api/attachments", locked);
  expect(api?.status).toBe(401);
  expect(api?.headers.get("www-authenticate")).toBe('Basic realm="cuelo", charset="UTF-8"');
  expect(api?.headers.get("cache-control")).toBe("no-store");
  expect(await api?.json()).toEqual({ error: "Authentication required", recoveryPath: "/recover" });

  const page = await rejectUnauthorizedRequest(request("/"), "/", locked);
  expect(page?.status).toBe(401);
  expect(page?.headers.get("content-type")).toBe("text/html; charset=utf-8");

  expect((await rejectUnauthorizedRequest(request("/api/attachments", { authorization: basic("wrong") }), "/api/attachments", locked))?.status).toBe(401);
  expect(await rejectUnauthorizedRequest(request("/api/attachments", { authorization: basic(PASSWORD) }), "/api/attachments", locked)).toBeNull();
  expect(await rejectUnauthorizedRequest(request("/api/attachments"), "/api/attachments", authOptions(null))).toBeNull();
});

test("keeps recovery reachable while locked and refuses everything else when the credential is unreadable", async () => {
  const broken = authOptions(PASSWORD);
  writeFileSync(broken.file, "{ not json");
  expect(await rejectUnauthorizedRequest(request("/recover"), "/recover", broken)).toBeNull();
  expect(await rejectUnauthorizedRequest(request("/api/web-access/recovery"), "/api/web-access/recovery", broken)).toBeNull();
  const api = await rejectUnauthorizedRequest(request("/api/attachments", { authorization: basic(PASSWORD) }), "/api/attachments", broken);
  expect(api?.status).toBe(503);
  expect(api?.headers.get("cache-control")).toBe("no-store");
});

test("answers 429 without a Basic challenge once wrong passwords spend the budget, and keeps recovery open", async () => {
  const locked = authOptions(PASSWORD);
  for (let guess = 0; guess < 10; guess += 1) {
    const wrong = await rejectUnauthorizedRequest(request("/api/files", { authorization: basic(`wrong-${guess}`) }), "/api/files", locked);
    expect(wrong?.status).toBe(401);
  }

  const api = await rejectUnauthorizedRequest(request("/api/files", { authorization: basic(PASSWORD) }), "/api/files", locked);
  expect(api?.status).toBe(429);
  expect(Number(api?.headers.get("retry-after"))).toBeGreaterThan(0);
  expect(api?.headers.get("www-authenticate")).toBeNull();
  expect(await api?.json()).toEqual({ error: "Too many wrong passwords. Wait a moment and try again." });

  const page = await rejectUnauthorizedRequest(request("/audio/cues/manifest.json", { authorization: basic("another-guess") }), "/audio/cues/manifest.json", locked);
  expect(page?.status).toBe(429);
  expect(await rejectUnauthorizedRequest(request("/recover"), "/recover", locked)).toBeNull();

  // The unavailable contract outranks the budget: a broken file is still 503, not 429.
  writeFileSync(locked.file, "{ not json");
  expect((await rejectUnauthorizedRequest(request("/api/files", { authorization: basic(PASSWORD) }), "/api/files", locked))?.status).toBe(503);
});

test("a signed-in page load marks the browser, which strangers' wrong passwords then cannot lock out", async () => {
  const locked = authOptions(PASSWORD);
  const signedIn = { authorization: basic(PASSWORD) };
  const first = await guardRequest(request("/", signedIn), "/", locked);
  expect(first.rejection).toBeNull();
  expect(first.setCookie).toMatch(/^cuelo-known-client=[\w-]{43}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/);
  const cookie = `theme=dark; ${first.setCookie!.split(";")[0]}`;

  // Never without a login, on other paths, on an unlocked server, or again once the browser has it.
  expect((await guardRequest(request("/", { authorization: basic("wrong") }), "/", locked)).setCookie).toBeUndefined();
  expect((await guardRequest(request("/recover"), "/recover", locked)).setCookie).toBeUndefined();
  expect((await guardRequest(request("/api/files", signedIn), "/api/files", locked)).setCookie).toBeUndefined();
  expect((await guardRequest(request("/"), "/", authOptions(null))).setCookie).toBeUndefined();
  expect((await guardRequest(request("/", { ...signedIn, cookie }), "/", locked)).setCookie).toBeUndefined();

  for (let guess = 0; guess < 10; guess += 1) {
    await rejectUnauthorizedRequest(request("/api/files", { authorization: basic(`wrong-${guess}`) }), "/api/files", locked);
  }
  expect((await rejectUnauthorizedRequest(request("/api/files", signedIn), "/api/files", locked))?.status).toBe(429);
  expect(await rejectUnauthorizedRequest(request("/api/files", { ...signedIn, cookie }), "/api/files", locked)).toBeNull();
  // The mark alone opens nothing.
  expect((await rejectUnauthorizedRequest(request("/api/files", { cookie }), "/api/files", locked))?.status).toBe(401);
});

test("the proxy skips only the streaming upload path and covers its sub-routes and the asset paths", () => {
  const pathnames = [
    "/api/attachments", "/", "/recover", "/api", "/api/files", "/api/attachments/draft", "/api/attachments/att_0/transcription",
    "/api/attachment-settings", "/api/attachmentsx", "/api/web-access/recovery",
    "/audio/cues/manifest.json", "/audio/cues/done.mp3", "/stickers/pack/1.webp", "/api/asset-pack/audio/cues/done.mp3",
  ];
  // Next's matcher compiler loads its node environment, which wraps the process-wide console around
  // request storage this test process already created without it; later test files would then throw
  // on every console call. Compile the real `proxy.ts` matcher in a child process instead.
  const script = `
    const { getMiddlewareMatchers } = require("next/dist/build/analysis/get-page-static-info.js");
    const { config } = require(${JSON.stringify(join(import.meta.dir, "..", "proxy.ts"))});
    const matchers = getMiddlewareMatchers(config.matcher, {});
    const pathnames = ${JSON.stringify(pathnames)};
    process.stdout.write(JSON.stringify(Object.fromEntries(pathnames.map((p) => [p, matchers.some((m) => new RegExp(m.regexp).test(p))]))));
  `;
  const result = spawnSync(process.execPath, ["-e", script], { cwd: join(import.meta.dir, ".."), encoding: "utf8", timeout: 60_000 });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual(Object.fromEntries(pathnames.map((p) => [p, p !== "/api/attachments"])));
});
