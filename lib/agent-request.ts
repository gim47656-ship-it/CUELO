import { NextResponse } from "next/server";

/**
 * Body limit for POST /api/agent/[id] and /api/agent/new. `proxy.ts` matches both routes, and Next
 * hands a route at most `proxyClientMaxBodySize` (101 MiB, next.config.ts) of a proxied body,
 * silently dropping the rest. Staying below that keeps a body the proxy cut short classified as too
 * large instead of reaching JSON.parse as truncated text.
 */
export const MAX_AGENT_REQUEST_BYTES = 100 * 1024 * 1024;

export type AgentCommandBody = { type: string; [key: string]: unknown };

export type AgentRequestRead =
  | { ok: true; body: AgentCommandBody }
  | { ok: false; response: NextResponse };

// Nothing was dispatched, so every rejection here is definitive.
function rejected(status: 400 | 413, code: string, error: string, extra?: Record<string, unknown>): AgentRequestRead {
  return { ok: false, response: NextResponse.json({ error, code, accepted: false, ...extra }, { status }) };
}

function tooLarge(): AgentRequestRead {
  return rejected(413, "request_too_large", `Request body must be ${MAX_AGENT_REQUEST_BYTES / 1024 / 1024}MB or smaller`, {
    limitBytes: MAX_AGENT_REQUEST_BYTES,
  });
}

/**
 * Read an agent command body: over the limit 413 (declared or counted while streaming, so chunked
 * bodies stop early), not JSON 400 `invalid_json`, JSON but not an object with a string `type` 400
 * `invalid_request`. Decoding matches `Request.json()`: UTF-8, leading BOM dropped, invalid bytes
 * replaced. A failed read of the body itself (client gone) throws.
 */
export async function readAgentRequest(req: Request): Promise<AgentRequestRead> {
  const declared = Number(req.headers.get("content-length") ?? Number.NaN);
  if (declared > MAX_AGENT_REQUEST_BYTES) {
    await req.body?.cancel().catch(() => undefined);
    return tooLarge();
  }

  let text = "";
  const reader = req.body?.getReader();
  if (reader) {
    const decoder = new TextDecoder();
    let total = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > MAX_AGENT_REQUEST_BYTES) {
        await reader.cancel().catch(() => undefined);
        return tooLarge();
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return rejected(400, "invalid_json", "Request body must be valid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body) || typeof (body as { type?: unknown }).type !== "string") {
    return rejected(400, "invalid_request", "Request body must be a JSON object with a string type");
  }
  return { ok: true, body: body as AgentCommandBody };
}
