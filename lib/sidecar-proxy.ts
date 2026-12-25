import { redactSecrets } from "@/lib/redact-secrets.mjs";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const SIDECAR_MAX_REQUEST_BODY_BYTES = 256 * 1024;

type SidecarBodyKind = "none" | "json";
export type SidecarService = "resource" | "sidechat" | "subagent";

export interface SidecarTarget {
  service: SidecarService;
  /** Path inside the service, e.g. `/usage`. */
  path: string;
  body: SidecarBodyKind;
  /** Origin the usage service's own mutation check expects; only set for state-changing routes. */
  origin?: string;
}

/** Status, headers and body one in-process service produced. */
export interface SidecarServiceResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface SidecarServiceRequest {
  method: string;
  url: URL;
  origin?: string | null;
  contentType?: string | null;
  /** Request bytes as received, so the service's own byte limits count them. */
  body?: Iterable<Uint8Array>;
}

/** The three in-process services the route calls. The route binds them to this server process. */
export interface SidecarHandlers {
  resource(request: SidecarServiceRequest): Promise<SidecarServiceResult>;
  /** Answers unexpected resource failures as the usage service's 500 internal. */
  resourceInternalError(): SidecarServiceResult;
  /** `url` carries the target path and the caller's query. */
  sidechat(request: { url: URL; bodyText: string; signal: AbortSignal }): Promise<Response>;
  subagent(request: SidecarServiceRequest): Promise<SidecarServiceResult>;
}

// The usage service checks that credential and credits mutations carry the app's own loopback
// origin; this route adds it after its own API guard. Only the port follows `PORT` (as in
// bin/cuelo-options.js); anything but a plain port number keeps the default.
function loopbackOrigin(variable: string, fallback: number): string {
  const raw = process.env[variable]?.trim() ?? "";
  const port = /^\d{1,5}$/.test(raw) ? Number(raw) : 0;
  return `http://127.0.0.1:${port >= 1 && port <= 65535 ? port : fallback}`;
}

const CUELO_LOOPBACK_ORIGIN = loopbackOrigin("PORT", 30141);
const SAFE_RESPONSE_HEADERS = [
  "content-type",
  "cache-control",
  "etag",
  "expires",
  "last-modified",
] as const;

export function resolveSidecarTarget(
  method: string,
  service: string,
  segments: readonly string[],
): SidecarTarget | null {
  const normalizedMethod = method.toUpperCase();

  if (service === "resource") {
    if (
      normalizedMethod === "GET"
      && segments.length === 1
      && (segments[0] === "usage" || segments[0] === "models" || segments[0] === "credits")
    ) {
      return { service, path: `/${segments[0]}`, body: "none" };
    }

    if (
      normalizedMethod === "POST"
      && segments.length === 3
      && segments[0] === "credential"
      && (segments[2] === "enable" || segments[2] === "disable" || segments[2] === "reset")
      && /^[1-9]\d*$/.test(segments[1])
    ) {
      const credentialId = Number(segments[1]);
      if (!Number.isSafeInteger(credentialId)) return null;
      return {
        service,
        path: `/credential/${credentialId}/${segments[2]}`,
        body: segments[2] === "reset" ? "json" : "none",
        origin: CUELO_LOOPBACK_ORIGIN,
      };
    }

    if (normalizedMethod === "POST" && segments.length === 2 && segments[0] === "credits" && segments[1] === "settings") {
      return { service, path: "/credits/settings", body: "json", origin: CUELO_LOOPBACK_ORIGIN };
    }
    return null;
  }

  if (
    service === "sidechat"
    && normalizedMethod === "POST"
    && segments.length === 1
    && segments[0] === "ask"
  ) {
    return { service, path: "/ask", body: "json" };
  }

  if (
    service === "subagent"
    && normalizedMethod === "GET"
    && segments.length === 1
    && (segments[0] === "archive" || segments[0] === "transcript")
  ) {
    return { service, path: `/${segments[0]}`, body: "none" };
  }

  return null;
}

function jsonError(status: number, error: string): Response {
  return Response.json(
    { error },
    {
      status,
      headers: { "Cache-Control": "no-store" },
    },
  );
}

function declaredContentLength(request: Request): number | null {
  const value = request.headers.get("content-length");
  if (value === null) return null;
  if (!/^\d+$/.test(value)) throw new TypeError("Invalid Content-Length");
  const length = Number(value);
  if (!Number.isSafeInteger(length)) throw new TypeError("Invalid Content-Length");
  return length;
}

