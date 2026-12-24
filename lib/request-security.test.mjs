import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

async function loadSubject() {
  return import("./request-security.ts");
}

test("a paired device's token passes the route-level origin check, a wrong one and a foreign host do not", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const { issueDeviceToken } = await import("./device-auth.ts");
  const dir = mkdtempSync(join(tmpdir(), "cuelo-device-origin-"));
  const previous = process.env.CUELO_AUTH_FILE;
  process.env.CUELO_AUTH_FILE = join(dir, "cuelo-auth.json");
  try {
    const { token } = issueDeviceToken("Desk", "desktop");
    const call = (credential, host = "localhost:30141") => isApiRequestAllowed(new Request("http://localhost:30141/api/test", {
      method: "POST",
      headers: { host, origin: "null", "sec-fetch-site": "cross-site", ...(credential && { authorization: `Bearer ${credential}` }) },
    }));
    assert.equal(call(token), true);
    assert.equal(call(`${token}x`), false);
    assert.equal(call(""), false);
    assert.equal(call(token, "attacker.example"), false);
  } finally {
    if (previous === undefined) delete process.env.CUELO_AUTH_FILE;
    else process.env.CUELO_AUTH_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("allows same-origin and non-browser API requests", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "http://localhost:30141",
      "sec-fetch-site": "same-origin",
    },
  })), true);
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: { host: "localhost:30141" },
  })), true);
});

test("allows LAN same-origin requests when Next.js uses an internal localhost URL", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const request = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "192.168.32.7:30141",
      origin: "http://192.168.32.7:30141",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(isApiRequestAllowed(request), true);
});

test("allows IPv6 and an explicitly configured hostname", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const ipv6 = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "[::1]:30141",
      origin: "http://[::1]:30141",
      "sec-fetch-site": "same-origin",
    },
  });
  const configured = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "cuelo.internal:30141",
      origin: "http://cuelo.internal:30141",
      "sec-fetch-site": "same-origin",
    },
  });
  assert.equal(isApiRequestAllowed(ipv6), true);
  assert.equal(isApiRequestAllowed(configured, ["cuelo.internal"]), true);
});

test("rejects cross-origin browser API requests", async () => {
  const { isApiRequestAllowed, shouldCheckApiRequestOrigin } = await loadSubject();
  const post = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "https://attacker.example",
      "sec-fetch-site": "cross-site",
    },
  });
  const crossSiteGet = new Request("http://localhost:30141/api/sessions", {
    headers: { host: "localhost:30141", "sec-fetch-site": "cross-site" },
  });
  assert.equal(shouldCheckApiRequestOrigin(post), true);
  assert.equal(isApiRequestAllowed(post), false);
  assert.equal(shouldCheckApiRequestOrigin(crossSiteGet), true);
  assert.equal(isApiRequestAllowed(crossSiteGet), false);
});

test("does not globally trust opaque iframe or alternate loopback origins", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const previewUrl = "http://localhost:30141/api/files/tmp/test.docx?type=preview";
  const opaqueIframe = new Request(previewUrl, {
    headers: {
      host: "localhost:30141",
      origin: "null",
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "iframe",
    },
  });
  const alternateLoopback = new Request(previewUrl, {
    headers: {
      host: "localhost:30141",
      origin: "http://127.0.0.1:30141",
      "sec-fetch-site": "cross-site",
    },
  });

  assert.equal(isApiRequestAllowed(opaqueIframe), false);
  assert.equal(isApiRequestAllowed(alternateLoopback), false);
});

test("allows only user-initiated session export document navigations from a PWA", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const navigationHeaders = {
    host: "127.0.0.1:30141",
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
    "sec-fetch-user": "?1",
  };

  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions/session-id/export?inline=1",
    { headers: navigationHeaders },
  )), true);
  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions",
    { headers: navigationHeaders },
  )), false);
  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions/session-id/export?inline=1",
    { headers: { ...navigationHeaders, "sec-fetch-dest": "empty" } },
  )), false);
  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions/session-id/export?inline=1",
    {
      headers: {
        ...navigationHeaders,
        "sec-fetch-user": "",
      },
    },
  )), false);
  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions/session-id/export?inline=1",
    { method: "POST", headers: navigationHeaders },
  )), false);
  assert.equal(isApiRequestAllowed(new Request(
    "http://127.0.0.1:30141/api/sessions/session-id/export?inline=1",
    { headers: { ...navigationHeaders, host: "attacker.example:30141" } },
  )), false);
});

test("rejects an origin that does not match the external request host", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const request = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "192.168.32.7:30141",
      origin: "http://attacker.example",
      "sec-fetch-site": "same-site",
    },
  });
  assert.equal(isApiRequestAllowed(request), false);
});

test("rejects DNS rebinding even when browser headers say same-origin", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const request = new Request("http://localhost:30141/api/skills/install", {
    method: "POST",
    headers: {
      host: "attacker.example:30141",
      origin: "http://attacker.example:30141",
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
    },
  });
  assert.equal(isApiRequestAllowed(request), false);
});

