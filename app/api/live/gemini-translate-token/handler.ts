import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { geminiLanguage, geminiSetup, isGeminiToken } from "@/lib/interpreter-gemini/protocol";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { findTranslatorLanguage } from "@/lib/translator-languages";

const defaults = {
  readKey: () => readFile(join(homedir(), ".config", "cuelo", "gemini-live-translate.key"), "utf8"),
  fetch,
};
const noStore = { "Cache-Control": "no-store" };
const INSTRUCTION_MAX_CHARS = 16_000;
const fail = (error: string, status: number) => Response.json({ error }, { status, headers: noStore });

/** One instruction per target, ordered [mine, theirs]; the token locks the setup, so the client cannot add them later. */
function parseInstructions(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length !== 2) return null;
  return value.every((text) => typeof text === "string" && text.trim() && text.length <= INSTRUCTION_MAX_CHARS) ? value : null;
}

export function createGeminiTokenHandler(deps = defaults) {
  return async function POST(req: Request): Promise<Response> {
    if (!isApiRequestAllowed(req)) return fail("Untrusted API request", 403);
    if (!hasJsonContentType(req)) return fail("Content-Type must be application/json", 415);
    let raw: { mine?: unknown; theirs?: unknown; instructions?: unknown } | null;
    try { raw = await req.json(); } catch { return fail("bad-request", 400); }
    const mine = findTranslatorLanguage(raw?.mine), theirs = findTranslatorLanguage(raw?.theirs);
    const instructions = parseInstructions(raw?.instructions);
    if (!mine || !theirs || !instructions || geminiLanguage(mine.code) === geminiLanguage(theirs.code)) return fail("bad-request", 400);

    let key: string;
    try { key = (await deps.readKey()).trim(); } catch { return fail("gemini-auth", 401); }
    // A key with inner whitespace (e.g. a two-line file) is unusable as a header: report auth, not upstream.
    if (!key || /\s/.test(key)) return fail("gemini-auth", 401);
    // Each mint has its own controller: a failed half aborts only its sibling, never its own error body.
    const halves = [new AbortController(), new AbortController()];
    const timeout = AbortSignal.timeout(12_000);
    try {
      const settled = await Promise.allSettled([mine, theirs].map(async ({ code }, index) => {
        // A half that was itself aborted by its sibling must not abort back (that would cut the sibling's error body).
        const abortSibling = () => { if (!halves[index].signal.aborted) halves[1 - index].abort(); };
        const result = await (async (): Promise<{ auth?: boolean; token?: string }> => {
          const upstream = await deps.fetch("https://generativelanguage.googleapis.com/v1beta/auth_tokens", {
            method: "POST",
            headers: { "x-goog-api-key": key, "Content-Type": "application/json" },
            body: JSON.stringify({ uses: 1, bidiGenerateContentSetup: geminiSetup(code, instructions[index]) }),
            redirect: "error",
            signal: AbortSignal.any([req.signal, halves[index].signal, timeout]),
          });
          if (upstream.status === 401 || upstream.status === 403) { void upstream.body?.cancel().catch(() => {}); return { auth: true }; }
          // A failed status already dooms the pair; stop the sibling before reading this error body.
          if (!upstream.ok) abortSibling();
          const body = await upstream.json() as { name?: unknown; error?: { details?: { reason?: string }[] } };
          if (!upstream.ok) return { auth: upstream.status === 400 && body?.error?.details?.some((detail) => detail?.reason === "API_KEY_INVALID") };
          if (!isGeminiToken(body?.name) || body.name.includes(key)) return {};
          return { token: body.name };
        })().catch((error: unknown) => { abortSibling(); throw error; });
        // Any failed half makes the pair useless; stop the sibling from minting or hanging.
        if (!result.token) abortSibling();
        return result;
      }));
      const results = settled.flatMap((entry) => entry.status === "fulfilled" ? [entry.value] : []);
      if (results.some((result) => result.auth)) return fail("gemini-auth", 401);
      // Ordered [mine-target, theirs-target]; each single-use token must be distinct.
      const tokens = settled.map((entry) => entry.status === "fulfilled" ? entry.value.token : undefined);
      if (!tokens[0] || !tokens[1] || tokens[0] === tokens[1]) return fail("gemini-upstream", 502);
      return Response.json({ tokens }, { headers: noStore });
    } catch {
      return fail("gemini-upstream", 502);
    }
  };
}
