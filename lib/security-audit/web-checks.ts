import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import tls from "node:tls";
import { loggableUrl, type AuditClient, type AuditResponse } from "./http";
import { findPii, findSecrets } from "./patterns";
import { baseOf, hostOf } from "./scope";
import { MAX_PAGES, isHtml, isSignInPage, pageOptions, safeScript, showsSame, walkSite, type SiteWalk } from "./site-walk";
import type { AccessControlInput, AuditMode, Finding } from "./types";

export type NewFinding = Omit<Finding, "id" | "check" | "isNew">;

export interface CheckContext {
  client: AuditClient;
  cwd: string;
  mode: AuditMode;
  report: (finding: NewFinding) => void;
  /** Something the check could not judge, shown next to its result. */
  note: (text: string) => void;
  accessControl: AccessControlInput | null;
  /** Shared by the checks of one audit, so the site is walked once. */
  site: SiteVisits;
}

export interface SiteVisits {
  /** By target. */
  walks: Map<string, Promise<SiteWalk>>;
  /** The pages read without signing in, by address, and the addresses only test account A could read. */
  pages: Map<string, AuditResponse>;
  signedIn: Set<string>;
  /** Hosts with a page that asks to sign in. */
  signIn: Set<string>;
}

export const newSiteVisits = (): SiteVisits => ({ walks: new Map(), pages: new Map(), signedIn: new Set(), signIn: new Set() });

/** Thrown when a check has nothing to look at in this project. */
export class SkipCheck extends Error {}

const text = (response: AuditResponse) => response.body.toString("utf8");
const isSuccess = (response: AuditResponse) => response.status >= 200 && response.status < 300;
const header = (response: AuditResponse, name: string) => {
  const value = response.headers[name];
  return (Array.isArray(value) ? value.join(", ") : value ?? "").trim();
};

/** The server did not say what is there, so the answer is neither a pass nor a finding. */
const isInconclusive = (response: AuditResponse) => response.status === 429 || response.status >= 500;

type Visit = (page: AuditResponse, target: URL) => Promise<void> | void;

/**
 * The first page of every target after in-scope redirects, then the pages it links to when `visitLinked` is given.
 * A page that cannot be read makes the check fail.
 */
