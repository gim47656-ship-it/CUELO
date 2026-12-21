import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertOutboundUrl,
  createPinnedFetch,
  isAddressAllowed,
  OutboundBlockedError,
  safeOutboundFetch,
  type HostLookup,
} from "./outbound-http";

type Seen = { path: string; host: string | null; authorization: string | null; custom: string | null; body: string };

function fixtureServer(handler: (req: Request, seen: Seen[]) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const entry = {
        path: new URL(req.url).pathname,
        host: req.headers.get("host"),
        authorization: req.headers.get("authorization"),
        custom: req.headers.get("x-secret"),
        body: await req.text(),
      };
      seen.push(entry);
      return handler(req, seen);
    },
  });
  return { server, seen, origin: `http://127.0.0.1:${server.port}` };
}

// Every name resolves to loopback, so a passing request proves the connection
// went to the vetted address rather than through the system resolver.
const toLoopback: HostLookup = async () => ["127.0.0.1"];

describe("address policy", () => {
  test.each([
    ["169.254.169.254", false, false],
    ["fd00:ec2::254", false, false],
    ["fd20:ce::254", false, false],
    ["100::1", false, false],
    ["2001:2::1", true, false],
    ["3fff::1", true, false],
    ["::ffff:169.254.169.254", false, false],
    ["::ffff:a9fe:a9fe", false, false],
    ["64:ff9b::a9fe:a9fe", false, false],
    ["fe80::1", false, false],
    ["100.100.100.200", false, false],
    ["0.0.0.0", false, false],
    ["::", false, false],
    ["224.0.0.1", false, false],
    ["127.0.0.1", true, false],
    ["::1", true, false],
    ["::ffff:127.0.0.1", true, false],
    ["10.1.2.3", true, false],
    ["172.20.0.5", true, false],
    ["192.168.0.10", true, false],
    ["100.64.0.1", true, false],
    ["fc00::1", true, false],
    ["8.8.8.8", true, true],
    ["::ffff:8.8.8.8", true, true],
    ["2606:4700:4700::1111", true, true],
  ])("%s allow-private=%p public-only=%p", (address, allowPrivate, publicOnly) => {
    expect(isAddressAllowed(address, "allow-private")).toBe(allowPrivate);
    expect(isAddressAllowed(address, "public-only")).toBe(publicOnly);
  });

  test("resolved addresses, metadata names, schemes and userinfo are all checked", async () => {
    const mixed: HostLookup = async () => ["8.8.8.8", "169.254.169.254"];
    await expect(assertOutboundUrl(new URL("https://rebind.test/"), "public-only", { lookup: mixed })).rejects.toThrow(OutboundBlockedError);
    await expect(assertOutboundUrl(new URL("http://metadata.google.internal/"), "allow-private", { lookup: toLoopback })).rejects.toThrow("Blocked host");
    await expect(assertOutboundUrl(new URL("http://[fd00:ec2::254]/"), "allow-private")).rejects.toThrow(OutboundBlockedError);
    await expect(assertOutboundUrl(new URL("file:///etc/passwd"), "allow-private")).rejects.toThrow(OutboundBlockedError);
    await expect(assertOutboundUrl(new URL("http://a.test/"), "public-only", { httpsOnly: true, lookup: async () => ["8.8.8.8"] })).rejects.toThrow("only https");
    await expect(assertOutboundUrl(new URL("http://u:p@a.test/"), "allow-private", { lookup: toLoopback })).rejects.toThrow("credentials");
    await expect(assertOutboundUrl(new URL("http://lan.test/"), "public-only", { lookup: toLoopback })).rejects.toThrow("public-only");
    expect(await assertOutboundUrl(new URL("http://lan.test/"), "allow-private", { lookup: toLoopback })).toEqual(["127.0.0.1"]);
  });
});

