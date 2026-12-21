import assert from "node:assert/strict";
import { jest } from "bun:test";
import test from "node:test";
import type { OmpRuntime } from "../../../../lib/omp-runtime";
import { GET, POST } from "./[provider]/route";

const AUTHORIZE_URL = "https://claude.ai/oauth/authorize?client_id=x&state=s";
const ORIGIN = "http://127.0.0.1:30141";
const HOST = { host: "127.0.0.1:30141" };
const JSON_HEADERS = { ...HOST, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" };
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const paramsFor = (provider: string) => ({ params: Promise.resolve({ provider }) });
const params = paramsFor("anthropic");

/** core 의 oauth-code 흐름처럼 인증 주소를 알리고 붙여 넣은 값을 기다리는 가짜 로그인. */
function installFakeLogin(received: string[], outcomes: string[] = []) {
  globalThis.__ompRuntimePromise = Promise.resolve({
    authStorage: {
      oauth: {
        async login(_id: string, callbacks: { onAuth: (info: { url: string; launchUrl: string }) => void; onManualCodeInput: () => Promise<string>; signal?: AbortSignal }) {
          callbacks.onAuth({ url: AUTHORIZE_URL, launchUrl: "http://localhost:54545/launch" });
          try {
            const code = await callbacks.onManualCodeInput();
            if (callbacks.signal?.aborted) throw new Error("Login cancelled");
            received.push(code);
            outcomes.push("success");
          } catch (error) {
            outcomes.push(error instanceof Error ? error.message : String(error));
            throw error;
          }
        },
      },
    },
  } as unknown as OmpRuntime);
}

interface LoginEvent {
  type: string;
  url?: string;
  token?: string;
  message?: string;
}

async function readFirstEvent(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<LoginEvent> {
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("\n\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  return JSON.parse(text.slice(text.indexOf("data: ") + 6, text.indexOf("\n\n"))) as LoginEvent;
}

function paste(provider: string, body: string, headers: Record<string, string> = JSON_HEADERS) {
  return POST(new Request(`${ORIGIN}/api/auth/login/${provider}`, { method: "POST", headers, body }), paramsFor(provider));
}

async function startLogin(provider = "anthropic", signal?: AbortSignal) {
  const response = await GET(new Request(`${ORIGIN}/api/auth/login/${provider}`, { headers: HOST, signal }), paramsFor(provider));
  assert.ok(response.body, "login response streams");
  const reader = response.body.getReader();
  return { reader, auth: await readFirstEvent(reader) };
}

test("a phone that leaves for the browser can still finish the login by pasting the redirect", async () => {
  // 휴대폰은 로그인하러 브라우저로 넘어가면 CUELO 화면이 백그라운드로 가 SSE 가 끊긴다(2026-10-06 클라우드).
  const received: string[] = [];
  installFakeLogin(received);
  const client = new AbortController();
  const { reader, auth } = await startLogin("anthropic", client.signal);

  // 화면에는 서버 자신의 localhost 가 아니라 원격 브라우저가 열 수 있는 실제 인증 주소가 간다.
  assert.equal(auth.type, "auth");
  assert.equal(auth.url, AUTHORIZE_URL);
  // The paste token is the provider plus a cryptographic UUID, not a clock and Math.random value.
  assert.match(auth.token ?? "", new RegExp(`^anthropic-${UUID}$`));

  await reader.cancel();
  client.abort();

  const pasted = "http://localhost:54545/callback?code=abc&state=s";
  const reply = await paste("anthropic", JSON.stringify({ token: auth.token, code: pasted }));
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), { ok: true, provider: "anthropic", state: "success" });
  assert.deepEqual(received, [pasted]);
  assert.equal(globalThis.__ompLoginCallbacks?.size ?? 0, 0);
});

test("pasting requires a trusted JSON request with a well-formed body", async () => {
  const body = JSON.stringify({ token: `anthropic-${crypto.randomUUID()}`, code: "x" });
  const crossSite = await paste("anthropic", body, { ...JSON_HEADERS, origin: "https://attacker.example", "sec-fetch-site": "cross-site" });
  assert.equal(crossSite.status, 403);
  const textPlain = await paste("anthropic", body, { ...JSON_HEADERS, "content-type": "text/plain" });
  assert.equal(textPlain.status, 415);
  for (const malformed of ["{", "[]", JSON.stringify({ token: 1, code: "x" })]) {
    const reply = await paste("anthropic", malformed);
    assert.equal(reply.status, 400, malformed);
    assert.deepEqual(await reply.json(), { error: "token and code required" });
  }
});

test("a provider whose name prefixes another cannot answer that provider's login", async () => {
  const received: string[] = [];
  installFakeLogin(received);
  const { reader, auth } = await startLogin("anthropic");
  // "anthropic-<uuid>" starts with "anthropic-", but the "anthropi" form or a longer one must not match.
  const shorter = await paste("anthropi", JSON.stringify({ token: auth.token, code: "x" }));
  assert.equal(shorter.status, 400);
  assert.deepEqual(await shorter.json(), { error: "Token does not match provider" });
  const hyphenated = await paste("anthropic", JSON.stringify({ token: `anthropic-codex-${crypto.randomUUID()}`, code: "x" }));
  assert.equal(hyphenated.status, 400);
  assert.deepEqual(received, []);

  const reply = await paste("anthropic", JSON.stringify({ token: auth.token, code: "ok" }));
  assert.equal(reply.status, 200);
  await reader.cancel();
});

test("a detached login is cancelled after its wait and its paste token is dropped", async () => {
  jest.useFakeTimers();
  try {
    const received: string[] = [];
    const outcomes: string[] = [];
    installFakeLogin(received, outcomes);
    const client = new AbortController();
    const { reader, auth } = await startLogin("anthropic", client.signal);
    await reader.cancel();
    client.abort();

    jest.advanceTimersByTime(10 * 60_000 + 1);
    for (let i = 0; i < 10 && outcomes.length === 0; i++) await Promise.resolve();
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    assert.deepEqual(outcomes, ["Login cancelled"]);
    assert.equal(globalThis.__ompLoginCallbacks?.has(auth.token ?? ""), false);
    const late = await paste("anthropic", JSON.stringify({ token: auth.token, code: "late" }));
    assert.equal(late.status, 404);
    assert.deepEqual(received, []);
  } finally {
    jest.useRealTimers();
  }
});

test("a finished login leaves no timers behind, even when the page disconnects afterwards", async () => {
  jest.useFakeTimers();
  try {
    installFakeLogin([]);
    const client = new AbortController();
    const { reader, auth } = await startLogin("anthropic", client.signal);
    const reply = await paste("anthropic", JSON.stringify({ token: auth.token, code: "done" }));
    assert.equal(reply.status, 200);
    await reader.cancel();
    client.abort();
    // Neither the 90 s paste wait nor the 10 min detach timer stays scheduled.
    assert.equal(jest.getTimerCount(), 0);
  } finally {
    jest.useRealTimers();
  }
});

test("a runtime that fails to start ends the stream with an error instead of hanging", async () => {
  globalThis.__ompRuntimePromise = Promise.reject(new Error("runtime unavailable"));
  globalThis.__ompRuntimePromise.catch(() => {});
  const response = await GET(new Request(`${ORIGIN}/api/auth/login/anthropic`, { headers: HOST }), params);
  assert.ok(response.body);
  const reader = response.body.getReader();
  assert.deepEqual(await readFirstEvent(reader), { type: "error", message: "runtime unavailable" });
  assert.equal((await reader.read()).done, true);
  globalThis.__ompRuntimePromise = undefined;
});