async function eachPage(context: CheckContext, visit: Visit, visitLinked?: Visit) {
  const { client, site } = context;
  const failures: string[] = [];
  for (const target of client.guard.targets) {
    try {
      const { response, leftScope } = await client.follow(target);
      if (leftScope) failures.push(`${target.host}: 범위 밖 ${leftScope}(으)로 이동해 멈췄습니다`);
      else if (isInconclusive(response)) failures.push(`${target.host}: HTTP ${response.status}로 답해 판정하지 못했습니다`);
      else {
        site.pages.set(loggableUrl(response.url), response);
        if (isSignInPage(client, response)) site.signIn.add(target.host);
        await visit(response, target);
        if (!visitLinked) continue;
        let walking = site.walks.get(target.href);
        if (!walking) {
          const limit = Math.max(1, Math.floor(MAX_PAGES / client.guard.targets.length));
          walking = walkSite(client, response, limit);
          site.walks.set(target.href, walking);
        }
        const walk = await walking;
        failures.push(...walk.failures.map((failure) => `${target.host}${failure}`));
        for (const page of walk.pages) {
          site.pages.set(loggableUrl(page.url), page);
          if (isSignInPage(client, page)) site.signIn.add(target.host);
          await visitLinked(page, target);
          if (isInconclusive(page)) failures.push(`${loggableUrl(page.url)}: HTTP ${page.status}로 답해 판정하지 못했습니다`);
        }
      }
    } catch (error) {
      client.signal.throwIfAborted();
      failures.push(`${target.host}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length) throw new Error(failures.join(" / "));
}

export async function checkHeaders(context: CheckContext) {
  await eachPage(context, async (page, target) => {
    const where = loggableUrl(page.url);
    const isPrivate = await context.client.guard.isPrivate(target);
    const add = (finding: Omit<NewFinding, "target">) => context.report({ ...finding, target: where });
    if (page.status >= 400) context.note(`${target.host}이(가) HTTP ${page.status}로 답해 그 응답의 헤더로 판정했습니다.`);

    if (page.url.protocol === "https:") {
      const maxAge = Number(/max-age\s*=\s*"?(\d+)/i.exec(header(page, "strict-transport-security"))?.[1] ?? 0);
      if (maxAge < 15_552_000 && !isPrivate) add({
        ruleId: "hsts-missing", severity: "medium", cwe: "CWE-319",
        title: maxAge ? "HSTS 유지 기간이 짧음" : "HTTPS 고정(HSTS) 헤더가 없음",
        evidence: `Strict-Transport-Security: ${header(page, "strict-transport-security") || "없음"}`,
        remediation: "모든 HTTPS 응답에 `Strict-Transport-Security: max-age=31536000`을 추가하세요.",
      });
      if (!target.port && !isPrivate) {
        const plain = new URL(target.href.replace(/^https:/, "http:"));
        const answer = await context.client.get(plain, { maxBytes: 1024 }).catch(() => {
          context.client.signal.throwIfAborted();
          return null; // Port 80 closed: nothing is served in the clear.
        });
        const location = answer?.headers.location;
        if (answer && !(location && URL.canParse(location, plain) && new URL(location, plain).protocol === "https:")) add({
          ruleId: "http-not-redirected", severity: "medium", cwe: "CWE-319", title: "HTTP 접속을 HTTPS로 넘기지 않음",
          evidence: `GET ${loggableUrl(plain)} → HTTP ${answer.status}`,
          remediation: "80번 포트의 모든 요청을 같은 주소의 HTTPS로 301 이동시키세요.",
        });
      }
    } else if (!isPrivate) add({
      ruleId: "https-missing", severity: "high", cwe: "CWE-319", title: "암호화되지 않은 HTTP로 서비스 중",
      evidence: `최종 주소가 ${page.url.origin} 입니다.`,
      remediation: "TLS 인증서를 설치하고 HTTP 요청을 HTTPS로 이동시키세요.",
    });

    if (isHtml(page)) {
      const csp = header(page, "content-security-policy");
      if (!csp) add({
        ruleId: "csp-missing", severity: "medium", cwe: "CWE-693", title: "콘텐츠 보안 정책(CSP)이 없음",
        evidence: "Content-Security-Policy: 없음",
        remediation: "허용할 스크립트 출처를 정한 CSP를 추가하세요. Report-Only로 먼저 확인하면 화면이 깨지는 일을 줄일 수 있습니다.",
      });
      if (!header(page, "x-frame-options") && !/frame-ancestors/i.test(csp)) add({
        ruleId: "frame-protection-missing", severity: "medium", cwe: "CWE-1021", title: "다른 사이트가 화면을 끼워 넣을 수 있음",
        evidence: "X-Frame-Options와 CSP frame-ancestors가 모두 없습니다.",
        remediation: "CSP에 `frame-ancestors 'self'`를 넣거나 `X-Frame-Options: SAMEORIGIN`을 추가하세요.",
      });
      if (!header(page, "referrer-policy")) add({
        ruleId: "referrer-policy-missing", severity: "info", cwe: "CWE-200", title: "Referrer-Policy가 없음",
        evidence: "Referrer-Policy: 없음",
        remediation: "`Referrer-Policy: strict-origin-when-cross-origin`을 추가하세요.",
      });
    }
    if (header(page, "x-content-type-options").toLowerCase() !== "nosniff") add({
      ruleId: "nosniff-missing", severity: "low", cwe: "CWE-693", title: "파일 형식 추측 방지 헤더가 없음",
      evidence: `X-Content-Type-Options: ${header(page, "x-content-type-options") || "없음"}`,
      remediation: "`X-Content-Type-Options: nosniff`를 추가하세요.",
    });
    const versions = ["server", "x-powered-by", "x-aspnet-version"].filter((name) => /\d+\.\d+/.test(header(page, name)));
    if (versions.length) add({
      ruleId: "version-disclosure", severity: "low", cwe: "CWE-200", title: "서버 버전이 드러남",
      evidence: versions.map((name) => `${name}: ${header(page, name).slice(0, 80)}`).join("\n"),
      remediation: "서버 설정에서 버전 표시를 끄세요.",
    });

    for (const cookie of page.headers["set-cookie"] ?? []) {
      const name = cookie.split("=", 1)[0].trim();
      const attributes = cookie.split(";").slice(1).map((part) => part.trim().toLowerCase());
      const missing = [
        page.url.protocol === "https:" && !attributes.includes("secure") ? "Secure" : null,
        // A CSRF token cookie is read by the page's own script by design.
        !attributes.includes("httponly") && !/csrf|xsrf/i.test(name) ? "HttpOnly" : null,
        !attributes.some((part) => part.startsWith("samesite=")) ? "SameSite" : null,
      ].filter((part) => part !== null);
      if (!missing.length) continue;
      const isSession = /sess|sid|auth|token|jwt|login|connect\.sid/i.test(name);
      add({
        ruleId: `cookie-flags:${name}`, severity: isSession && missing.some((part) => part !== "SameSite") ? "high" : "low", cwe: "CWE-614",
        title: `쿠키 보호 속성이 빠짐: ${name}`,
        evidence: `${name}=(값 숨김) · 빠진 속성: ${missing.join(", ")}`,
        remediation: `쿠키를 만들 때 ${missing.join(", ")} 속성을 지정하세요.`,
      });
    }
  });
}

/** Whether the server still completes a handshake at an old protocol; null when this PC cannot tell. */
function acceptsLegacyTls(address: string, port: string, host: string, flag: string, signal: AbortSignal): Promise<boolean | null> {
  return new Promise((resolve) => {
    const child = execFile("openssl", [
      "s_client", "-connect", `${isIP(address) === 6 ? `[${address}]` : address}:${port}`,
      ...(isIP(host) ? [] : ["-servername", host]), flag, "-cipher", "DEFAULT@SECLEVEL=0",
    ], { timeout: 10_000, signal }, (error, stdout, stderr) => {
      if (/Cipher is (?!\(NONE\))\S/.test(stdout)) resolve(true);
      else if (/alert|wrong version|unsupported protocol|unexpected eof/i.test(stderr) && !/no protocols available|unknown option/i.test(stderr)) resolve(false);
      else resolve(null);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  });
}

export async function checkTls(context: CheckContext) {
  const { client, report, note } = context;
  const targets = [...new Map(client.guard.targets.filter((url) => url.protocol === "https:").map((url) => [url.host, url])).values()];
  if (!targets.length) throw new SkipCheck("HTTPS 주소가 없습니다.");
  for (const target of targets) {
    const address = await client.guard.address(target);
    const host = hostOf(target);
    const port = target.port || "443";
    await client.slot();
    const { certificate, trusted, reason, identityError } = await new Promise<{
      certificate: tls.PeerCertificate; trusted: boolean; reason: string; identityError: boolean;
    }>((resolve, reject) => {
      const socket = tls.connect({
        host: address, port: Number(port), rejectUnauthorized: false, ...(isIP(host) ? {} : { servername: host }),
      }, () => {
        const peer = socket.getPeerCertificate();
        resolve({
          certificate: peer, trusted: socket.authorized, reason: String(socket.authorizationError ?? ""),
          identityError: tls.checkServerIdentity(host, peer) !== undefined,
        });
        socket.destroy();
      });
      socket.setTimeout(10_000, () => socket.destroy(new Error(`${host}: TLS 연결 시간이 10초를 넘었습니다.`)));
      socket.on("error", reject);
    });
    const daysLeft = Math.floor((Date.parse(certificate.valid_to) - Date.now()) / 86_400_000);
    if (daysLeft < 21) report({
      ruleId: "certificate-expiry", severity: daysLeft < 0 ? "critical" : "medium", cwe: "CWE-298", target: target.origin,
      title: daysLeft < 0 ? "인증서가 만료됨" : `인증서가 ${daysLeft}일 뒤 만료됨`,
      evidence: `만료 시각: ${certificate.valid_to}`, remediation: "인증서를 갱신하고 자동 갱신이 도는지 확인하세요.",
    });
    if (identityError) report({
      ruleId: "certificate-host", severity: "high", cwe: "CWE-297", target: target.origin, title: "인증서의 도메인이 다름",
      evidence: `인증서 대상: ${String(certificate.subjectaltname ?? certificate.subject?.CN ?? "없음").slice(0, 200)}`,
      remediation: `${host}이(가) 들어 있는 인증서로 바꾸세요.`,
    });
    else if (!trusted && daysLeft >= 0) report({
      ruleId: "certificate-untrusted", severity: "high", cwe: "CWE-295", target: target.origin, title: "신뢰할 수 없는 인증서",
      evidence: `검증 결과: ${reason}`, remediation: "공인 인증서를 쓰고 중간 인증서까지 함께 설치하세요.",
    });
    let unknown = false;
    for (const [flag, label] of [["-tls1", "TLS 1.0"], ["-tls1_1", "TLS 1.1"]]) {
      await client.slot();
      const accepted = await acceptsLegacyTls(address, port, host, flag, client.signal);
      client.signal.throwIfAborted();
      if (accepted === null) unknown = true;
      if (accepted) report({
        ruleId: `legacy-tls:${label}`, severity: "medium", cwe: "CWE-326", target: target.origin, title: `오래된 ${label} 접속을 허용함`,
        evidence: `${label} 핸드셰이크 성공`, remediation: "서버에서 TLS 1.2와 1.3만 켜세요.",
      });
    }
    if (unknown) note(`${host}: 이 PC의 openssl로는 TLS 1.0·1.1 허용 여부를 확인하지 못했습니다.`);
  }
}

interface ExposedFile {
  path: string;
  severity: Finding["severity"];
  title: string;
  matches: (body: string, response: AuditResponse) => boolean;
}
const ENV_LINE = /^\s*(?:export\s+)?[A-Z][A-Z0-9_]{1,60}\s*=/m;
const SQL = /CREATE TABLE|INSERT INTO|MySQL dump|PostgreSQL database dump/i;
const magic = (hex: string) => (_body: string, response: AuditResponse) => response.body.subarray(0, hex.length / 2).toString("hex") === hex;
/** Each entry is confirmed by content, so a site that answers every path with its own page raises nothing. */
const PASSIVE_FILES: ExposedFile[] = [
  { path: "/.env", severity: "critical", title: "환경변수 파일이 공개됨", matches: (body, response) => !isHtml(response) && ENV_LINE.test(body) },
  { path: "/.git/HEAD", severity: "high", title: "Git 저장소가 공개됨", matches: (body) => /^(?:ref: refs\/|[0-9a-f]{40}\s*$)/.test(body) },
];
const SAFE_FILES: ExposedFile[] = [
  ...["/.env.local", "/.env.production", "/.env.backup"].map((path): ExposedFile => ({ ...PASSIVE_FILES[0], path })),
  ...["/backup.sql", "/dump.sql", "/db.sql", "/database.sql"].map((path): ExposedFile => ({ path, severity: "critical", title: "데이터베이스 백업이 공개됨", matches: (body) => SQL.test(body) })),
  ...["/backup.zip", "/www.zip", "/site.zip"].map((path): ExposedFile => ({ path, severity: "high", title: "백업 압축 파일이 공개됨", matches: magic("504b0304") })),
  { path: "/backup.tar.gz", severity: "high", title: "백업 압축 파일이 공개됨", matches: magic("1f8b") },
  ...["/wp-config.php.bak", "/config.php.bak"].map((path): ExposedFile => ({ path, severity: "critical", title: "설정 파일 백업이 공개됨", matches: (body) => /<\?php/.test(body) })),
  { path: "/.npmrc", severity: "critical", title: "npm 인증 파일이 공개됨", matches: (body) => /_authToken\s*=/.test(body) },
  { path: "/phpinfo.php", severity: "medium", title: "PHP 설정 화면이 공개됨", matches: (body) => /phpinfo\(\)|PHP Version/.test(body) },
  { path: "/server-status", severity: "medium", title: "서버 상태 화면이 공개됨", matches: (body) => /Apache Server Status/.test(body) },
  { path: "/actuator/env", severity: "high", title: "Spring 환경 정보가 공개됨", matches: (body) => /"propertySources"\s*:/.test(body) },
  ...["/uploads/", "/backup/"].map((path): ExposedFile => ({ path, severity: "medium", title: "폴더 목록이 공개됨", matches: (body) => /<title>Index of \//i.test(body) })),
  ...["/openapi.json", "/swagger.json"].map((path): ExposedFile => ({ path, severity: "info", title: "API 명세가 공개됨", matches: (body) => /"(?:openapi|swagger)"\s*:\s*"/.test(body) })),
];

export async function checkExposedFiles({ client, mode, report }: CheckContext) {
  const files = mode === "passive" ? PASSIVE_FILES : [...PASSIVE_FILES, ...SAFE_FILES];
  let failed = 0;
  let sent = 0;
  for (const base of client.guard.bases) for (const file of files) {
    const url = new URL(file.path.slice(1), base);
    if (!client.guard.contains(url)) continue;
    sent += 1;
    const response = await tryGet(client, url, 16 * 1024);
    if (!response) {
      failed += 1;
      if (failed === 3 && sent === 3) break;
      continue;
    }
    if (isSuccess(response) && file.matches(text(response), response)) report({
      ruleId: `exposed:${file.path}`, severity: file.severity, title: file.title, target: loggableUrl(url), cwe: "CWE-538",
      evidence: `HTTP ${response.status} · 파일 내용 형식이 일치함(내용은 저장하지 않음)`,
      remediation: "웹 공개 폴더에서 파일을 빼고 서버에서 이 경로를 막으세요. 비밀번호나 키가 들어 있었다면 새로 발급하세요.",
    });
  }
  if (failed) throw new Error(`${sent}개 중 ${failed}개 경로에서 판정할 수 있는 응답을 받지 못했습니다.`);
}

/** null when the server gave no usable answer; callers must then not call the check finished. */
async function tryGet(client: AuditClient, url: URL, maxBytes?: number): Promise<AuditResponse | null> {
  try {
    const response = await client.get(url, { maxBytes });
    return isInconclusive(response) ? null : response;
  } catch {
    client.signal.throwIfAborted();
    return null;
  }
}

const STACK_TRACE = /Traceback \(most recent call last\)|\n?\s+at [\w$.<>\[\] ]+ \(?[^\n()]+:\d+:\d+\)?|SQLSTATE\[|Fatal error:.{0,200} on line|Whitelabel Error Page|Werkzeug Debugger|\bat [\w.$]+\([\w]+\.java:\d+\)/;

/** Problems the page itself shows, whoever reads it. */
function inspectPage({ report }: CheckContext, page: AuditResponse) {
  if (STACK_TRACE.test(text(page)) && page.status >= 400) report({
    ruleId: "stack-trace", severity: "medium", cwe: "CWE-209", target: loggableUrl(page.url), title: "오류 화면에 내부 정보가 나옴",
    evidence: `HTTP ${page.status} 응답에 스택 추적이나 프레임워크 오류가 있습니다.`,
    remediation: "운영 환경에서 디버그 모드를 끄고 일반 오류 화면을 보여 주세요.",
  });
  if (isHtml(page) && page.url.protocol === "https:" && /<(?:script|iframe)\b[^>]*\bsrc\s*=\s*["']http:\/\//i.test(text(page))) report({
    ruleId: "mixed-content", severity: "medium", cwe: "CWE-319", target: loggableUrl(page.url), title: "HTTPS 화면이 HTTP 스크립트를 불러옴",
    evidence: "http://로 시작하는 script 또는 iframe 주소가 있습니다.", remediation: "모든 외부 자원을 HTTPS 주소로 바꾸세요.",
  });
}

export async function checkBaseline(context: CheckContext) {
  await eachPage(context, async (page, target) => {
    const where = loggableUrl(page.url);
    for (const origin of ["https://cuelo-audit.invalid", "null"]) {
      const response = await context.client.get(page.url, { headers: { Origin: origin }, maxBytes: 1024 });
      if (header(response, "access-control-allow-origin") !== origin) continue;
      const withCredentials = header(response, "access-control-allow-credentials").toLowerCase() === "true";
      context.report({
        ruleId: "cors-reflects-origin", severity: withCredentials ? "high" : "low", cwe: "CWE-942", target: where,
        title: withCredentials ? "아무 사이트나 로그인 상태로 응답을 읽을 수 있음" : "모든 출처의 요청을 허용함",
        evidence: `요청 Origin: ${origin}\nAccess-Control-Allow-Origin: ${origin}\nAccess-Control-Allow-Credentials: ${withCredentials}`,
        remediation: "요청의 Origin을 그대로 돌려주지 말고 허용할 도메인 목록과 비교하세요.",
      });
      break;
    }
    const missing = new URL(`cuelo-audit-${randomBytes(6).toString("hex")}`, baseOf(target));
    if (context.client.guard.contains(missing)) {
      const response = await context.client.get(missing);
      if (STACK_TRACE.test(text(response))) context.report({
        ruleId: "stack-trace", severity: "medium", cwe: "CWE-209", target: page.url.origin, title: "오류 화면에 내부 정보가 나옴",
        evidence: `없는 주소의 HTTP ${response.status} 응답에 스택 추적이나 프레임워크 오류가 있습니다.`,
        remediation: "운영 환경에서 디버그 모드를 끄고 일반 오류 화면을 보여 주세요.",
      });
    }
    inspectPage(context, page);
  }, (page) => inspectPage(context, page));
}

const PII_PATHS = [
  "/api/users", "/api/users/1", "/api/members", "/api/customers", "/api/orders", "/api/orders/1",
  "/api/admin/users", "/api/v1/users", "/users.json", "/api/export",
];

export async function checkPii(context: CheckContext) {
  const { client, report, note } = context;
  const readPage = (page: AuditResponse) => {
    const found = findPii(text(page)).filter((match) => match.grave || match.count >= 5);
    if (found.length) report({
      ruleId: "pii-page", severity: found.some((match) => match.grave) ? "critical" : "medium", cwe: "CWE-359", target: loggableUrl(page.url),
      title: "공개 화면에 개인정보가 있음", evidence: describe(found),
      remediation: "화면과 HTML 원본에서 개인정보를 빼고, 필요한 값은 로그인한 본인에게만 보내세요.",
    });
  };
  // What the pages could not tell must not keep the known paths from being read.
  const pagesFailed = await eachPage(context, readPage, readPage).then(() => null, (error: Error) => error);
  client.signal.throwIfAborted();
  const paths = new Set([...client.guard.scope.pii_paths, ...PII_PATHS]);
  const urls = [...new Set(client.guard.targets.map((target) => target.origin))].flatMap((origin) => [...paths].map((path) => new URL(path, origin)));
  const inScope = urls.filter((url) => client.guard.contains(url));
  if (inScope.length < urls.length) note(`점검 범위 밖인 경로 ${urls.length - inScope.length}개는 확인하지 않았습니다.`);
  let failed = 0;
  for (const url of inScope) {
    const response = await tryGet(client, url);
    if (!response) {
      failed += 1;
      continue;
    }
    if (!isSuccess(response) || isHtml(response)) continue;
    const found = findPii(text(response));
    if (found.length) report({
      ruleId: "pii-unauthenticated", severity: found.some((match) => match.grave) ? "critical" : "high", cwe: "CWE-306", target: loggableUrl(url),
      title: "로그인 없이 개인정보를 돌려줌", evidence: `HTTP ${response.status}\n${describe(found)}`,
      remediation: "이 주소에 로그인과 권한 확인을 넣고, 응답에는 필요한 항목만 담으세요. 이미 공개됐다면 접근 기록도 확인하세요.",
    });
    else if (response.truncated) note(`${loggableUrl(url)}: 응답이 커서 앞부분만 확인했습니다.`);
  }
  const failures = [pagesFailed?.message, failed ? `${inScope.length}개 중 ${failed}개 경로에서 판정할 수 있는 응답을 받지 못했습니다.` : null].filter(Boolean);
  if (failures.length) throw new Error(failures.join(" / "));
}

const describe = (matches: ReturnType<typeof findPii>) => matches.map((match) => `${match.label} ${match.count}건 (예: ${match.sample})`).join("\n");

/** Scripts read for one target. Every target gets its share first; what others leave unused goes to those with more. */
const MAX_SCRIPTS = 20;
const SCRIPTS_PER_TARGET = 8;

function reportSecrets({ report }: CheckContext, body: string, url: URL) {
  for (const match of findSecrets(body)) report({
    ruleId: `client-secret:${match.kind}`, severity: "critical", cwe: "CWE-798", target: loggableUrl(url),
    title: `브라우저로 보내는 코드에 ${match.label}가 있음`, evidence: `${match.count}건 (예: ${match.sample})`,
    remediation: "키를 폐기하고 새로 발급하세요. 새 키는 서버에서만 쓰고 브라우저 코드에는 넣지 마세요.",
  });
}

/** Secrets shipped to the browser: the pages and the site's own scripts they load. */
export async function checkClientSecrets(context: CheckContext) {
  const { client } = context;
  const { targets } = client.guard;
  const byTarget = new Map(targets.map((target) => [target.href, new Map<string, URL>()]));
  let skipped = 0;
  const readPage = (page: AuditResponse, target: URL) => {
    const html = text(page);
    reportSecrets(context, html, page.url);
    for (const [, src] of html.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) {
      const named = URL.canParse(src, page.url) ? new URL(src, page.url) : null;
      if (!named || !client.guard.contains(named)) continue;
      const url = safeScript(client, named);
      if (url) byTarget.get(target.href)?.set(url.href, url);
      else skipped += 1;
    }
  };
  const failures: string[] = [];
  await eachPage(context, readPage, readPage).catch((error: Error) => {
    client.signal.throwIfAborted();
    failures.push(error.message);
  });
  if (skipped) context.note(`주소에 무언가를 바꾸는 말이 있는 스크립트 ${skipped}개는 열지 않았습니다.`);
  const chosen = new Map<string, URL>();
  for (const scripts of byTarget.values()) for (const [href, url] of [...scripts].slice(0, SCRIPTS_PER_TARGET)) chosen.set(href, url);
  const all = new Map([...byTarget.values()].flatMap((scripts) => [...scripts]));
  const budget = targets.length === 1 ? MAX_SCRIPTS : Math.max(2 * MAX_SCRIPTS, SCRIPTS_PER_TARGET * targets.length);
  for (const [href, url] of all) if (chosen.size < budget) chosen.set(href, url);
  if (all.size > chosen.size) context.note(`스크립트 ${all.size}개 중 ${chosen.size}개만 읽었습니다.`);
  for (const url of chosen.values()) {
    try {
      const response = await client.get(url, { maxBytes: 2 * 1024 * 1024 });
      if (isInconclusive(response)) failures.push(`${loggableUrl(url)}: HTTP ${response.status}로 답해 읽지 못했습니다`);
      else if (isSuccess(response)) reportSecrets(context, text(response), url);
    } catch (error) {
      client.signal.throwIfAborted();
      failures.push(`${loggableUrl(url)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length) throw new Error(failures.join(" / "));
}

export function parseSignInHeader(value: string): Record<string, string> {
  const match = /^(Authorization|Cookie|X-[A-Za-z0-9-]+)\s*:\s*([\x20-\x7e]+)$/i.exec(value.trim());
  if (!match) throw new Error("로그인 헤더는 `Authorization: …`, `Cookie: …`, `X-…: …` 형식의 한 줄이어야 합니다.");
  return { [match[1]]: match[2].trim() };
}

/** The secret parts of a sign-in header, to keep out of everything written. */
export function signInSecrets(line: string): string[] {
  const [[name, value]] = Object.entries(parseSignInHeader(line));
  const parts = /^cookie$/i.test(name)
    ? value.split(";").map((pair) => pair.slice(pair.indexOf("=") + 1).trim())
    : [value, ...value.split(/\s+/).slice(1)];
  return parts.filter((part) => part.length >= 4);
}

/** Read the pages account A sees after signing in, and look for ones that need no sign-in at all. GET only. */
async function checkSignedInPages(context: CheckContext, account: Record<string, string>) {
  const { client, site, report, note } = context;
  const [target] = client.guard.targets;
  // The public walk tells which pages are meant for everyone.
  await eachPage(context, () => {}, () => {});
  const { response: first, leftScope } = await client.follow(target, pageOptions(client, target.origin, account));
  if (leftScope) throw new Error(`${target.host}: 로그인 정보를 보낸 뒤 열 수 없는 주소(${leftScope})로 이동해 멈췄습니다`);
  const signInFailed = "A 계정으로 로그인한 화면을 열지 못했습니다. 로그인 정보가 맞는지, 만료되지 않았는지 확인해 주세요.";
  if (!isSuccess(first) || isSignInPage(client, first)) throw new Error(signInFailed);
  const walk = await walkSite(client, first, MAX_PAGES, account);
  if (walk.isPartial) note(`로그인한 화면이 더 있지만 ${MAX_PAGES}개까지만 읽었습니다.`);
  const failures = walk.failures.map((failure) => `${target.host}${failure}`);
  for (const page of [first, ...walk.pages]) {
    const where = loggableUrl(page.url);
    inspectPage(context, page);
    if (isInconclusive(page)) failures.push(`${where}: HTTP ${page.status}로 답해 판정하지 못했습니다`);
    if (!isSuccess(page) || isSignInPage(client, page)) continue;
    reportSecrets(context, text(page), page.url);
    const known = site.pages.get(where);
    // A public page proves nothing about the account, even when its text changes; the same address asking visitors to sign in does.
    if (known && !isSignInPage(client, known)) continue;
    site.signedIn.add(where);
    if (known) continue;
    const signedOut = await tryGet(client, page.url);
    if (!signedOut) failures.push(`${where}: 로그인 없이 열리는지 확인하지 못했습니다`);
    else if (isSuccess(signedOut) && !isSignInPage(client, signedOut) && showsSame(page, signedOut)) report({
      ruleId: "page-public", severity: "medium", cwe: "CWE-306", target: where, title: "로그인해야 보이는 링크의 화면이 로그인 없이 열림",
      evidence: `A 계정 → HTTP ${page.status}\n로그인 없음 → HTTP ${signedOut.status}, 거의 같은 내용`,
      remediation: "이 화면이 회원 전용이면 서버에서 로그인을 확인하세요. 모두에게 공개하는 화면이면 그대로 두어도 됩니다.",
    });
  }
  if (!site.signedIn.size) failures.unshift(signInFailed);
  if (failures.length) throw new Error(failures.join(" / "));
}

/** Read account B's resources as B, as A and signed out, and the pages A sees when asked to. GET only. */
export async function checkAccessControl(context: CheckContext) {
  const { client, report, note, accessControl } = context;
  if (!accessControl) throw new SkipCheck("테스트 계정을 넣지 않았습니다.");
  const accountA = parseSignInHeader(accessControl.headerA);
  const accountB = accessControl.urls.length ? parseSignInHeader(accessControl.headerB) : {};
  const walkFailed = accessControl.walkSignedIn ? await checkSignedInPages(context, accountA).then(() => null, (error: Error) => error) : null;
  client.signal.throwIfAborted();
  let undecided = 0;
  for (const value of accessControl.urls) {
    const url = new URL(value);
    const owner = await client.get(url, { headers: accountB, requireTrustedTls: true });
    if (!isSuccess(owner) || !owner.body.length) {
      undecided += 1;
      note(`${loggableUrl(url)}: B 계정으로도 읽지 못해(HTTP ${owner.status}) 판정하지 않았습니다.`);
      continue;
    }
    const anonymous = await client.get(url);
    if (isSuccess(anonymous) && anonymous.body.equals(owner.body)) {
      const pii = findPii(text(anonymous));
      report({
        ruleId: "resource-public", severity: pii.length ? "critical" : "high", cwe: "CWE-306", target: loggableUrl(url),
        title: "B 계정의 자료가 로그인 없이 열림", evidence: `로그인 없음 → HTTP ${anonymous.status}, B 계정 응답과 같은 내용${pii.length ? `\n${describe(pii)}` : ""}`,
        remediation: "이 주소에 로그인과 소유자 확인을 넣으세요. 모두에게 공개하는 자료라면 점검 주소에서 빼세요.",
      });
      continue;
    }
    const other = await client.get(url, { headers: accountA, requireTrustedTls: true });
    if (isSuccess(other) && other.body.equals(owner.body)) report({
      ruleId: "idor", severity: "critical", cwe: "CWE-639", target: loggableUrl(url), title: "다른 계정의 자료를 볼 수 있음",
      evidence: `A 계정 → HTTP ${other.status}, B 계정 응답과 같은 내용\n로그인 없음 → HTTP ${anonymous.status}`,
      remediation: "자료를 조회할 때 로그인한 사용자가 소유자인지 서버에서 확인하세요. 주소의 번호만 믿으면 안 됩니다.",
    });
    else if (isSuccess(other) || isInconclusive(other)) {
      undecided += 1;
      note(isSuccess(other)
        ? `${loggableUrl(url)}: A 계정에도 성공 응답이 왔지만 내용이 달라 직접 확인이 필요합니다.`
        : `${loggableUrl(url)}: A 계정 요청에 서버가 HTTP ${other.status}로 답해 판정하지 않았습니다.`);
    }
  }
  const failures = [walkFailed?.message, undecided ? `${accessControl.urls.length}개 중 ${undecided}개 주소를 판정하지 못했습니다.` : null].filter(Boolean);
  if (failures.length) throw new Error(failures.join(" / "));
}
