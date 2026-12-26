import type { AuditClient, AuditResponse } from "./http";

/** Reads the pages a site links to, by GET and never outside the scope, so an audit looks past the first page. */

export const MAX_PAGES = 20;

const ACTION = "log[-_ ]?(?:out|off)|sign[-_ ]?(?:out|off)|delete|remove|destroy|erase|purge|clear|drop|cancel|withdraw|unsubscribe|reset|revoke|disable|enable|activate|deactivate|toggle|approve|reject|accept|confirm|verify|send|resend|submit|apply|mark|pay|checkout|buy|add|create|insert|edit|modify|save|update|generate|archive|close|download|export|import|upload|backup|restore|sync|start|stop|restart|run|execute|install|uninstall|publish";
const ACTION_KO = "삭제|제거|로그아웃|탈퇴|해지|취소|승인|반려|확정|발송|전송|발행|저장|등록|추가|생성|수정|변경|초기화|복원|실행|결제|신청";
/** Words in a path that suggest opening it does something. A page that acts on GET must not be opened by an audit. */
const ACTS = new RegExp(`(?:^|[^a-z])(?:${ACTION})(?![a-z])|${ACTION_KO}`, "i");
/** A script named after what a button does, such as `save-form.js`, is a file; one whose folder or whole name is the action may not be. */
const SCRIPT_ACTS = new RegExp(`/(?:${ACTION}|${ACTION_KO})(?:\\.m?js)?(?:/|$)`, "i");
/** Addresses that only sign-in pages have, and ones that sign-in pages share with others. */
const SIGN_IN_PATH = /(?:^|[/_-])(?:log|sign)[-_ ]?(?:in|on)(?:\.\w+)?\/?$|\/(?:auth|sso)\/?$|로그인\/?$/i;
const SIGN_IN_AREA = /(?:log|sign)[-_ ]?(?:in|on)(?![a-z])|\/(?:auth|sso)(?:\/|$)|로그인/i;
/** Files other than pages. */
const NOT_A_PAGE = /\.(?!(?:x?html?|php|aspx?|jsp|do)$)[a-z\d]{1,8}$/i;

export const isHtml = (response: AuditResponse) => /html/i.test(response.headers["content-type"] ?? "") || /^\s*<(?:!doctype|html)/i.test(response.body.toString("utf8", 0, 200));

const pageKey = (url: URL) => `${url.origin}${url.pathname.replace(/\/+$/, "")}`;

/** The path as a person reads it, with camel case split into words. */
function readablePath(url: URL): string {
  let path = url.pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    // An address with a broken escape is judged as written.
  }
  return path.replace(/([a-z\d])([A-Z])/g, "$1-$2");
}

/** The address to open for a page, without its query: a query can carry a command or go on forever. Null when opening it could act. */
function safePage(client: AuditClient, url: URL, origin: string): URL | null {
  const page = new URL(url);
  page.search = "";
  page.hash = "";
  return page.origin === origin && client.guard.contains(page) && !ACTS.test(readablePath(page)) ? page : null;
}

/** Request options for a page of `origin`: redirects are held to the same rules as links. */
export const pageOptions = (client: AuditClient, origin: string, headers?: Record<string, string>) => ({
  headers, requireTrustedTls: !!headers, redirect: (next: URL) => safePage(client, next, origin),
});

/** A query that only names the version of a static file. */
const isVersion = (search: string) => /^\?(?:(?:v|ver|version|rev|hash|h|t|ts|_)=)?[\w.-]{1,64}$/i.test(search) && !ACTS.test(search);

/** The address to read a script from, or null when it looks like a page that acts. Only a version stays in its query. */
export function safeScript(client: AuditClient, url: URL): URL | null {
  if (!/\.m?js$/i.test(url.pathname)) return safePage(client, url, url.origin);
  const script = new URL(url);
  if (!isVersion(script.search)) script.search = "";
  script.hash = "";
  return client.guard.contains(script) && !SCRIPT_ACTS.test(readablePath(script)) ? script : null;
}

/** In-scope pages the document links to. */
function linksOf(client: AuditClient, page: AuditResponse): URL[] {
  return [...page.body.toString("utf8").matchAll(/<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)')/gi)].flatMap((match) => {
    const href = (match[1] ?? match[2]).replaceAll("&amp;", "&").trim();
    const url = URL.canParse(href, page.url) ? safePage(client, new URL(href, page.url), page.url.origin) : null;
    return url && !NOT_A_PAGE.test(readablePath(url)) ? [url] : [];
  });
}

/** A page that asks to sign in, by its address or its form. A shop front that also has a sign-in box is not one. */
export function isSignInPage(client: AuditClient, page: AuditResponse): boolean {
  if (page.status >= 400) return false;
  const path = readablePath(page.url);
  const html = page.body.toString("utf8");
  if (SIGN_IN_PATH.test(path)) return true;
  const hasFewLinks = new Set(linksOf(client, page).map(pageKey)).size < 5;
  if (/<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(html)) return hasFewLinks || SIGN_IN_AREA.test(path);
  // A one-time code or a company sign-in asks without a password.
  return hasFewLinks && SIGN_IN_AREA.test(path) && /<(?:form|input)\b/i.test(html);
}

export interface SiteWalk {
  /** Pages other than the first one. An answer with an error status is kept: it can show internals. */
  pages: AuditResponse[];
  /** More links were left when the limit was reached. */
  isPartial: boolean;
  /** Addresses that gave no answer. */
  failures: string[];
}

/** `headers` signs in: they are then sent only to the first page's own origin and over a trusted connection. */
export async function walkSite(client: AuditClient, first: AuditResponse, limit: number, headers?: Record<string, string>): Promise<SiteWalk> {
  const seen = new Set([pageKey(first.url)]);
  const queue = linksOf(client, first);
  const walk: SiteWalk = { pages: [], isPartial: false, failures: [] };
  let opened = 1;
  for (let url = queue.shift(); url; url = queue.shift()) {
    if (seen.has(pageKey(url))) continue;
    if (opened >= limit) {
      walk.isPartial = true;
      break;
    }
    seen.add(pageKey(url));
    opened += 1;
    try {
      const { response, leftScope } = await client.follow(url, pageOptions(client, first.url.origin, headers));
      const moved = pageKey(response.url) !== pageKey(url);
      const isUnavailable = response.status === 429 || response.status >= 500;
      if (leftScope || (!isHtml(response) && !isUnavailable) || (moved && seen.has(pageKey(response.url)))) continue;
      seen.add(pageKey(response.url));
      walk.pages.push(response);
      queue.push(...linksOf(client, response));
    } catch (error) {
      client.signal.throwIfAborted();
      walk.failures.push(`${url.pathname}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return walk;
}

/** The words a visitor sees. Two copies of one page share them even when tokens in the markup differ. */
function visibleWords(page: AuditResponse): Set<string> {
  const shown = page.body.toString("utf8").replace(/<(script|style|template)\b[\s\S]*?<\/\1\s*>/gi, " ").replace(/<[^>]+>/g, " ");
  return new Set(shown.split(/\s+/).filter(Boolean));
}

/** Whether both show the same content. Too little text, as in an empty app shell, proves nothing. */
export function showsSame(signedIn: AuditResponse, signedOut: AuditResponse): boolean {
  const words = visibleWords(signedIn);
  if (words.size < 30) return false;
  const other = visibleWords(signedOut);
  return [...words].filter((word) => other.has(word)).length / words.size >= 0.95;
}
