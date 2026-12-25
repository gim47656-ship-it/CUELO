import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { AuditBusyError, cancelAudit, getAudit, listAudits, startAudit } from "./runner";
import { ScopeError, ScopeGuard, classifyAddress, parseScope } from "./scope";
import { readAdvisories } from "./source-checks";
import { ScopeConflictError, loadScope, saveScope } from "./store";
import type { AuditRecord, SecurityScope } from "./types";

const PROOF = "cuelo-verify=0123456789abcdef";
const EMAIL = "hong@shop.example";
const temps: string[] = [];
const hits: Array<{ url: string; cookie?: string }> = [];
let server: http.Server;
let other: http.Server;
let otherHits = 0;
let origin = "";
let isFixed = false;
let hang = false;
let isApiDown = false;

beforeAll(async () => {
  other = http.createServer((_req, res) => { otherHits += 1; res.end("other"); });
  await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
  server = http.createServer((req, res) => {
    const url = req.url ?? "/";
    hits.push({ url, cookie: req.headers.cookie });
    if (hang && url === "/") return;
    const json = (body: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
    if (url === "/.well-known/cuelo-verify.txt") return void res.end(`${PROOF}\n`);
    if (url === "/leave") return void res.writeHead(302, { location: `http://127.0.0.1:${(other.address() as AddressInfo).port}/` }).end();
    if (url === "/.env" && !isFixed) return void res.end("DB_PASSWORD=do-not-store-me\n");
    if (isApiDown && url.startsWith("/api/")) return void req.socket.destroy();
    if (url === "/api/users") return json([{ email: EMAIL, phone: "010-1234-5678" }]);
    if (url === "/orders/7") {
      if (!req.headers.cookie) return void res.writeHead(401).end();
      res.setHeader("content-type", `application/json; note="${req.headers.cookie}"`);
      return void res.end('{"order":7,"owner":"B"}');
    }
    if (url === "/orders/8") return req.headers.cookie === "s=b" ? json({ order: 8, owner: "B" }) : void res.writeHead(403).end();
    if (url === "/orders/9") return req.headers.cookie === "s=b" ? json({ order: 9, owner: "B" }) : void res.writeHead(req.headers.cookie ? 503 : 401).end();
    // Every other path answers 200 with the app page, as a single-page app does.
    if (req.headers.origin) {
      res.setHeader("access-control-allow-origin", req.headers.origin);
      res.setHeader("access-control-allow-credentials", "true");
    }
    res.setHeader("content-type", "text/html");
    res.setHeader("set-cookie", "session=secret-cookie-value; Path=/");
    res.end("<!doctype html><title>shop</title>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
  other.close();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function scope(change: Partial<SecurityScope> = {}): SecurityScope {
  return {
    project: "shop", owner: "", authorization: { method: "well_known", proof: PROOF, verified_at: null }, mode: "safe",
    targets: [origin], include_subdomains: false, out_of_scope: [], allowed_checks: [], rate_limit_rps: 20, allow_private: true, pii_paths: [], ...change,
  };
}

async function project(change: Partial<SecurityScope> = {}): Promise<string> {
  const cwd = mkdtempSync(path.join(tmpdir(), "cuelo-security-"));
  temps.push(cwd);
  await saveScope(cwd, scope(change), null, true);
  return cwd;
}

async function finish(cwd: string, started: AuditRecord) {
  for (;;) {
    const result = await getAudit(cwd, started.id);
    if (!result) throw new Error("audit record disappeared");
    if (result.audit.status !== "running") return { ...result, dir: path.join(cwd, ".cuelo-security/audits", started.id) };
    await Bun.sleep(20);
  }
}

test("metadata addresses are refused in every spelling, private ones without allow_private", async () => {
  for (const target of ["http://169.254.169.254", "http://2852039166/", "http://0xa9fea9fe", "http://[::ffff:169.254.169.254]/", "metadata.google.internal"]) {
    expect(() => parseScope(scope({ targets: [target] }))).toThrow(ScopeError);
  }
  expect(classifyAddress("::ffff:10.0.0.1")).toBe("private");
  expect(classifyAddress("8.8.8.8")).toBe("public");
  const guard = new ScopeGuard(scope({ allow_private: false, targets: ["http://localhost:3000"] }));
  await expect(guard.address(guard.targets[0])).rejects.toThrow("내부망 주소");
});

test("scope covers one site and stops at excluded paths", () => {
  const guard = new ScopeGuard(scope({ targets: ["https://shop.example"], out_of_scope: ["https://shop.example/admin"] }));
  const contains = (url: string) => guard.contains(new URL(url));
  expect(contains("http://shop.example/")).toBe(true);
  expect(contains("https://shop.example/administrator")).toBe(true);
  expect(contains("https://shop.example/%61dmin/delete")).toBe(false);
  expect(contains("http://shop.example//admin/")).toBe(false);
  expect(contains("https://shop.example:8443/")).toBe(false);
  expect(contains("https://api.shop.example/")).toBe(false);
  expect(() => parseScope(scope({ targets: ["https://shop.example/admin/x"], out_of_scope: ["https://shop.example/admin"] }))).toThrow("제외 주소");
  expect(() => parseScope(scope({ rate_limit_rps: 21 }))).toThrow(ScopeError);
  expect(() => parseScope(scope({ rate_limit_rps: 0 }))).toThrow(ScopeError);
  expect(contains("https://shop.example/admin/..%2Fpublic")).toBe(false);
  expect(contains("https://shop.example/public/..%2Fadmin")).toBe(false);
  expect(() => parseScope(scope({ targets: ["https://shop.example/?token=secret"] }))).toThrow("뒤의 값");
  expect(() => parseScope(scope({ targets: ["https://shop.example/customers/010-1234-5678/"] }))).toThrow("전화번호");
  expect(() => parseScope(scope({ targets: ["https://shop.example/u/hong%40shop.example"] }))).toThrow("전화번호");
});

test("a folder with a dot in its name is audited itself, not its parent", async () => {
  expect(new ScopeGuard(scope({ targets: ["https://shop.example/v1.0"] })).contains(new URL("https://shop.example/"))).toBe(false);
  const cwd = await project({ targets: [`${origin}/v1.0/`], allowed_checks: ["exposed_files"] });
  hits.length = 0;
  await finish(cwd, await startAudit(cwd, "passive", null));
  expect(hits.map((hit) => hit.url)).toEqual(["/.well-known/cuelo-verify.txt", "/v1.0/.env", "/v1.0/.git/HEAD"]);
});

test("a target with a path covers only that folder", async () => {
  const guard = new ScopeGuard(scope({ targets: ["https://shop.example/shop/index.html"] }));
  const contains = (url: string) => guard.contains(new URL(url));
  expect(contains("https://shop.example/shop/cart")).toBe(true);
  expect(contains("https://shop.example/shopping")).toBe(false);
  expect(contains("https://shop.example/shop/%2f..%2f..%2fadmin")).toBe(false);
  const cwd = await project({ targets: [`${origin}/shop/`], allowed_checks: ["exposed_files"] });
  hits.length = 0;
  await finish(cwd, await startAudit(cwd, "passive", null));
  expect(hits.map((hit) => hit.url)).toEqual(["/.well-known/cuelo-verify.txt", "/shop/.env", "/shop/.git/HEAD"]);
});

test("a safe audit finds the planted problems, masks them and compares with the next run", async () => {
  isFixed = false;
  const cwd = await project();
  execFileSync("git", ["init", "-q"], { cwd });
  writeFileSync(path.join(cwd, "config.js"), `const key = "${"AKIA"}${"ABCDEFGHIJKLMNOP"}";\n`);
  const first = await finish(cwd, await startAudit(cwd, "safe", null));
  expect(first.audit.status).toBe("completed");
  const rules = first.audit.findings.map((finding) => finding.ruleId);
  expect(rules).toEqual(expect.arrayContaining(["exposed:/.env", "pii-unauthenticated", "cors-reflects-origin", "cookie-flags:session", "source-secret:aws_key"]));
  // The app page answered every other sensitive path with 200.
  expect(rules.filter((rule) => rule.startsWith("exposed:"))).toEqual(["exposed:/.env"]);
  expect(first.audit.checks.find((check) => check.id === "tls")?.state).toBe("skipped");
  expect(first.audit.checks.find((check) => check.id === "deps")?.state).toBe("skipped");

  expect(readdirSync(first.dir).sort()).toEqual(["audit.log", "evidence", "findings.json", "report.md", "scope.json"]);
  const written = ["audit.log", "findings.json", "report.md", "evidence/requests.jsonl"].map((file) => readFileSync(path.join(first.dir, file), "utf8")).join("\n");
  for (const secret of [EMAIL, "010-1234-5678", "do-not-store-me", "secret-cookie-value", "ABCDEFGHIJKLMNOP"]) expect(written).not.toContain(secret);
  expect(execFileSync("git", ["status", "--short", "--untracked-files=all"], { cwd, encoding: "utf8" })).not.toContain(".cuelo-security/");

  isFixed = true;
  const second = await finish(cwd, await startAudit(cwd, "safe", null));
  expect(second.audit.comparison?.previousId).toBe(first.audit.id);
  expect(second.audit.comparison?.resolved.map((finding) => finding.title)).toEqual(["환경변수 파일이 공개됨"]);
  expect(second.audit.findings.some((finding) => finding.isNew)).toBe(false);
  expect((await listAudits(cwd)).map((audit) => audit.id)).toEqual([second.audit.id, first.audit.id]);
}, 30_000);

test("no check runs until ownership is proven", async () => {
  const cwd = await project({ authorization: { method: "well_known", proof: "cuelo-verify=someone-else", verified_at: null } });
  hits.length = 0;
  const { audit } = await finish(cwd, await startAudit(cwd, "passive", null));
  expect(audit.status).toBe("failed");
  expect(audit.error).toContain("확인 값이 없습니다");
  expect(hits.map((hit) => hit.url)).toEqual(["/.well-known/cuelo-verify.txt"]);
});

test("a redirect out of scope is reported as unfinished, not followed", async () => {
  otherHits = 0;
  const cwd = await project({ targets: [`${origin}/leave`], allowed_checks: ["headers"] });
  const { audit } = await finish(cwd, await startAudit(cwd, "passive", null));
  expect(audit.checks[0].state).toBe("error");
  expect(audit.checks[0].note).toContain("범위 밖");
  expect(otherHits).toBe(0);
});

test("active flags a resource account A can read and keeps the sign-in headers off disk", async () => {
  const cwd = await project({ allowed_checks: ["access_control"] });
  const accounts = { headerA: "Cookie: s=account-a-token", headerB: "Cookie: s=b", urls: [`${origin}/orders/7`, `${origin}/orders/8`] };
  await expect(startAudit(cwd, "active", null)).rejects.toThrow("테스트 계정");
  await expect(startAudit(cwd, "active", { ...accounts, urls: ["https://elsewhere.example/1"] })).rejects.toThrow("범위 밖");
  const { audit, dir } = await finish(cwd, await startAudit(cwd, "active", accounts));
  expect(audit.findings.map((finding) => [finding.ruleId, finding.target])).toEqual([["idor", `${origin}/orders/7`]]);
  for (const file of ["scope.json", "findings.json", "audit.log", "report.md", "evidence/requests.jsonl"]) {
    expect(readFileSync(path.join(dir, file), "utf8")).not.toContain("account-a-token");
  }

  // A server error for account A says nothing about its rights.
  const unsure = await finish(cwd, await startAudit(cwd, "active", { ...accounts, urls: [`${origin}/orders/9`] }));
  expect(unsure.audit.checks[0].state).toBe("error");
  expect(unsure.audit.comparison?.resolved).toEqual([]);
});

test("endpoints that stop answering and addresses taken out of scope do not count as fixed", async () => {
  isFixed = false;
  const cwd = await project({ allowed_checks: ["pii_exposure", "exposed_files"] });
  const first = await finish(cwd, await startAudit(cwd, "safe", null));
  expect(first.audit.findings.some((finding) => finding.ruleId === "pii-unauthenticated")).toBe(true);
  isApiDown = true;
  try {
    const second = await finish(cwd, await startAudit(cwd, "safe", null));
    expect(second.audit.checks.find((check) => check.id === "pii_exposure")?.state).toBe("error");
    expect(second.audit.comparison?.resolved).toEqual([]);
  } finally {
    isApiDown = false;
  }
  const { revision } = await loadScope(cwd);
  await saveScope(cwd, scope({ allowed_checks: ["exposed_files"], out_of_scope: [`${origin}/.env`] }), revision, false);
  await expect(startAudit(cwd, "safe", null, first.audit.id)).rejects.toThrow("범위가 바뀌었습니다");
  const third = await finish(cwd, await startAudit(cwd, "safe", null));
  expect(third.audit.comparison).toBeUndefined();
}, 30_000);

test("a running audit blocks a second one and can be stopped", async () => {
  hang = true;
  try {
    const cwd = await project({ allowed_checks: ["headers"] });
    const started = await startAudit(cwd, "passive", null);
    await expect(startAudit(cwd, "passive", null)).rejects.toThrow(AuditBusyError);
    while (!hits.some((hit) => hit.url === "/")) await Bun.sleep(10);
    expect(await cancelAudit(cwd, started.id)).toBe(true);
    expect((await getAudit(cwd, started.id))?.audit.status).toBe("cancelled");
    expect(await cancelAudit(cwd, started.id)).toBe(false);
  } finally {
    hang = false;
  }
});

test("saving keeps unknown fields and refuses to overwrite someone else's change", async () => {
  const cwd = await project();
  const file = path.join(cwd, "cuelo-security.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), note: "mine" }));
  const loaded = await loadScope(cwd);
  await expect(saveScope(cwd, loaded.scope, "stale", false)).rejects.toThrow(ScopeConflictError);
  await saveScope(cwd, { ...loaded.scope, rate_limit_rps: 1 }, loaded.revision, false);
  expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ note: "mine", rate_limit_rps: 1 });
  await expect(saveScope(cwd, scope({ authorization: { method: "manual", proof: PROOF, verified_at: null } }), null, false)).rejects.toThrow("직접 확인");
});

test("results are never written through a linked folder", async () => {
  const cwd = await project();
  const outside = mkdtempSync(path.join(tmpdir(), "cuelo-security-out-"));
  temps.push(outside);
  symlinkSync(outside, path.join(cwd, ".cuelo-security"));
  await expect(startAudit(cwd, "passive", null)).rejects.toThrow("다른 위치");
  expect(readdirSync(outside)).toEqual([]);
});

test("a report that is a link is not read", async () => {
  const cwd = await project({ allowed_checks: ["headers"] });
  const { dir, audit } = await finish(cwd, await startAudit(cwd, "passive", null));
  const outside = path.join(cwd, "outside.txt");
  writeFileSync(outside, "outside-marker");
  rmSync(path.join(dir, "report.md"));
  symlinkSync(outside, path.join(dir, "report.md"));
  expect((await getAudit(cwd, audit.id))?.report).toBeNull();
});

test("the localhost method does not vouch for another machine", async () => {
  const cwd = await project({ targets: ["http://10.255.255.1"], authorization: { method: "local_workspace", proof: PROOF, verified_at: null } });
  const { audit } = await finish(cwd, await startAudit(cwd, "passive", null));
  expect(audit.status).toBe("failed");
  expect(audit.requests).toBe(0);
});

test("an audit tool that gives no report is an error, not a clean result", () => {
  expect(() => readAdvisories("npm", '{"error":{"code":"ENOTFOUND"}}')).toThrow();
  expect(() => readAdvisories("bun", "network error")).toThrow();
  expect(readAdvisories("bun", "{}").size).toBe(0);
  expect(readAdvisories("npm", '{"vulnerabilities":{"a":{"via":["b"]},"b":{"via":[{"title":"t","url":"u","severity":"high"}]}}}').get("b")?.[0].severity).toBe("high");
});
