import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { checkServerIdentity } from "node:tls";

/**
 * Outbound HTTP to user-supplied URLs.
 *
 * Every hop resolves the host, rejects blocked address ranges, and then
 * connects to the vetted address itself (TLS still verifies the original host
 * name), so a DNS answer that changes between the check and the connection
 * cannot redirect the request. Redirects are handled here, never by `fetch`.
 *
 * - `allow-private`: loopback and LAN stay reachable (local Ollama, LM Studio).
 * - `public-only`: only public unicast addresses.
 * Both always refuse link-local, cloud metadata, multicast and unspecified.
 */
export type OutboundPolicy = "public-only" | "allow-private";

export type HostLookup = (hostname: string) => Promise<string[]>;

export class OutboundBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OutboundBlockedError";
  }
}

const METADATA_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);

type AddressClass = "public" | "private" | "blocked";

function ipv4Octets(address: string): number[] | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return octets.every((octet) => octet >= 0 && octet <= 255) ? octets : null;
}

function classifyIpv4(octets: number[]): AddressClass {
  const [a, b, c, d] = octets;
  if (a === 0 || a >= 224) return "blocked"; // unspecified, multicast, reserved, broadcast
  if (a === 169 && b === 254) return "blocked"; // link-local incl. 169.254.169.254
  if (a === 100 && b === 100 && c === 100 && d === 200) return "blocked"; // Alibaba metadata
  if (a === 192 && b === 0 && c === 0 && (d === 170 || d === 171 || d === 192)) return "blocked";
  if (a === 127 || a === 10) return "private";
  if (a === 172 && b >= 16 && b <= 31) return "private";
  if (a === 192 && b === 168) return "private";
  if (a === 100 && b >= 64 && b <= 127) return "private"; // CGNAT
  if (a === 198 && (b === 18 || b === 19)) return "private";
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return "private";
  if ((a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113)) return "private";
  return "public";
}

/** Eight 16-bit groups, or null when the text is not an IPv6 address. */
function ipv6Groups(address: string): number[] | null {
  let text = address.toLowerCase();
  const zone = text.indexOf("%");
  if (zone >= 0) text = text.slice(0, zone);
  const tail: number[] = [];
  const lastColon = text.lastIndexOf(":");
  if (text.includes(".", lastColon)) {
    const octets = ipv4Octets(text.slice(lastColon + 1));
    if (!octets) return null;
    tail.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
    // Keep the separator before the dotted tail only when it is part of "::".
    text = text.slice(0, lastColon + 1);
    if (!text.endsWith("::")) text = text.slice(0, -1);
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part ? part.split(":") : []).map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - rest.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [...head, ...new Array(halves.length === 2 ? missing : 0).fill(0), ...rest, ...tail];
  return groups.length === 8 && groups.every((group) => Number.isInteger(group)) ? groups : null;
}

function embeddedIpv4(groups: number[]): number[] {
  return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff];
}

function classifyIpv6(groups: number[]): AddressClass {
  const zeroPrefix = (count: number) => groups.slice(0, count).every((group) => group === 0);
  if (zeroPrefix(8)) return "blocked"; // ::
  if (zeroPrefix(7) && groups[7] === 1) return "private"; // ::1
  // IPv4-mapped, IPv4-compatible and NAT64 forms reach the embedded IPv4 address.
  if (zeroPrefix(5) && (groups[5] === 0xffff || groups[5] === 0)) return classifyIpv4(embeddedIpv4(groups));
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) {
    return classifyIpv4(embeddedIpv4(groups));
  }
  if (groups[0] === 0x2002) return classifyIpv4([groups[1] >> 8, groups[1] & 0xff, groups[2] >> 8, groups[2] & 0xff]);
  if (groups[0] >= 0xff00) return "blocked"; // multicast
  if ((groups[0] & 0xffc0) === 0xfe80) return "blocked"; // link-local
  if (groups[0] === 0xfd00 && groups[1] === 0x0ec2) return "blocked"; // AWS metadata fd00:ec2::254 and its /32
  if (groups[0] === 0xfd20 && groups[1] === 0x00ce) return "blocked"; // Google Cloud metadata fd20:ce::254 and its /32
  if ((groups[0] & 0xfe00) === 0xfc00 || (groups[0] & 0xffc0) === 0xfec0) return "private"; // ULA, site-local
  // Only 2000::/3 is global unicast; the rest (discard 100::/64, reserved) has no public destination.
  if ((groups[0] & 0xe000) !== 0x2000) return "blocked";
  if (groups[0] === 0x2001 && groups[1] < 0x0200) return "private"; // 2001::/23 protocol assignments (Teredo, benchmarking)
  if (groups[0] === 0x2001 && groups[1] === 0x0db8) return "private"; // documentation
  if ((groups[0] & 0xfff0) === 0x3ff0) return "private"; // documentation 3fff::/20
  return "public";
}

