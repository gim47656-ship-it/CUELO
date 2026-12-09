import assert from "node:assert/strict";
import test from "node:test";
import {
  SIDECAR_MAX_REQUEST_BODY_BYTES,
  handleSidecarRequest,
  resolveSidecarTarget,
  type SidecarHandlers,
  type SidecarServiceRequest,
} from "./sidecar-proxy";
import { handleUsageRequest, internalErrorResult, onCredentialChange, usageCorsHeaders } from "./services/usage-service.mjs";

const JSON_HEADERS = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };

type UsageControls = NonNullable<Parameters<typeof handleUsageRequest>[1]>;
type CreditService = NonNullable<Parameters<typeof handleUsageRequest>[3]>;

/** The tests stub only the control a case reaches; the rest of the usage control surface is deliberately absent. */
/** Members and parameters are checked against the real type; return types are not, because usage-service.mjs is JS and its inferred returns (e.g. `Promise<void>` for setDisabled) differ from the result objects the tests feed back. */
type FakeMethods<T> = { [K in keyof T]?: T[K] extends (...args: infer A) => unknown ? (...args: A) => unknown : never };
/** A name that is not a member of the real surface is rejected: its key must have type `never`. */
type OnlyMembersOf<T, S> = { [K in Exclude<keyof S, keyof T>]: never };
const fakeControls = <S extends FakeMethods<UsageControls>>(controls: S & OnlyMembersOf<UsageControls, S>) => controls as unknown as UsageControls;
const fakeCreditService = <S extends FakeMethods<CreditService>>(service: S & OnlyMembersOf<CreditService, S>) => service as unknown as CreditService;

/** Handlers that fail the test unless a case overrides the one it expects. */
function handlers(overrides: Partial<SidecarHandlers> = {}): SidecarHandlers {
  const unexpected = (name: string) => async () => assert.fail(`${name} must not be called`);
  return {
    resource: unexpected("resource"),
    resourceInternalError: () => internalErrorResult(),
    sidechat: unexpected("sidechat"),
    subagent: unexpected("subagent"),
    ...overrides,
  };
}

test("resource mutations carry the app's own loopback origin, following PORT", async () => {
  const saved = process.env.PORT;
  process.env.PORT = "31141";
  try {
    // The origin is read at module load, so this needs its own module instance.
    const freshSpecifier = "./sidecar-proxy.ts?second-port-set";
    const other: typeof import("./sidecar-proxy") = await import(freshSpecifier);
    assert.equal(other.resolveSidecarTarget("POST", "resource", ["credential", "27", "reset"])?.origin, "http://127.0.0.1:31141");
    assert.equal(other.resolveSidecarTarget("GET", "resource", ["usage"])?.origin, undefined);
    assert.equal(other.resolveSidecarTarget("GET", "subagent", ["unknown"]), null);
  } finally {
    if (saved === undefined) delete process.env.PORT;
    else process.env.PORT = saved;
  }
});

test("resolves only the fixed sidecar service, path, and method contracts", () => {
  const allowed: [string, string, string[], string, string][] = [
    ["GET", "resource", ["usage"], "resource", "/usage"],
    ["GET", "resource", ["models"], "resource", "/models"],
    ["GET", "resource", ["credits"], "resource", "/credits"],
    ["POST", "resource", ["credits", "settings"], "resource", "/credits/settings"],
    ["POST", "resource", ["credential", "27", "enable"], "resource", "/credential/27/enable"],
    ["POST", "resource", ["credential", "27", "reset"], "resource", "/credential/27/reset"],
    ["POST", "sidechat", ["ask"], "sidechat", "/ask"],
    ["GET", "subagent", ["archive"], "subagent", "/archive"],
    ["GET", "subagent", ["transcript"], "subagent", "/transcript"],
  ];
  for (const [method, service, path, expectedService, expectedPath] of allowed) {
    const target = resolveSidecarTarget(method, service, path);
    assert.equal(target?.service, expectedService);
    assert.equal(target?.path, expectedPath);
  }

  const denied: [string, string, string[]][] = [
    ["DELETE", "resource", ["usage"]],
    ["POST", "resource", ["usage"]],
    ["GET", "resource", ["credential", "27", "enable"]],
    ["POST", "resource", ["credential", "0", "enable"]],
    ["POST", "resource", ["credential", "27/../../ask", "enable"]],
    ["POST", "resource", ["credential", "99999999999999999999", "enable"]],
    ["POST", "resource", ["allocation", "disable"]],
    ["POST", "resource", ["allocation", "enable"]],
    ["GET", "resource", ["..", "usage"]],
    ["GET", "sidechat", ["ask"]],
    ["POST", "sidechat", ["ask", "extra"]],
    ["POST", "subagent", ["archive"]],
    ["GET", "subagent", ["archive", "extra"]],
    ["GET", "other", ["archive"]],
  ];
  for (const [method, service, path] of denied) {
    assert.equal(resolveSidecarTarget(method, service, path), null);
  }
});