export async function readRequestBody(request: Request): Promise<ArrayBuffer> {
  const declaredLength = declaredContentLength(request);
  if (declaredLength !== null && declaredLength > SIDECAR_MAX_REQUEST_BODY_BYTES) {
    throw new RangeError("Request body too large");
  }

  const reader = request.body?.getReader();
  if (!reader) return new ArrayBuffer(0);

  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const chunk = await reader.read();
    if (chunk.done) break;
    total += chunk.value.byteLength;
    if (total > SIDECAR_MAX_REQUEST_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new RangeError("Request body too large");
    }
    chunks.push(chunk.value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes.buffer;
}

function safeHeaders(source: Headers): Headers {
  const headers = new Headers();
  for (const name of SAFE_RESPONSE_HEADERS) {
    const value = source.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

function serviceResponse(result: SidecarServiceResult): Response {
  const empty = result.status === 204 || result.status === 205 || result.status === 304;
  return new Response(empty ? null : result.body, {
    status: result.status,
    headers: safeHeaders(new Headers(result.headers)),
  });
}

function resetOutcomeUnknown(): Response {
  return Response.json({
    error: "Reset outcome unknown", code: "reset_outcome_unknown", outcomeUnknown: true,
  }, { status: 502, headers: { "Cache-Control": "no-store" } });
}

/**
 * Serve one `/api/sidecars/<service>/<path>` request with the in-process services: untrusted 403,
 * unknown route 404, JSON-only bodies (415), the route body limit (413), no body where none is
 * allowed (400), the query passed through, and only cache/content headers returned.
 */
export async function handleSidecarRequest(
  request: Request,
  service: string,
  segments: readonly string[],
  handlers: SidecarHandlers,
): Promise<Response> {
  if (!isApiRequestAllowed(request)) {
    return jsonError(403, "Untrusted API request");
  }

  const target = resolveSidecarTarget(request.method, service, segments);
  if (!target) return jsonError(404, "Route not found");

  const isReset = target.service === "resource" && segments[2] === "reset";
  let bodyBytes = new Uint8Array(0);
  if (target.body === "json") {
    if (!hasJsonContentType(request)) {
      return jsonError(415, "Content-Type must be application/json");
    }
    try {
      bodyBytes = new Uint8Array(await readRequestBody(request));
    } catch (error) {
      // A reset whose caller went away keeps the one answer a reset gives when its fate is not
      // confirmed; nothing was dispatched, and the caller is gone in any case.
      if (isReset && request.signal.aborted) return resetOutcomeUnknown();
      return error instanceof RangeError
        ? jsonError(413, "Request body too large")
        : jsonError(400, "Invalid request body");
    }
  } else if (request.body !== null) {
    try {
      if ((await readRequestBody(request)).byteLength !== 0) {
        return jsonError(400, "Request body is not allowed");
      }
    } catch {
      return jsonError(400, "Request body is not allowed");
    }
  }

  const method = request.method.toUpperCase();
  const url = new URL(`${target.path}${new URL(request.url).search}`, "http://127.0.0.1");
  try {
    // An aborted request is never dispatched.
    request.signal.throwIfAborted();
    if (target.service === "sidechat") {
      // Decoded as UTF-8 text; the side chat service parses it as JSON.
      const bodyText = new TextDecoder().decode(bodyBytes);
      const answer = await handlers.sidechat({ url, bodyText, signal: request.signal });
      return new Response(answer.body, { status: answer.status, headers: safeHeaders(answer.headers) });
    }
    if (target.service === "subagent") {
      return serviceResponse(await handlers.subagent({ method, url }));
    }
    // The usage service gets the request bytes, so its 4 KiB mutation limit counts them (a BOM or an
    // invalid byte decodes there).
    return serviceResponse(await handlers.resource({
      method,
      url,
      origin: target.origin ?? null,
      contentType: target.body === "json" ? "application/json" : null,
      body: bodyBytes.byteLength ? [Buffer.from(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength)] : [],
    }));
  } catch (error) {
    if (isReset) {
      const reason = redactSecrets(error instanceof Error ? error.message : String(error));
      console.error(`[reset] sidecar request failed provider=unknown credentialId=${segments[1]} code=reset_outcome_unknown reason=${reason}`);
      return resetOutcomeUnknown();
    }
    if (target.service === "resource") return serviceResponse(handlers.resourceInternalError());
    return jsonError(502, "Service unavailable");
  }
}
