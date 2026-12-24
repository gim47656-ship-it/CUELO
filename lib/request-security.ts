import { isIP } from "node:net";
import { requestDevice } from "./device-auth";

function normalizeHostname(value: string): string {
  const unbracketed = value.startsWith("[") && value.endsWith("]")
    ? value.slice(1, -1)
    : value;
  return unbracketed.toLowerCase().replace(/\.$/, "");
}

function hostnameFromAuthority(value: string): string | null {
  if (!value || /[\s/@\\]/.test(value)) return null;
  try {
    const parsed = new URL(`http://${value}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
      return null;
    }
    return normalizeHostname(parsed.hostname);
  } catch {
    return null;
  }
}

function normalizeConfiguredHostname(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return isIP(trimmed) ? normalizeHostname(trimmed) : hostnameFromAuthority(trimmed);
}

function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname.endsWith(".localhost");
}

/** `CUELO_ALLOWED_HOSTS` names the hosts of the operator's HTTPS reverse proxy (docs/authentication.md). */
function tlsProxyHostnamesFromEnvironment(): string[] {
  return (process.env.CUELO_ALLOWED_HOSTS?.split(",") ?? []).filter((value) => Boolean(value.trim()));
}

function configuredHostnamesFromEnvironment(): string[] {
  return [process.env.CUELO_HOSTNAME, ...tlsProxyHostnamesFromEnvironment()]
    .filter((value): value is string => Boolean(value?.trim()));
}

function matchesConfiguredHostname(hostname: string, configuredHostnames: string[]): boolean {
  return configuredHostnames.some((configured) => normalizeConfiguredHostname(configured) === hostname);
}

function canonicalOrigin(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/**
 * The origin a same-origin page must have. The scheme is the one this server was reached with,
 * except for a host the operator listed as its TLS-terminating proxy, which only answers `https:`.
 * Forwarded headers are never read: any client can send them.
 */
export function getRequestOrigin(request: Request, tlsProxyHostnames = tlsProxyHostnamesFromEnvironment()): string | null {
  const host = request.headers.get("host");
  const hostname = host ? hostnameFromAuthority(host) : null;
  if (!host || !hostname) return null;
  const protocol = matchesConfiguredHostname(hostname, tlsProxyHostnames)
    ? "https:"
    : new URL(request.url).protocol;
  return canonicalOrigin(`${protocol}//${host}`);
}

function isUserInitiatedSessionExportNavigation(request: Request): boolean {
  if (
    request.method !== "GET"
    || request.headers.get("sec-fetch-mode") !== "navigate"
    || request.headers.get("sec-fetch-dest") !== "document"
    || request.headers.get("sec-fetch-user") !== "?1"
  ) {
    return false;
  }

  try {
    return /^\/api\/sessions\/[^/]+\/export$/.test(new URL(request.url).pathname);
  } catch {
    return false;
  }
}

/**
 * Only trust local names, IP literals, or the hostname explicitly selected by
 * the operator. IP literals preserve LAN access but cannot be DNS-rebound
 * because the browser keeps the literal address in the Host header.
 */
export function isApiRequestHostAllowed(
  request: Request,
  configuredHostnames = configuredHostnamesFromEnvironment(),
): boolean {
  const host = request.headers.get("host");
  const hostname = host ? hostnameFromAuthority(host) : null;
  if (!hostname) return false;
  if (isLoopbackHostname(hostname) || isIP(hostname)) return true;
  return matchesConfiguredHostname(hostname, configuredHostnames);
}

/** Reject browser cross-site API requests while preserving non-browser clients. */
export function isApiRequestOriginAllowed(
  request: Request,
  tlsProxyHostnames = tlsProxyHostnamesFromEnvironment(),
): boolean {
  const origin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if (fetchSite === "cross-site") return false;
  if (!origin) return true;

  const requestOrigin = getRequestOrigin(request, tlsProxyHostnames);
  return requestOrigin !== null && canonicalOrigin(origin) === requestOrigin;
}

export function shouldCheckApiRequestOrigin(request: Request): boolean {
  return request.headers.has("origin") || request.headers.has("sec-fetch-site");
}

// Sandboxed srcdoc loads have no referrer and are cross-site even on localhost.
// Only pass native media loads to the file handler for mandatory ticket verification.
// No CORS, fetch(), document navigation or authentication exception.
function isSandboxMediaLoad(request: Request) {
  const headers = request.headers;
  if (request.method !== "GET" || headers.get("sec-fetch-site") !== "cross-site"
    || headers.get("sec-fetch-mode") !== "no-cors"
    || !["image", "video", "audio"].includes(headers.get("sec-fetch-dest") ?? "")
    || (headers.has("origin") && headers.get("origin") !== "null")) return false;
  const url = new URL(request.url);
  return url.pathname.startsWith("/api/files/") && url.searchParams.get("type") === "read"
    && url.searchParams.has("mediaTicket");
}

export function isApiRequestAllowed(
  request: Request,
  configuredHostnames = configuredHostnamesFromEnvironment(),
  tlsProxyHostnames = tlsProxyHostnamesFromEnvironment(),
): boolean {
  if (!isApiRequestHostAllowed(request, configuredHostnames)) return false;
  if (isUserInitiatedSessionExportNavigation(request) || isSandboxMediaLoad(request)) return true;
  if (!shouldCheckApiRequestOrigin(request) || isApiRequestOriginAllowed(request, tlsProxyHostnames)) return true;
  // Origin checks stop a site from using credentials the browser attaches by itself. A paired device's
  // token is never attached that way, so whoever sent it may call from any origin.
  return requestDevice(request) !== null;
}

/**
 * A CORS preflight for a request that will carry `Authorization`, the only kind a paired device sends from
 * another origin. Any other preflight keeps the cross-site refusal.
 */
export function isDevicePreflight(request: Request): boolean {
  return request.method === "OPTIONS"
    && request.headers.has("origin")
    && request.headers.has("access-control-request-method")
    && Boolean(request.headers.get("access-control-request-headers")?.split(",")
      .some((name) => name.trim().toLowerCase() === "authorization"));
}

/**
 * CORS headers for a paired device. Never `Access-Control-Allow-Credentials`: a page must not read an
 * answer the browser signed in with its own cookie or saved password.
 */
export function deviceCorsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin");
  return origin ? {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
    Vary: "Origin",
  } : {};
}

export function hasJsonContentType(request: Request): boolean {
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json"
    || Boolean(mediaType?.startsWith("application/") && mediaType.endsWith("+json"));
}

/** The 403/415 answer for a state-changing JSON request that is untrusted or not JSON, else null. */
export function rejectUntrustedJsonRequest(request: Request): Response | null {
  if (!isApiRequestAllowed(request)) {
    return Response.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(request)) {
    return Response.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  return null;
}

/** The request body as a JSON object, or null when it is malformed JSON or not an object. */
export async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await request.json();
    return body !== null && typeof body === "object" && !Array.isArray(body)
      ? body as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

/** Enforce the byte limit even if the client streams a body without Content-Length. */
export async function readBoundedText(req: Request, limit: number): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