test("passes the query string through and returns only cache and content headers", async () => {
  let call: SidecarServiceRequest | undefined;
  const response = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/subagent/archive?session=abc%2Fdef", {
      headers: {
        Host: "localhost",
        Accept: "text/html",
        Authorization: "Basic secret",
        Cookie: "session=secret",
        "X-Forwarded-Host": "attacker.example",
      },
    }),
    "subagent",
    ["archive"],
    handlers({
      subagent: async (request) => {
        call = request;
        return {
          status: 200,
          headers: {
            ...JSON_HEADERS,
            ETag: '"archive-1"',
            Connection: "keep-alive",
            Vary: "Origin",
            "Access-Control-Allow-Origin": "http://127.0.0.1:30141",
            "Set-Cookie": "sidecar=secret",
          },
          body: "{}",
        };
      },
    }),
  );

  assert.ok(call);
  assert.equal(call.method, "GET");
  assert.equal(call.url.pathname, "/archive");
  assert.equal(call.url.search, "?session=abc%2Fdef");
  assert.deepEqual(Object.keys(call), ["method", "url"], "no caller credentials or origin reach the service");
  assert.equal(response.status, 200);
  assert.deepEqual(Object.fromEntries(response.headers), {
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    etag: '"archive-1"',
  });
  assert.equal(await response.text(), "{}");
});

test("resource mutations reach the usage service with the fixed origin only after the API guard", async () => {
  const calls: { id: number; disabled: boolean }[] = [];
  const controls = {
    invalidate() {},
    setDisabled: async (id: number, disabled: boolean) => {
      calls.push({ id, disabled });
      return { ok: true, credentialId: id, disabled };
    },
  };
  const real = handlers({ resource: (request) => handleUsageRequest(request, fakeControls(controls)) });

  const rejected = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/resource/credential/27/disable", {
      method: "POST",
      headers: { Host: "localhost", Origin: "https://omp.example.ts.net" },
    }),
    "resource",
    ["credential", "27", "disable"],
    real,
  );
  assert.equal(rejected.status, 403, "cross-origin callers are rejected before reaching the service");
  assert.deepEqual(await rejected.json(), { error: "Untrusted API request" });
  assert.equal(rejected.headers.get("cache-control"), "no-store");
  assert.deepEqual(calls, []);

  const trusted = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/resource/credential/27/disable", {
      method: "POST",
      headers: { Host: "localhost", Origin: "http://localhost" },
    }),
    "resource",
    ["credential", "27", "disable"],
    real,
  );
  assert.equal(trusted.status, 200);
  assert.deepEqual(await trusted.json(), { ok: true, credentialId: 27, disabled: true });
  assert.equal(trusted.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(trusted.headers.get("access-control-allow-origin"), null);
  assert.deepEqual(calls, [{ id: 27, disabled: true }]);
});

test("the usage service still refuses a mutation without the app origin", async () => {
  const controls = { invalidate() {}, setDisabled: async () => assert.fail("must not mutate") };
  for (const origin of [undefined, null, "http://attacker.example"]) {
    const result = await handleUsageRequest({
      method: "POST", url: new URL("http://127.0.0.1/credential/27/disable"), origin, body: [],
    }, fakeControls(controls));
    assert.equal(result.status, 403);
    assert.equal(result.body, '{"error":"untrusted_origin","code":"untrusted_origin"}');
  }
});

test("accepts an empty streamed body for bodyless credential POST requests", async () => {
  let reached = false;
  const emptyBody = new ReadableStream({
    start(controller) {
      controller.close();
    },
  });
  const response = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/resource/credential/27/enable", {
      method: "POST",
      headers: { Host: "localhost", Origin: "http://localhost" },
      body: emptyBody,
      ...{ duplex: "half" }, // undici accepts it; lib.dom RequestInit does not declare it
    }),
    "resource",
    ["credential", "27", "enable"],
    handlers({
      resource: async (request) => {
        reached = true;
        assert.deepEqual(request.body, []);
        assert.equal(request.contentType, null);
        return { status: 200, headers: JSON_HEADERS, body: '{"ok":true}' };
      },
    }),
  );

  assert.equal(response.status, 200);
  assert.equal(reached, true);
});