test("rejects missing, malformed, and unconfigured Host headers", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test")), false);
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test", {
    headers: { host: "localhost@attacker.example:30141" },
  })), false);
  assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test", {
    headers: { host: "cuelo.internal:30141" },
  })), false);
});

test("recognizes JSON request content types", async () => {
  const { hasJsonContentType } = await loadSubject();
  assert.equal(hasJsonContentType(new Request("http://localhost", {
    headers: { "content-type": "application/json; charset=utf-8" },
  })), true);
  assert.equal(hasJsonContentType(new Request("http://localhost", {
    headers: { "content-type": "application/problem+json" },
  })), true);
  assert.equal(hasJsonContentType(new Request("http://localhost", {
    headers: { "content-type": "text/plain" },
  })), false);
});

test("keeps the scheme strict: an https page cannot call a plain-http server and vice versa", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const httpsOriginToHttp = new Request("http://192.168.32.7:30141/api/test", {
    method: "POST",
    headers: { host: "192.168.32.7:30141", origin: "https://192.168.32.7:30141", "sec-fetch-site": "same-site" },
  });
  const httpOriginToHttps = new Request("https://192.168.32.7:30141/api/test", {
    method: "POST",
    headers: { host: "192.168.32.7:30141", origin: "http://192.168.32.7:30141", "sec-fetch-site": "same-site" },
  });
  assert.equal(isApiRequestAllowed(httpsOriginToHttp, [], []), false);
  assert.equal(isApiRequestAllowed(httpOriginToHttps, [], []), false);
});

test("never trusts forwarded protocol or host headers", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const spoofed = new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: {
      host: "localhost:30141",
      origin: "https://localhost:30141",
      "sec-fetch-site": "same-site",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "localhost:30141",
      forwarded: "proto=https;host=localhost:30141",
    },
  });
  assert.equal(isApiRequestAllowed(spoofed, [], []), false);
});

test("a configured TLS proxy host accepts only its https origin", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const request = (origin) => new Request("http://localhost:30141/api/test", {
    method: "POST",
    headers: { host: "cuelo.tailnet.ts.net:8443", origin, "sec-fetch-site": "same-origin" },
  });
  const proxy = ["cuelo.tailnet.ts.net"];
  assert.equal(isApiRequestAllowed(request("https://cuelo.tailnet.ts.net:8443"), proxy, proxy), true);
  assert.equal(isApiRequestAllowed(request("http://cuelo.tailnet.ts.net:8443"), proxy, proxy), false);
  assert.equal(isApiRequestAllowed(request("https://cuelo.tailnet.ts.net"), proxy, proxy), false);
  // The same name known only as a plain-http hostname (CUELO_HOSTNAME) keeps the request's scheme.
  assert.equal(isApiRequestAllowed(request("https://cuelo.tailnet.ts.net:8443"), proxy, []), false);
});

test("reads CUELO_ALLOWED_HOSTS as the TLS proxy hosts", async () => {
  const { isApiRequestAllowed } = await loadSubject();
  const previous = process.env.CUELO_ALLOWED_HOSTS;
  process.env.CUELO_ALLOWED_HOSTS = "cuelo.tailnet.ts.net";
  try {
    assert.equal(isApiRequestAllowed(new Request("http://localhost:30141/api/test", {
      method: "POST",
      headers: { host: "cuelo.tailnet.ts.net:8443", origin: "https://cuelo.tailnet.ts.net:8443", "sec-fetch-site": "same-origin" },
    })), true);
  } finally {
    if (previous === undefined) delete process.env.CUELO_ALLOWED_HOSTS;
    else process.env.CUELO_ALLOWED_HOSTS = previous;
  }
});

test("rejectUntrustedJsonRequest answers 403 for untrusted and 415 for non-JSON requests", async () => {
  const { rejectUntrustedJsonRequest } = await loadSubject();
  const crossSite = rejectUntrustedJsonRequest(new Request("http://localhost:30141/api/settings", {
    method: "PATCH",
    headers: { host: "localhost:30141", origin: "https://attacker.example", "sec-fetch-site": "cross-site", "content-type": "application/json" },
  }));
  assert.equal(crossSite?.status, 403);
  const textPlain = rejectUntrustedJsonRequest(new Request("http://localhost:30141/api/settings", {
    method: "PATCH",
    headers: { host: "localhost:30141", "content-type": "text/plain" },
  }));
  assert.equal(textPlain?.status, 415);
  assert.deepEqual(await textPlain?.json(), { error: "Content-Type must be application/json" });
  assert.equal(rejectUntrustedJsonRequest(new Request("http://localhost:30141/api/settings", {
    method: "PATCH",
    headers: { host: "localhost:30141", "content-type": "application/json" },
  })), null);
});

test("readJsonObject returns null for malformed JSON and non-object bodies", async () => {
  const { readJsonObject } = await loadSubject();
  const body = (text) => new Request("http://localhost", { method: "POST", body: text });
  assert.equal(await readJsonObject(body("{")), null);
  assert.equal(await readJsonObject(body("[]")), null);
  assert.equal(await readJsonObject(body("null")), null);
  assert.equal(await readJsonObject(body("\"x\"")), null);
  assert.deepEqual(await readJsonObject(body("{\"a\":1}")), { a: 1 });
});