describe("safeOutboundFetch", () => {
  test("a stalled DNS lookup still honours the abort signal", async () => {
    const started = Date.now();
    const stalled: HostLookup = () => new Promise(() => {});
    await expect(safeOutboundFetch("http://stalled.test/", { policy: "allow-private", lookup: stalled, signal: AbortSignal.timeout(20) }))
      .rejects.toMatchObject({ name: "TimeoutError" });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("an already-aborted signal never starts the DNS lookup", async () => {
    let started = false;
    const failing: HostLookup = async () => {
      started = true;
      throw new Error("DNS failed");
    };
    await expect(assertOutboundUrl(new URL("https://x.test/"), "public-only", { signal: AbortSignal.abort(), lookup: failing }))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(started).toBe(false);
  });

  test("connects to the vetted address and keeps the original Host", async () => {
    const { server, seen } = fixtureServer(() => Response.json({ ok: true }));
    try {
      const response = await safeOutboundFetch(`http://models.lan.test:${server.port}/v1/models`, { policy: "allow-private", lookup: toLoopback });
      expect(await response.json()).toEqual({ ok: true });
      expect(seen[0]).toMatchObject({ path: "/v1/models", host: `models.lan.test:${server.port}` });
    } finally {
      server.stop(true);
    }
  });

  test("follows an in-scope same-origin redirect with headers and refuses one outside the scope", async () => {
    const { server, seen, origin } = fixtureServer((req) => {
      const path = new URL(req.url).pathname;
      if (path === "/v1/models") return Response.redirect(`${origin}/v1/models/all`, 302);
      if (path === "/v1/escape") return Response.redirect(`${origin}/admin`, 302);
      return Response.json({ path });
    });
    try {
      const scope = new URL(`${origin}/v1`);
      const response = await safeOutboundFetch(`${origin}/v1/models`, { policy: "allow-private", scope, headers: { Authorization: "Bearer k" } });
      expect(await response.json()).toEqual({ path: "/v1/models/all" });
      expect(seen.map((entry) => entry.authorization)).toEqual(["Bearer k", "Bearer k"]);
      await expect(safeOutboundFetch(`${origin}/v1/escape`, { policy: "allow-private", scope })).rejects.toThrow("outside");
      expect(seen.some((entry) => entry.path === "/admin")).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("refuses cross-origin redirects by default and strips every header when asked to follow", async () => {
    const other = fixtureServer(() => Response.json({ landed: true }));
    const first = fixtureServer(() => Response.redirect(`${other.origin}/elsewhere`, 307));
    try {
      const headers = { Authorization: "Bearer k", "X-Secret": "s" };
      await expect(safeOutboundFetch(`${first.origin}/a`, { policy: "allow-private", headers })).rejects.toThrow("cross-origin redirect");
      expect(other.seen).toHaveLength(0);
      const followed = await safeOutboundFetch(`${first.origin}/a`, { policy: "allow-private", headers, crossOriginRedirect: "strip-headers" });
      expect(await followed.json()).toEqual({ landed: true });
      expect(other.seen[0]).toMatchObject({ authorization: null, custom: null });
    } finally {
      first.server.stop(true);
      other.server.stop(true);
    }
  });

  test("re-vets every redirect hop and bounds the chain", async () => {
    const { server, origin } = fixtureServer((req) => {
      const path = new URL(req.url).pathname;
      if (path === "/meta") return Response.redirect("http://169.254.169.254/latest/meta-data/", 302);
      return Response.redirect(`${origin}${path}x`, 302);
    });
    try {
      await expect(safeOutboundFetch(`${origin}/meta`, { policy: "allow-private", crossOriginRedirect: "strip-headers" })).rejects.toThrow("169.254.169.254");
      await expect(safeOutboundFetch(`${origin}/loop`, { policy: "allow-private", maxRedirects: 2 })).rejects.toThrow("Too many redirects");
      await expect(safeOutboundFetch(`${origin}/x`, { policy: "public-only" })).rejects.toThrow("public-only");
    } finally {
      server.stop(true);
    }
  });
});

describe("createPinnedFetch", () => {
  test("sends in-scope requests with body, refuses other destinations and any redirect", async () => {
    const { server, seen, origin } = fixtureServer((req) => {
      if (new URL(req.url).pathname.endsWith("/redirect")) return Response.redirect("http://127.0.0.2:9/steal", 307);
      return Response.json({ ok: true });
    });
    try {
      const pinned = createPinnedFetch({ policy: "allow-private", scope: new URL(`${origin}/v1`) });
      const response = await pinned(`${origin}/v1/chat/completions`, { method: "POST", headers: { Authorization: "Bearer k" }, body: "{\"a\":1}" });
      expect(response.status).toBe(200);
      expect(seen[0]).toMatchObject({ path: "/v1/chat/completions", authorization: "Bearer k", body: "{\"a\":1}" });
      await expect(pinned(`${origin}/v1/redirect`, { method: "POST", body: "secret" })).rejects.toThrow("Blocked redirect");
      await expect(pinned(`${origin}/other`, { method: "POST" })).rejects.toThrow("outside");
      await expect(pinned("http://169.254.169.254/v1/x")).rejects.toThrow("outside");
      expect(pinned.calls).toBe(2);
    } finally {
      server.stop(true);
    }
  });

  describe("https", () => {
    const dir = mkdtempSync(join(tmpdir(), "cuelo-outbound-tls-"));
    let cert = "";
    let key = "";
    beforeAll(() => {
      const made = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
        "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem"), "-days", "1", "-subj", "/CN=pin.test", "-addext", "subjectAltName=DNS:pin.test"]);
      expect(made.exitCode).toBe(0);
      cert = readFileSync(join(dir, "c.pem"), "utf8");
      key = readFileSync(join(dir, "k.pem"), "utf8");
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    test("pins the address while verifying the certificate against the original host", async () => {
      const server = Bun.serve({ hostname: "127.0.0.1", port: 0, tls: { cert, key }, fetch: (req) => new Response(req.headers.get("host")) });
      try {
        const pinned = createPinnedFetch({ policy: "allow-private", scope: new URL(`https://pin.test:${server.port}/`), lookup: toLoopback });
        const response = await pinned(`https://pin.test:${server.port}/x`, { tls: { ca: cert } } as RequestInit);
        expect(await response.text()).toBe(`pin.test:${server.port}`);
        const wrongName = createPinnedFetch({ policy: "allow-private", scope: new URL(`https://evil.test:${server.port}/`), lookup: toLoopback });
        await expect(wrongName(`https://evil.test:${server.port}/x`, { tls: { ca: cert } } as RequestInit)).rejects.toThrow();
      } finally {
        server.stop(true);
      }
    });
  });
});