test("rejects a body on bodyless routes", async () => {
  const response = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/resource/usage", {
      method: "GET",
      headers: { Host: "localhost" },
    }),
    "resource",
    ["usage"],
    handlers({ resource: async () => ({ status: 200, headers: JSON_HEADERS, body: "{}" }) }),
  );
  assert.equal(response.status, 200);

  const withBody = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/resource/credential/27/enable", {
      method: "POST",
      headers: { Host: "localhost" },
      body: "{}",
    }),
    "resource",
    ["credential", "27", "enable"],
    handlers(),
  );
  assert.equal(withBody.status, 400);
  assert.deepEqual(await withBody.json(), { error: "Request body is not allowed" });
});

test("bounds JSON request bodies and streams NDJSON answers with abort propagation", async () => {
  const payload = JSON.stringify({ sessionPath: "C:/sessions/a.jsonl", question: "hello", history: [] });
  let call: { url: URL; bodyText: string; signal: AbortSignal } | undefined;
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const answerStream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      controller.enqueue(new TextEncoder().encode('{"t":"d","v":"hel"}\n'));
    },
  });
  const client = new AbortController();
  const response = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/sidechat/ask?trace=1", {
      method: "POST",
      headers: {
        Host: "localhost",
        Origin: "http://localhost",
        Authorization: "Basic secret",
        Cookie: "session=secret",
        Accept: "text/html",
        "Content-Type": "application/json; charset=utf-8",
      },
      body: payload,
      signal: client.signal,
    }),
    "sidechat",
    ["ask"],
    handlers({
      sidechat: async ({ url, bodyText, signal }) => {
        call = { url, bodyText, signal };
        return new Response(answerStream, {
          status: 202,
          headers: {
            "Content-Type": "application/x-ndjson; charset=utf-8",
            "Cache-Control": "no-store",
            Connection: "keep-alive",
            "Access-Control-Allow-Origin": "http://127.0.0.1:30141",
          },
        });
      },
    }),
  );

  assert.equal(response.status, 202);
  assert.ok(call);
  assert.ok(streamController);
  assert.equal(call.bodyText, payload);
  assert.equal(call.url.pathname, "/ask");
  assert.equal(call.url.search, "?trace=1", "the query reaches the side chat handler");
  assert.equal(response.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
  assert.equal(response.headers.get("access-control-allow-origin"), null);
  assert.equal(response.headers.get("connection"), null);

  assert.ok(response.body);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), '{"t":"d","v":"hel"}\n');
  streamController.enqueue(new TextEncoder().encode('{"t":"done","v":"hello"}\n'));
  streamController.close();
  const second = await reader.read();
  assert.equal(new TextDecoder().decode(second.value), '{"t":"done","v":"hello"}\n');
  assert.equal((await reader.read()).done, true);

  assert.equal(call.signal.aborted, false);
  client.abort();
  assert.equal(call.signal.aborted, true, "a client abort reaches the side chat turn");
});

test("returns bounded JSON errors for oversized, invalid, and unavailable requests", async () => {
  const oversized = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/sidechat/ask", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
      },
      body: "x".repeat(SIDECAR_MAX_REQUEST_BODY_BYTES + 1),
    }),
    "sidechat",
    ["ask"],
    handlers(),
  );
  assert.equal(oversized.status, 413);
  assert.deepEqual(await oversized.json(), { error: "Request body too large" });

  const unsupportedType = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/sidechat/ask", {
      method: "POST",
      headers: { Host: "localhost", "Content-Type": "text/plain" },
      body: "{}",
    }),
    "sidechat",
    ["ask"],
    handlers(),
  );
  assert.equal(unsupportedType.status, 415);
  assert.deepEqual(await unsupportedType.json(), { error: "Content-Type must be application/json" });

  const escaped = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/resource/usage/extra", {
      headers: { Host: "localhost" },
    }),
    "resource",
    ["usage", "extra"],
    handlers(),
  );
  assert.equal(escaped.status, 404);
  assert.deepEqual(await escaped.json(), { error: "Route not found" });
  assert.equal(escaped.headers.get("cache-control"), "no-store");

  const unavailable = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/subagent/archive", {
      headers: { Host: "localhost" },
    }),
    "subagent",
    ["archive"],
    handlers({ subagent: async () => { throw new Error("secret internal path"); } }),
  );
  assert.equal(unavailable.status, 502);
  assert.deepEqual(await unavailable.json(), { error: "Service unavailable" });

  const internal = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/resource/usage", { headers: { Host: "localhost" } }),
    "resource",
    ["usage"],
    handlers({ resource: async () => { throw new Error("secret internal path"); } }),
  );
  assert.equal(internal.status, 500, "an unexpected usage failure answers as the usage sidecar did");
  assert.equal(await internal.text(), '{"error":"internal","code":"internal"}');
  assert.equal(internal.headers.get("cache-control"), "no-store");
});

