import { expect, test } from "bun:test";
import { createGeminiTokenHandler } from "./handler";

const origin = "http://localhost:30163";
const key = "server-only-test-key";
const request = (body: unknown = { mine: "ko", theirs: "ja" }, from = origin, type = "application/json") => new Request(`${origin}/api/live/gemini-translate-token`, {
  method: "POST",
  headers: { host: "localhost:30163", origin: from, "Content-Type": type },
  body: JSON.stringify(body),
});

test("rejects cross-site requests and unsupported spoken pairs before reading the key", async () => {
  const handler = createGeminiTokenHandler({ readKey: async () => { throw new Error("must not read"); }, fetch });
  expect((await handler(request(undefined, "https://untrusted.example"))).status).toBe(403);
  const plain = await handler(request(undefined, origin, "text/plain"));
  expect(plain.status).toBe(415);
  expect(plain.headers.get("cache-control")).toBe("no-store");
  expect((await handler(request({ mine: "zh", theirs: "zh-tw" }))).status).toBe(400);
  expect((await handler(request({ mine: "ko", theirs: "unknown" }))).status).toBe(400);
});

test("only returns two single-use, setup-locked tokens; response never contains the API key", async () => {
  const targets: string[] = [];
  const send = (async (url: string, init: RequestInit) => {
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/auth_tokens");
    expect(new Headers(init.headers).get("x-goog-api-key")).toBe(key);
    expect(init.redirect).toBe("error");
    const data = JSON.parse(String(init.body));
    expect(data.uses).toBe(1);
    expect(data.bidiGenerateContentSetup.model).toBe("models/gemini-4-live-translate");
    const { targetLanguageCode, echoTargetLanguage } = data.bidiGenerateContentSetup.generationConfig.translationConfig;
    expect(echoTargetLanguage).toBe(false);
    targets.push(targetLanguageCode);
    return Response.json({ name: `auth_tokens/temporary-${targetLanguageCode}` });
  }) as typeof fetch;
  const result = await createGeminiTokenHandler({ readKey: async () => `${key}\n`, fetch: send })(request());
  expect(targets.sort()).toEqual(["ja", "ko"]);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(await result.json()).toEqual({ tokens: ["auth_tokens/temporary-ko", "auth_tokens/temporary-ja"] });
});

test("each target's token locks its own instruction; malformed instructions mint nothing", async () => {
  const locked: Record<string, unknown> = {};
  const send = (async (_url: string, init: RequestInit) => {
    const { generationConfig, systemInstruction } = JSON.parse(String(init.body)).bidiGenerateContentSetup;
    const target = generationConfig.translationConfig.targetLanguageCode;
    locked[target] = systemInstruction;
    return Response.json({ name: `auth_tokens/temporary-${target}` });
  }) as typeof fetch;
  const handler = createGeminiTokenHandler({ readKey: async () => key, fetch: send });
  expect((await handler(request({ mine: "ko", theirs: "vi", instructions: ["into Korean", "into Vietnamese"] }))).status).toBe(200);
  expect(locked).toEqual({ ko: { parts: [{ text: "into Korean" }] }, vi: { parts: [{ text: "into Vietnamese" }] } });
  const refuse = createGeminiTokenHandler({ readKey: async () => { throw new Error("must not read"); }, fetch });
  for (const instructions of ["text", ["one"], ["one", 2], ["one", " "], ["one", "x".repeat(16_001)]]) {
    expect((await refuse(request({ mine: "ko", theirs: "vi", instructions }))).status).toBe(400);
  }
});

test("a duplicated token name is not a usable pair", async () => {
  const send = (async () => Response.json({ name: "auth_tokens/temporary-same" })) as unknown as typeof fetch;
  const result = await createGeminiTokenHandler({ readKey: async () => key, fetch: send })(request());
  expect(result.status).toBe(502);
});

