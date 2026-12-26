import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { AuditClient } from "./http";
import { buildFixPrompt, overviewOf } from "./guide";
import { getAudit, startAudit } from "./runner";
import { ScopeGuard } from "./scope";
import { findUnlinkedTargets } from "./source-checks";
import { saveScope } from "./store";
import type { AccessControlInput, AuditMode, AuditRecord, SecurityScope } from "./types";

/** A business site: everything but the sign-in page and a few public pages needs a session. */
const COOKIE = "Cookie: session=account-a-session";
const temps: string[] = [];
const hits: Array<{ url: string; signedIn: boolean }> = [];
let server: http.Server;
let origin = "";
let manyLinks = false;
let dashboardAtRoot = false;
/** Answers of one test, before the site's own. */
let extra: Record<string, { body?: string; status?: number; type?: string; to?: string }> = {};

const words = (topic: string) => Array.from({ length: 60 }, (_, index) => `${topic}${index}`).join(" ");
const PUBLIC: Record<string, string> = {
  "/login": '<form><input type="password"></form><a href="/help">도움말</a><script src="/app.js"></script>',
  "/help": `<a href="/help/contacts?page=1">연락처</a>`,
  "/help/contacts": [1, 2, 3, 4, 5, 6].map((n) => `a${n}@${"corp.kr"}`).join(" "),
};
const PRIVATE: Record<string, string> = {
  "/": '<a href="/orders">주문</a><a href="/report">보고서</a><a href="/logout">로그아웃</a><a href="/orders/DeleteAll">비우기</a><a href="/orders?handler=Delete&amp;id=1">지우기</a><a href="/file.pdf">파일</a>',
  "/orders": `${words("order")} <script>const key = "${"AKIA"}${"QRSTUVWXYZABCDEF"}";</script>`,
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url ?? "/", "http://site");
    const signedIn = req.headers.cookie === "session=account-a-session";
    hits.push({ url: req.url ?? "/", signedIn });
    res.setHeader("content-type", "text/html");
    const send = (body: string) => void res.end(`<!doctype html>${body}`);
    const answer = extra[decodeURIComponent(pathname)];
    if (answer) return void res.writeHead(answer.to ? 302 : answer.status ?? 200, { "content-type": answer.type ?? "text/html", ...(answer.to && { location: answer.to }) }).end(answer.body ?? "");
    if (dashboardAtRoot && pathname === "/") return send(signedIn ? PRIVATE["/orders"] : '<input type="password">');
    if (pathname === "/app.js") return void res.end("1");
    // Linked only for signed-in users, yet it never checks the session.
    if (pathname === "/report") return send(`${words("sales")} <input type="hidden" value="${Math.random()}">`);
    if (manyLinks && /^\/n\d+$/.test(pathname)) return send(`<a href="/n${Number(pathname.slice(2)) + 1}">다음</a>`);
    if (manyLinks && pathname === "/") return send('<a href="/n1">다음</a>');
    if (PUBLIC[pathname]) return send(PUBLIC[pathname]);
    if (signedIn) return PRIVATE[pathname] ? send(PRIVATE[pathname]) : void res.writeHead(404).end();
    if (PRIVATE[pathname]) return void res.writeHead(302, { location: `/login?ReturnUrl=${encodeURIComponent(pathname)}` }).end();
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(() => { hits.length = 0; manyLinks = false; dashboardAtRoot = false; extra = {}; });
afterAll(() => {
  server.closeAllConnections();
  server.close();
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const scope = (change: Partial<SecurityScope> = {}): SecurityScope => ({
  project: "erp", owner: "", authorization: { method: "local_workspace", proof: "cuelo-verify=0123456789abcdef", verified_at: null }, mode: "safe", targets: [origin],
  include_subdomains: false, out_of_scope: [], allowed_checks: [], rate_limit_rps: 20, allow_private: true, pii_paths: [], ...change,
});
function folder(): string {
  const cwd = mkdtempSync(path.join(tmpdir(), "cuelo-security-walk-"));
  temps.push(cwd);
  return cwd;
}
async function audit(mode: AuditMode, checks: string[], accounts: AccessControlInput | null = null, change: Partial<SecurityScope> = {}) {
  const cwd = folder();
  await saveScope(cwd, scope({ allowed_checks: checks, ...change }), null, true);
  const { id } = await startAudit(cwd, mode, accounts);
  for (;;) {
    const result = await getAudit(cwd, id);
    if (result && result.audit.status !== "running") return { ...result.audit, dir: path.join(cwd, ".cuelo-security/audits", id) };
    await Bun.sleep(20);
  }
}

test("a standard audit follows public links, and says it stopped at the sign-in page", async () => {
  const record = await audit("safe", ["pii_exposure"]);
  expect(record.findings.map((finding) => [finding.ruleId, finding.target])).toEqual([["pii-page", `${origin}/help/contacts`]]);
  expect(record.reach).toEqual({ pages: 3, signedInPages: 0, signIn: [new URL(origin).host], isPartial: false });
  // Links lose their query, so nothing a query could trigger is opened.
  expect(hits.some((hit) => hit.url.startsWith("/help/contacts?"))).toBe(false);

  const clean = overviewOf({ ...record, findings: [] });
  expect(clean.level).toBe("unknown");
  expect(clean.headline).toContain("로그인한 뒤의 화면은 확인하지 못했습니다");
  expect(clean.notices.map((notice) => notice.id)).toEqual(["sign_in", "reach"]);
}, 20_000);

test("one approved account reads the pages behind the sign-in and never opens a link that acts", async () => {
  const record = await audit("active", ["access_control"], { headerA: COOKIE, headerB: "", urls: [], walkSignedIn: true });
  expect(record.checks[0]).toEqual({ id: "access_control", state: "done" });
  expect(record.findings.map((finding) => [finding.ruleId, finding.target]).sort()).toEqual([
    ["client-secret:aws_key", `${origin}/orders`], ["page-public", `${origin}/report`],
  ]);
  expect(record.reach?.signedInPages).toBe(3);
  expect(overviewOf(record).notices.map((notice) => notice.id)).toEqual(["reach", "source"]);
  const opened = hits.map((hit) => hit.url);
  for (const url of ["/logout", "/orders/DeleteAll", "/file.pdf"]) expect(opened).not.toContain(url);
  expect(opened.some((url) => url.includes("handler="))).toBe(false);
  for (const file of ["scope.json", "findings.json", "audit.log", "report.md", "evidence/requests.jsonl"]) {
    expect(readFileSync(path.join(record.dir, file), "utf8")).not.toContain("account-a-session");
  }
}, 20_000);

test("an expired sign-in is unfinished work, not a clean result", async () => {
  const record = await audit("active", ["access_control"], { headerA: "Cookie: session=expired", headerB: "", urls: [], walkSignedIn: true });
  expect(record.checks[0].state).toBe("error");
  expect(record.checks[0].note).toContain("로그인한 화면을 열지 못했습니다");
  expect(record.reach?.signedInPages).toBe(0);
}, 20_000);

test("signed-in pages are read only when the request asks for them, and for one site", async () => {
  const accounts = { headerA: COOKIE, headerB: "Cookie: session=b", urls: [`${origin}/orders`] };
  await audit("active", ["access_control"], accounts);
  expect(new Set(hits.map((hit) => hit.url))).toEqual(new Set(["/orders"]));
  const cwd = folder();
  await saveScope(cwd, scope({ allowed_checks: ["access_control"], targets: [origin, origin.replace("127.0.0.1", "localhost")] }), null, true);
  await expect(startAudit(cwd, "active", { ...accounts, walkSignedIn: true })).rejects.toThrow("하나만");
  await expect(startAudit(cwd, "active", { headerA: COOKIE, headerB: "", urls: [] })).rejects.toThrow("자료 주소");
}, 20_000);

test("an endless chain of links stops at the page limit and says so", async () => {
  manyLinks = true;
  const record = await audit("safe", ["owasp_baseline"]);
  expect(record.reach).toMatchObject({ pages: 20, isPartial: true });
}, 20_000);

const oneAccount: AccessControlInput = { headerA: COOKIE, headerB: "", urls: [], walkSignedIn: true };
const sameSiteTwice = () => [origin, origin.replace("127.0.0.1", "localhost")];

test("neither a redirect, a script address nor a differently spelled word leads to a page that acts", async () => {
  extra = {
    "/": { body: '<a href="/next">다음</a><a href="/주문/저장">저장</a><a href="/account/sign_out">나가기</a><script src="/orders/delete?id=7"></script><script src="/orders/delete.js?id=7"></script><script src="/save-form.js?v=3"></script><script src="/lib.js?id=7"></script>' },
    "/next": { to: "/orders/delete?id=7" },
  };
  await audit("safe", ["secrets"]);
  await audit("active", ["access_control"], oneAccount);
  const opened = hits.map((hit) => decodeURIComponent(hit.url));
  expect(opened).toContain("/next");
  // The version is part of the file's address; any other query is not sent.
  expect(opened).toContain("/save-form.js?v=3");
  expect(opened).toContain("/lib.js");
  expect(opened.filter((url) => /delete|저장|sign_out/.test(url))).toEqual([]);
}, 20_000);

test("a linked page that is down leaves the check unfinished, whatever type its answer has", async () => {
  extra = { "/": { body: '<a href="/down">상태</a>' }, "/down": { status: 503, type: "text/plain", body: "busy" } };
  const record = await audit("safe", ["owasp_baseline"]);
  expect(record.checks[0].state).toBe("error");
  expect(overviewOf({ ...record, findings: [] }).level).toBe("unknown");
}, 20_000);

test("a sign-in page without a password box still counts as one", async () => {
  extra = { "/login": { body: '<form><input type="email"><button>코드 받기</button></form>' } };
  const record = await audit("safe", ["owasp_baseline"]);
  expect(record.reach?.signIn).toHaveLength(1);
  expect(overviewOf(record).level).toBe("unknown");
}, 20_000);

test("an expired account on a site with a public home page is not credited with signed-in pages", async () => {
  extra = { "/": { body: '<a href="/portal">내 업무</a>' }, "/portal": { to: "/login" } };
  const record = await audit("active", ["access_control"], { ...oneAccount, headerA: "Cookie: session=expired" });
  expect(record.checks[0].state).toBe("error");
  expect(record.reach?.signedInPages).toBe(0);
}, 20_000);

test("several targets share the page limit, and each still has its scripts read", async () => {
  manyLinks = true;
  expect((await audit("safe", ["owasp_baseline"], null, { targets: sameSiteTwice() })).reach?.pages).toBe(20);
  manyLinks = false;
  extra = { "/": { body: Array.from({ length: 30 }, (_, index) => `<script src="/s${index}.js"></script>`).join("") } };
  hits.length = 0;
  await audit("safe", ["secrets"], null, { targets: sameSiteTwice() });
  expect(hits.filter((hit) => hit.url === "/s0.js")).toHaveLength(2);
}, 30_000);

test("a later sign-in step with many links is still a sign-in wall, and an area named auth is not one", async () => {
  const links = Array.from({ length: 6 }, (_, index) => `<a href="/p${index}">${index}</a>`).join("");
  extra = { "/": { to: "/login/step2" }, "/login/step2": { body: `<input type="password">${links}` } };
  const wall = await audit("safe", ["owasp_baseline"]);
  expect(wall.reach?.signIn).toHaveLength(1);
  expect(overviewOf(wall).level).toBe("unknown");

  extra = { "/": { to: "/auth/dashboard" }, "/auth/dashboard": { body: `${words("dash")}<a href="/orders">주문</a>` }, "/login": { body: '<input type="password">' } };
  const inside = await audit("active", ["access_control"], oneAccount);
  expect(inside.checks[0].state).toBe("done");
  expect(inside.findings.map((finding) => finding.ruleId)).toContain("client-secret:aws_key");
}, 20_000);

test("a dashboard at the address that shows visitors a sign-in form counts as signed in", async () => {
  dashboardAtRoot = true;
  const record = await audit("active", ["access_control"], oneAccount);
  expect(record.checks[0].state).toBe("done");
  expect(record.reach?.signedInPages).toBe(1);
  expect(record.findings.map((finding) => [finding.ruleId, finding.target])).toEqual([["client-secret:aws_key", `${origin}/`]]);
}, 20_000);

test("a target with many scripts uses the share the others leave", async () => {
  extra = { "/many": { body: Array.from({ length: 14 }, (_, index) => `<script src="/many/s${index}.js"></script>`).join("") }, "/a": { body: "a" }, "/b": { body: "b" } };
  await audit("safe", ["secrets"], null, { targets: ["/many", "/a", "/b"].map((path) => `${origin}${path}`) });
  expect(hits.some((hit) => hit.url === "/many/s13.js")).toBe(true);
}, 20_000);

test("two targets keep up to forty scripts between them", async () => {
  const scripts = (folder: string) => ({ body: Array.from({ length: 11 }, (_, index) => `<script src="/${folder}/s${index}.js"></script>`).join("") });
  extra = { "/a": scripts("a"), "/b": scripts("b") };
  await audit("safe", ["secrets"], null, { targets: [`${origin}/a`, `${origin}/b`] });
  expect(hits.filter((hit) => hit.url.endsWith(".js"))).toHaveLength(22);
}, 20_000);

test("a public page whose text changes is no proof of signing in, and a one-time code page is a sign-in wall", async () => {
  let visits = 0;
  extra = { get "/"() { visits += 1; return { body: `Welcome ${visits}` }; } };
  const expired = await audit("active", ["access_control"], { ...oneAccount, headerA: "Cookie: session=expired" });
  expect(visits).toBeGreaterThan(1);
  expect(expired.checks[0].state).toBe("error");
  expect(expired.reach?.signedInPages).toBe(0);

  extra = { "/": { to: "/auth/otp" }, "/auth/otp": { body: '<form><input inputmode="numeric"></form>' } };
  expect(overviewOf(await audit("safe", ["owasp_baseline"])).level).toBe("unknown");
}, 20_000);

test("a folder that never names the public site is flagged, and the fix draft carries the doubt", async () => {
  const cwd = folder();
  writeFileSync(path.join(cwd, "cuelo-security.json"), '{"targets":["https://1.1.1.1"]}');
  // A longer address that contains the site's is another site.
  writeFileSync(path.join(cwd, "readme.md"), "desktop app, https://11.1.1.1/ and https://1.1.1.10/");
  const guard = new ScopeGuard(scope({ targets: ["https://1.1.1.1"] }));
  const client = new AuditClient(guard, new AbortController().signal, async () => {});
  expect(await findUnlinkedTargets(cwd, client)).toEqual(["https://1.1.1.1"]);
  const record: AuditRecord = {
    version: 1, id: "20261226-120000-abcd", project: "ERP", folder: "desktop", mode: "safe", status: "completed", startedAt: "", finishedAt: "", targets: ["https://1.1.1.1"],
    coverage: { scope: "s", access: null }, requests: 1, checks: [], unlinkedTargets: ["https://1.1.1.1"],
    findings: [{ id: "d", check: "deps", ruleId: "dependency:tar", severity: "high", title: "t", target: "bun.lock · tar", evidence: "e", remediation: "r" }],
  };
  expect(overviewOf(record).notices[0].id).toBe("unlinked");
  const prompt = buildFixPrompt(record, record.findings);
  expect(prompt).toContain("프로젝트 폴더: desktop");
  expect(prompt).toContain("찾은 곳: 프로젝트 폴더의 파일");
  expect(prompt).toContain("서로 다른 서비스일 수 있습니다");

  writeFileSync(path.join(cwd, ".env"), "SITE_URL=https://1.1.1.1/\n");
  expect(await findUnlinkedTargets(cwd, client)).toEqual([]);
});