test("the usage service keeps its own 4 KiB mutation body limit under the route limit", async () => {
  const controls = { invalidate() {}, redeem: async () => assert.fail("must not redeem") };
  const response = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/resource/credential/27/reset", {
      method: "POST",
      headers: { Host: "localhost", Origin: "http://localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true, pad: "x".repeat(5000) }),
    }),
    "resource",
    ["credential", "27", "reset"],
    handlers({ resource: (request) => handleUsageRequest(request, fakeControls(controls)) }),
  );
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "body_too_large", code: "body_too_large" });
});

test("the 4 KiB limit counts a leading BOM, as the sidecar counted request bytes", async () => {
  let saved = false;
  const creditService = { saveSettings: async () => { saved = true; return { ok: true }; } };
  const json = Buffer.from('{"wallet":"hive","value":null}'.padEnd(4096));
  const response = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/resource/credits/settings", {
      method: "POST",
      headers: { Host: "localhost", Origin: "http://localhost", "Content-Type": "application/json" },
      body: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), json]),
    }),
    "resource",
    ["credits", "settings"],
    handlers({ resource: (request) => handleUsageRequest(request, undefined, undefined, fakeCreditService(creditService)) }),
  );
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: "body_too_large", code: "body_too_large" });
  assert.equal(saved, false);
});

test("the 4 KiB limit counts sent bytes, so an invalid UTF-8 byte inside a 4096-byte body stays within it", async () => {
  let saved: { wallet: string; note: string } | undefined;
  const creditService = { saveSettings: async (value: { wallet: string; note: string }) => { saved = value; return { ok: true }; } };
  const head = Buffer.from('{"wallet":"hive","value":null,"note":"');
  const tail = Buffer.from('"}');
  const body = Buffer.concat([head, Buffer.from([0xff]), Buffer.alloc(4096 - head.length - 1 - tail.length, 0x78), tail]);
  assert.equal(body.length, 4096);
  const response = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/resource/credits/settings", {
      method: "POST",
      headers: { Host: "localhost", Origin: "http://localhost", "Content-Type": "application/json" },
      body,
    }),
    "resource",
    ["credits", "settings"],
    handlers({ resource: (request) => handleUsageRequest(request, undefined, undefined, fakeCreditService(creditService)) }),
  );
  assert.equal(response.status, 200);
  assert.ok(saved);
  assert.equal(saved.wallet, "hive");
  assert.ok(saved.note.startsWith("\uFFFD"));
});

test("an aborted request is never dispatched; a reset reports its outcome as unknown", async () => {
  let calls = 0;
  const controls = { invalidate() {}, redeem: async () => { calls += 1; return { ok: true }; } };
  const response = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/resource/credential/27/reset", {
      method: "POST",
      headers: { Host: "localhost", Origin: "http://localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true, creditId: "exact-credit" }),
      signal: AbortSignal.abort(),
    }),
    "resource",
    ["credential", "27", "reset"],
    handlers({ resource: (request) => handleUsageRequest(request, fakeControls(controls)) }),
  );
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    error: "Reset outcome unknown", code: "reset_outcome_unknown", outcomeUnknown: true,
  });
  assert.equal(calls, 0, "the reset was not sent");
});

test("a reset whose body read is cut off by the caller's abort answers outcome unknown and dispatches nothing", async () => {
  let calls = 0;
  const client = new AbortController();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"confirm":true,'));
      setTimeout(() => {
        client.abort();
        controller.error(new Error("client went away"));
      }, 5);
    },
  });
  const response = await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/resource/credential/27/reset", {
      method: "POST",
      headers: { Host: "localhost", Origin: "http://localhost", "Content-Type": "application/json" },
      body,
      ...{ duplex: "half" }, // undici accepts it; lib.dom RequestInit does not declare it
      signal: client.signal,
    }),
    "resource",
    ["credential", "27", "reset"],
    handlers({ resource: async () => { calls += 1; return { status: 200, headers: JSON_HEADERS, body: "{}" }; } }),
  );
  assert.equal(response.status, 502);
  const reply: { code: string } = await response.json();
  assert.equal(reply.code, "reset_outcome_unknown");
  assert.equal(calls, 0);
});