test("a failed mint aborts its sibling", async () => {
  let sibling: AbortSignal | undefined;
  const send = (async (_url: string, init: RequestInit) => {
    if (JSON.parse(String(init.body)).bidiGenerateContentSetup.generationConfig.translationConfig.targetLanguageCode === "ko") throw new Error("down");
    sibling = init.signal ?? undefined;
    return new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  }) as typeof fetch;
  const result = await createGeminiTokenHandler({ readKey: async () => key, fetch: send })(request());
  expect(result.status).toBe(502);
  expect(sibling?.aborted).toBe(true);
});

test("an HTTP-failed mint aborts its sibling and returns promptly", async () => {
  let sibling: AbortSignal | undefined;
  const send = (async (_url: string, init: RequestInit) => {
    if (JSON.parse(String(init.body)).bidiGenerateContentSetup.generationConfig.translationConfig.targetLanguageCode === "ko") return Response.json({ error: {} }, { status: 403 });
    sibling = init.signal ?? undefined;
    return new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  }) as typeof fetch;
  const result = await createGeminiTokenHandler({ readKey: async () => key, fetch: send })(request());
  expect(result.status).toBe(401);
  expect(sibling?.aborted).toBe(true);
});

test("a failed status aborts the sibling before its error body arrives", async () => {
  let sibling: AbortSignal | undefined;
  let body: ReadableStreamDefaultController<Uint8Array> | undefined;
  const send = (async (_url: string, init: RequestInit) => {
    if (JSON.parse(String(init.body)).bidiGenerateContentSetup.generationConfig.translationConfig.targetLanguageCode === "ko") {
      return new Response(new ReadableStream<Uint8Array>({ start: (controller) => { body = controller; } }), { status: 503 });
    }
    sibling = init.signal ?? undefined;
    return new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  }) as typeof fetch;
  const pending = createGeminiTokenHandler({ readKey: async () => key, fetch: send })(request());
  await Bun.sleep(10);
  expect(sibling?.aborted).toBe(true);
  body?.enqueue(new TextEncoder().encode("{}"));
  body?.close();
  expect((await pending).status).toBe(502);
});

test("an invalid key still reports auth when its error body is tied to its own request signal", async () => {
  const send = (async (_url: string, init: RequestInit) => {
    if (JSON.parse(String(init.body)).bidiGenerateContentSetup.generationConfig.translationConfig.targetLanguageCode === "ko") {
      // Like real fetch: aborting this request's signal errors its body.
      const stream = new ReadableStream<Uint8Array>({ start(controller) {
        init.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
        setTimeout(() => {
          if (init.signal?.aborted) return;
          controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: { details: [{ reason: "API_KEY_INVALID" }] } })));
          controller.close();
        }, 5);
      } });
      return new Response(stream, { status: 400 });
    }
    return new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  }) as typeof fetch;
  const result = await createGeminiTokenHandler({ readKey: async () => key, fetch: send })(request());
  expect(result.status).toBe(401);
  expect(await result.json()).toEqual({ error: "gemini-auth" });
});

test("a key file with inner whitespace reports auth without calling upstream", async () => {
  const result = await createGeminiTokenHandler({ readKey: async () => "line-one\nline-two\n", fetch: (async () => { throw new Error("must not fetch"); }) as unknown as typeof fetch })(request());
  expect(result.status).toBe(401);
  expect(await result.json()).toEqual({ error: "gemini-auth" });
});

test("missing key and upstream authentication failures are sanitized separately from upstream incidents", async () => {
  const missing = await createGeminiTokenHandler({ readKey: async () => { throw new Error(key); }, fetch })(request());
  expect(missing.status).toBe(401);
  expect(await missing.json()).toEqual({ error: "gemini-auth" });
  for (const [status, body, expectedStatus, expectedError] of [
    [400, { error: { details: [{ reason: "API_KEY_INVALID" }], message: key } }, 401, "gemini-auth"],
    [429, { error: key }, 502, "gemini-upstream"],
    [200, { name: `auth_tokens/${key}` }, 502, "gemini-upstream"],
  ] as const) {
    const send = (async () => Response.json(body, { status })) as unknown as typeof fetch;
    const result = await createGeminiTokenHandler({ readKey: async () => key, fetch: send })(request());
    expect(result.status).toBe(expectedStatus);
    expect(await result.json()).toEqual({ error: expectedError });
  }
});