function classifyAddress(address: string): AddressClass {
  const version = isIP(address.split("%")[0]);
  if (version === 4) {
    const octets = ipv4Octets(address);
    return octets ? classifyIpv4(octets) : "blocked";
  }
  if (version === 6) {
    const groups = ipv6Groups(address);
    return groups ? classifyIpv6(groups) : "blocked";
  }
  return "blocked";
}

/** Whether `policy` lets a connection reach `address` (an IP literal). */
export function isAddressAllowed(address: string, policy: OutboundPolicy): boolean {
  const kind = classifyAddress(address);
  return kind === "public" || (kind === "private" && policy === "allow-private");
}

const defaultLookup: HostLookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

function bareHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

/** Run `start`, rejecting as soon as `signal` aborts (DNS lookups take no signal of their own). */
function untilAborted<T>(start: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return start();
  // Check before starting, so an already-aborted call never leaves a lookup without a handler.
  signal.throwIfAborted();
  const promise = start();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Check one URL against `policy` and return the vetted addresses (resolved
 * through DNS unless the host is an IP literal). Every resolved address must
 * pass; a host that answers with one public and one blocked address is refused.
 */
export async function assertOutboundUrl(
  url: URL,
  policy: OutboundPolicy,
  options: { httpsOnly?: boolean; lookup?: HostLookup; signal?: AbortSignal } = {},
): Promise<string[]> {
  if (url.protocol !== "https:" && (options.httpsOnly || url.protocol !== "http:")) {
    throw new OutboundBlockedError(`Blocked ${url.protocol} URL: only ${options.httpsOnly ? "https" : "http and https"} are allowed`);
  }
  if (url.username || url.password) throw new OutboundBlockedError("Blocked URL with embedded credentials");
  const hostname = bareHostname(url);
  if (!hostname || METADATA_HOSTNAMES.has(hostname)) throw new OutboundBlockedError(`Blocked host ${url.host}`);
  const addresses = isIP(hostname)
    ? [hostname]
    : await untilAborted(() => (options.lookup ?? defaultLookup)(hostname), options.signal);
  if (addresses.length === 0) throw new OutboundBlockedError(`Host ${url.host} did not resolve`);
  for (const address of addresses) {
    if (!isAddressAllowed(address, policy)) {
      throw new OutboundBlockedError(`Blocked ${url.host}: ${address} is not reachable under the ${policy} policy`);
    }
  }
  return addresses;
}

type TlsInit = { ca?: unknown; [key: string]: unknown };
type BunRequestInit = RequestInit & { tls?: TlsInit; proxy?: unknown; duplex?: "half" };

/** Send one request to the vetted `address` while keeping the original host for Host, SNI and certificate checks. */
async function sendPinned(url: URL, address: string, init: BunRequestInit): Promise<Response> {
  const hostname = bareHostname(url);
  const { tls: callerTls, ...rest } = init;
  // A proxy would connect to the host by name again, undoing the pin.
  delete rest.proxy;
  const target = new URL(url);
  const headers = new Headers(rest.headers);
  const pinned = !isIP(hostname);
  // A caller-supplied Host never selects the virtual host; it is always the vetted URL's.
  headers.set("Host", url.host);
  if (pinned) target.hostname = isIP(address) === 6 ? `[${address}]` : address;
  const tls: TlsInit | undefined = url.protocol === "https:"
    ? {
        ...(callerTls?.ca !== undefined ? { ca: callerTls.ca } : {}),
        ...(pinned
          ? {
              serverName: hostname,
              checkServerIdentity: (_host: string, cert: Parameters<typeof checkServerIdentity>[1]) => checkServerIdentity(hostname, cert),
            }
          : {}),
      }
    : undefined;
  return fetch(target, { ...rest, headers, redirect: "manual", ...(tls ? { tls } : {}) } as RequestInit);
}

function isRedirect(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

/** Whether `url` stays inside `scope`: same origin and under its path. */
export function isWithinScope(url: URL, scope: URL): boolean {
  if (url.origin !== scope.origin) return false;
  const base = scope.pathname.replace(/\/+$/, "");
  return url.pathname === base || url.pathname.startsWith(`${base}/`) || base === "";
}

export interface SafeOutboundFetchOptions {
  policy: OutboundPolicy;
  headers?: HeadersInit;
  signal?: AbortSignal;
  /** Redirect hops to follow (default 3). Every hop is re-vetted. */
  maxRedirects?: number;
  httpsOnly?: boolean;
  /**
   * `reject` (default) refuses a redirect to another origin. `strip-headers`
   * follows it without any caller header, for credential-free fetches.
   */
  crossOriginRedirect?: "reject" | "strip-headers";
  /** When set, every hop (including redirects) must stay inside this URL's origin and path. */
  scope?: URL;
  lookup?: HostLookup;
}

/**
 * GET `url` under `options.policy`. The returned Response streams the final
 * hop's body; callers apply their own size limits. Its `url` reflects the
 * pinned address, so use the request URL for display.
 */
export async function safeOutboundFetch(url: string | URL, options: SafeOutboundFetchOptions): Promise<Response> {
  let current = new URL(url);
  let headers: HeadersInit | undefined = options.headers;
  const maxRedirects = options.maxRedirects ?? 3;
  for (let hop = 0; ; hop++) {
    if (options.scope && !isWithinScope(current, options.scope)) {
      throw new OutboundBlockedError(`Blocked request outside ${options.scope.origin}${options.scope.pathname}`);
    }
    const [address] = await assertOutboundUrl(current, options.policy, options);
    options.signal?.throwIfAborted();
    const response = await sendPinned(current, address, { method: "GET", headers, signal: options.signal, cache: "no-store" });
    if (!isRedirect(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (!location) throw new OutboundBlockedError(`Redirect ${response.status} without a Location header`);
    if (hop >= maxRedirects) throw new OutboundBlockedError(`Too many redirects (more than ${maxRedirects})`);
    const next = new URL(location, current);
    if (next.origin !== current.origin) {
      if ((options.crossOriginRedirect ?? "reject") === "reject") {
        throw new OutboundBlockedError(`Blocked cross-origin redirect to ${next.origin}`);
      }
      headers = undefined;
    }
    current = next;
  }
}

export type PinnedFetch = ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) & {
  /** Requests this fetch has sent. */
  readonly calls: number;
};

/**
 * A `fetch` for SDK clients bound to one base URL: each request must stay
 * inside `scope`, is vetted and pinned like {@link safeOutboundFetch}, and a
 * redirect response is refused rather than replayed (it could carry the
 * request's credentials and body elsewhere). SDKs retry a thrown fetch error
 * like a network failure, so `onBlocked` lets the caller abort the whole call.
 */
export function createPinnedFetch(options: {
  policy: OutboundPolicy;
  scope: URL;
  lookup?: HostLookup;
  onBlocked?: (error: OutboundBlockedError) => void;
}): PinnedFetch {
  let calls = 0;
  const send = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const extra = (init ?? {}) as BunRequestInit;
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!isWithinScope(url, options.scope)) {
      throw new OutboundBlockedError(`Blocked request outside ${options.scope.origin}${options.scope.pathname}`);
    }
    const [address] = await assertOutboundUrl(url, options.policy, { ...options, signal: request.signal });
    request.signal.throwIfAborted();
    calls++;
    const response = await sendPinned(url, address, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal: request.signal,
      tls: extra.tls,
      ...(request.body ? { duplex: "half" as const } : {}),
    });
    if (isRedirect(response.status)) {
      await response.body?.cancel();
      throw new OutboundBlockedError(`Blocked redirect (${response.status}) from ${url.origin}${url.pathname}`);
    }
    return response;
  };
  const pinnedFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    try {
      return await send(input, init);
    } catch (error) {
      if (error instanceof OutboundBlockedError) options.onBlocked?.(error);
      throw error;
    }
  };
  Object.defineProperty(pinnedFetch, "calls", { get: () => calls });
  return pinnedFetch as PinnedFetch;
}