test("the usage service receives the request bytes, decoded exactly as the sidecar decoded its socket chunks", async () => {
  let received: Iterable<Uint8Array> | undefined;
  await handleSidecarRequest(
    new Request("http://localhost/api/sidecars/resource/credits/settings", {
      method: "POST",
      headers: { Host: "localhost", Origin: "http://localhost", "Content-Type": "application/json" },
      body: new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0xff, 0x7d]),
    }),
    "resource",
    ["credits", "settings"],
    handlers({ resource: async (request) => { received = request.body; return { status: 200, headers: JSON_HEADERS, body: "{}" }; } }),
  );
  assert.ok(Array.isArray(received));
  assert.equal(received.length, 1);
  assert.deepEqual([...received[0]], [0xef, 0xbb, 0xbf, 0x7b, 0xff, 0x7d]);
  assert.equal("" + received[0], Buffer.from([0xef, 0xbb, 0xbf, 0x7b, 0xff, 0x7d]).toString());
});

test("reset passes only the JSON body with the fixed origin and preserves business outcomes", async () => {
  let calls = 0;
  const controls = {
    invalidate() {},
    redeem: async (id: number, body: unknown) => {
      calls += 1;
      assert.equal(id, 27);
      assert.deepEqual(body, { confirm: true, creditId: "exact-credit" });
      return { ok: false, credentialId: 27, creditId: "exact-credit", code: "nothing_to_reset" };
    },
  };
  const request = new Request("http://localhost/api/sidecars/resource/credential/27/reset", {
    method: "POST", headers: {
      Host: "localhost", Origin: "http://localhost", "Content-Type": "application/json",
      Authorization: "Bearer caller-secret", Cookie: "secret=cookie",
    },
    body: JSON.stringify({ confirm: true, creditId: "exact-credit" }),
  });
  const result = await handleSidecarRequest(request, "resource", ["credential", "27", "reset"],
    handlers({ resource: (r) => handleUsageRequest(r, fakeControls(controls)) }));
  assert.equal(result.status, 200);
  const reply: { code: string } = await result.json();
  assert.equal(reply.code, "nothing_to_reset");
  assert.equal(calls, 1);
});

test("a reset that throws unexpectedly reports an unknown outcome without a second call", async () => {
  let calls = 0;
  const result = await handleSidecarRequest(new Request("http://localhost/api/sidecars/resource/credential/27/reset", {
    method: "POST", headers: { Host: "localhost", Origin: "http://localhost", "Content-Type": "application/json" },
    body: JSON.stringify({ confirm: true, creditId: "exact-credit" }),
  }), "resource", ["credential", "27", "reset"], handlers({
    resource: async () => {
      calls += 1;
      throw new Error("transport-secret");
    },
  }));
  assert.equal(result.status, 502);
  assert.deepEqual(await result.json(), {
    error: "Reset outcome unknown", code: "reset_outcome_unknown", outcomeUnknown: true,
  });
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.equal(calls, 1);
});

test("a credential change made in-process fires the change hook once the control is reached", async () => {
  let changes = 0;
  onCredentialChange(() => { changes += 1; });
  try {
    const controls = {
      invalidate() {},
      setDisabled: async () => { throw Object.assign(new Error("x"), { status: 409, code: "conflict" }); },
    };
    const refused = await handleUsageRequest({
      method: "POST", url: new URL("http://127.0.0.1/credential/27/disable"),
      origin: usageCorsHeaders()["Access-Control-Allow-Origin"], body: [],
    }, fakeControls(controls));
    assert.equal(refused.status, 409);
    assert.equal(changes, 1, "a refused attempt that reached the control still invalidates");

    const rejectedEarly = await handleUsageRequest({
      method: "POST", url: new URL("http://127.0.0.1/credential/27/disable"),
      origin: usageCorsHeaders()["Access-Control-Allow-Origin"], body: ["{}"],
    }, fakeControls(controls));
    assert.equal(rejectedEarly.status, 400);
    assert.equal(changes, 1, "a request rejected before the control does not");
  } finally {
    onCredentialChange(undefined);
  }
});
