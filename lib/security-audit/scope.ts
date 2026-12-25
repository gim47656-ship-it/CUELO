import { lookup, resolveTxt } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { maskSensitive } from "./patterns";
import { AUDIT_MODES, AUTH_METHODS, type AuditMode, type AuthMethod, type SecurityScope } from "./types";

/**
 * The scope gate, ported from the web-security-audit skill's scope_check.py so the app does not depend on
 * a file in the user's profile. Every request of an audit goes through `ScopeGuard`.
 */

export class ScopeError extends Error {}

export const MAX_RATE = 20;
const MAX_TARGETS = 10;
const METADATA_HOSTS = new Set(["metadata.google.internal", "metadata"]);

const metadata = new BlockList();
metadata.addSubnet("169.254.0.0", 16, "ipv4");
metadata.addAddress("100.100.100.200", "ipv4");
metadata.addAddress("168.63.129.16", "ipv4");
metadata.addSubnet("fe80::", 10, "ipv6");
metadata.addAddress("fd00:ec2::254", "ipv6");

const privateNet = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) privateNet.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 127], ["fc00::", 7], ["ff00::", 8]] as const) privateNet.addSubnet(net, bits, "ipv6");

/** An IPv4 address carried inside IPv6 (mapped, compatible or NAT64) as plain IPv4. */
function embeddedIpv4(address: string): string {
  if (isIP(address) !== 6) return address;
  const canonical = new URL(`http://[${address.split("%")[0]}]`).hostname.slice(1, -1);
  const match = /^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
  if (!match) return canonical;
  const high = Number.parseInt(match[1], 16);
  const low = Number.parseInt(match[2], 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

export function classifyAddress(address: string): "metadata" | "private" | "public" {
  const plain = embeddedIpv4(address);
  const family = isIP(plain) === 6 ? "ipv6" : "ipv4";
  if (metadata.check(plain, family)) return "metadata";
  return privateNet.check(plain, family) ? "private" : "public";
}

export function parseTarget(value: string): URL {
  let url: URL;
  try {
    url = new URL(value.includes("://") ? value : `https://${value}`);
  } catch {
    throw new ScopeError(`주소를 읽을 수 없습니다: ${value}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new ScopeError(`http 또는 https 주소만 점검할 수 있습니다: ${value}`);
  if (url.username || url.password) throw new ScopeError("주소에 아이디나 비밀번호를 넣을 수 없습니다.");
  url.hash = "";
  return url;
}

export function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
}

const portOf = (url: URL) => url.port || (url.protocol === "https:" ? "443" : "80");

/** Same host and port; the default http and https ports of one host count as one site. */
function sameSite(a: URL, b: URL): boolean {
  return hostOf(a) === hostOf(b) && (portOf(a) === portOf(b) || (!a.port && !b.port));
}

function decodedPath(url: URL): string {
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return url.pathname; // A malformed escape is compared as written.
  }
}

const comparablePath = (url: URL) => decodedPath(url).replace(/\/{2,}/g, "/").replace(/\/+$/, "");

/** An escaped separator can hide `..`, and servers disagree on which folder that is, so it is never in scope. */
const isAmbiguous = (url: URL) => /\\|(?:^|\/)\.{1,2}(?:\/|$)/.test(decodedPath(url));

/** The part of a site a target names: everything under its folder, or under the folder a page file is in. */
export function baseOf(target: URL): string {
  const { origin, pathname } = target;
  if (/\/[^/]+\.(?:html?|php|jsp|aspx?|cgi)$/i.test(pathname)) return `${origin}${pathname.slice(0, pathname.lastIndexOf("/") + 1)}`;
  return `${origin}${pathname.replace(/\/+$/, "")}/`;
}

function isUnder(url: URL, entry: URL, ignoreCase = false): boolean {
  const [here, prefix] = [url, entry].map((item) => (ignoreCase ? comparablePath(item).toLowerCase() : comparablePath(item)));
  return sameSite(url, entry) && (here === prefix || here.startsWith(`${prefix}/`));
}

/** Some servers ignore case, so an exclusion does too. */
const isExcluded = (url: URL, excluded: readonly URL[]) => excluded.some((entry) => isUnder(url, entry, true));

const strings = (value: unknown, name: string): string[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new ScopeError(`${name}은(는) 글자 목록이어야 합니다.`);
  return [...new Set((value as string[]).map((item) => item.trim()).filter(Boolean))];
};

/** Validate the file's shape and rules that need no network. Throws `ScopeError`. */
export function parseScope(value: unknown): SecurityScope {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ScopeError("점검 범위 파일이 JSON 객체가 아닙니다.");
  const raw = value as Record<string, unknown>;
  const auth = (raw.authorization ?? {}) as Record<string, unknown>;
  if (!AUTH_METHODS.includes(auth.method as AuthMethod)) throw new ScopeError("소유 확인 방법을 골라야 합니다.");
  const proof = typeof auth.proof === "string" ? auth.proof.trim() : "";
  if (!/^cuelo-verify=[A-Za-z0-9._-]{8,}$/.test(proof) || proof.includes("REPLACE_WITH")) throw new ScopeError("소유 확인 값은 cuelo-verify=로 시작하는 고유한 값이어야 합니다.");
  const mode = raw.mode ?? "safe";
  if (!AUDIT_MODES.includes(mode as AuditMode)) throw new ScopeError("점검 모드는 passive, safe, active 중 하나여야 합니다.");
  const rate = raw.rate_limit_rps ?? 2;
  if (typeof rate !== "number" || !(rate > 0 && rate <= MAX_RATE)) throw new ScopeError(`초당 요청 수는 0보다 크고 ${MAX_RATE} 이하여야 합니다.`);
  const targets = strings(raw.targets, "점검 대상");
  if (!targets.length) throw new ScopeError("점검할 주소를 하나 이상 넣어야 합니다.");
  if (targets.length > MAX_TARGETS) throw new ScopeError(`점검 대상은 ${MAX_TARGETS}개까지 넣을 수 있습니다.`);
  const outOfScope = strings(raw.out_of_scope, "제외 주소");
  const excluded = outOfScope.map(parseTarget);
  const piiPaths = strings(raw.pii_paths, "개인정보 확인 경로");
  for (const value of [...targets, ...outOfScope, ...piiPaths]) {
    // This file and every report keep these addresses as written.
    if (/[?#]/.test(value)) throw new ScopeError("주소에서 ? 또는 # 뒤의 값을 빼 주세요. 토큰이나 개인정보가 파일에 남을 수 있습니다.");
    let decoded = value;
    try {
      decoded = decodeURIComponent(value);
    } catch {
      // Checked as written.
    }
    if (maskSensitive(decoded) !== decoded) throw new ScopeError("주소에 전화번호, 이메일, 비밀키 같은 값이 들어 있습니다. 그 값이 없는 상위 경로를 적어 주세요.");
  }
  for (const target of targets) {
    const url = parseTarget(target);
    if (METADATA_HOSTS.has(hostOf(url)) || (isIP(hostOf(url)) && classifyAddress(hostOf(url)) === "metadata")) {
      throw new ScopeError(`클라우드 메타데이터 주소는 점검할 수 없습니다: ${target}`);
    }
    if (isExcluded(url, excluded)) throw new ScopeError(`점검 대상이 제외 주소에 들어 있습니다: ${target}`);
  }
  if (piiPaths.length > 50 || piiPaths.some((path) => !/^\/(?!\/)[^?#]*$/.test(path))) {
    throw new ScopeError("개인정보 확인 경로는 /로 시작하고 ? 뒤의 값이 없어야 하며, 50개까지 넣을 수 있습니다.");
  }
  return {
    project: typeof raw.project === "string" ? raw.project : "",
    owner: typeof raw.owner === "string" ? raw.owner : "",
    authorization: {
      method: auth.method as AuthMethod,
      proof,
      verified_at: typeof auth.verified_at === "string" && auth.verified_at ? auth.verified_at : null,
    },
    mode: mode as AuditMode,
    targets,
    include_subdomains: raw.include_subdomains === true,
    out_of_scope: outOfScope,
    allowed_checks: strings(raw.allowed_checks, "점검 항목"),
    rate_limit_rps: rate,
    allow_private: raw.allow_private === true,
    pii_paths: piiPaths,
  };
}

const OWNERSHIP_PATH = "/.well-known/cuelo-verify.txt";

export class ScopeGuard {
  readonly targets: URL[];
  /** The folder each target covers, ending in a slash. */
  readonly bases: string[];
  private readonly areas: URL[];
  private readonly excluded: URL[];
  private readonly addresses = new Map<string, Promise<string>>();

  constructor(readonly scope: SecurityScope) {
    this.targets = scope.targets.map(parseTarget);
    this.bases = [...new Set(this.targets.map(baseOf))];
    this.areas = this.bases.map((base) => new URL(base));
    this.excluded = scope.out_of_scope.map(parseTarget);
  }

  contains(url: URL): boolean {
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (isAmbiguous(url) || isExcluded(url, this.excluded)) return false;
    if (this.areas.some((area) => isUnder(url, area))) return true;
    // The proof file sits at the root of the site even when only a folder of it is audited.
    return this.scope.authorization.method === "well_known" && url.pathname === OWNERSHIP_PATH
      && this.targets.some((target) => sameSite(target, url));
  }

  /**
   * The one address this audit talks to for a host. Resolved once and connected to directly, so a DNS
   * answer that changes mid-audit cannot move requests to another machine.
   */
  address(url: URL): Promise<string> {
    if (!this.contains(url)) return Promise.reject(new ScopeError(`점검 범위 밖 주소입니다: ${url.origin}${url.pathname}`));
    const host = hostOf(url);
    let pinned = this.addresses.get(host);
    if (!pinned) {
      pinned = this.resolve(host);
      this.addresses.set(host, pinned);
    }
    return pinned;
  }

  private async resolve(host: string): Promise<string> {
    let answers: string[];
    try {
      answers = isIP(host) ? [host] : (await lookup(host, { all: true })).map((answer) => answer.address);
    } catch {
      throw new ScopeError(`도메인의 IP 주소를 찾지 못했습니다: ${host}`);
    }
    if (!answers.length) throw new ScopeError(`도메인의 IP 주소를 찾지 못했습니다: ${host}`);
    const kinds = answers.map(classifyAddress);
    if (METADATA_HOSTS.has(host) || kinds.includes("metadata")) throw new ScopeError(`클라우드 메타데이터 주소는 점검할 수 없습니다: ${host}`);
    if (!this.scope.allow_private && kinds.includes("private")) {
      throw new ScopeError(`${host}은(는) 내부망 주소입니다. 내 개발 서버라면 「내부망 주소 허용」을 켜 주세요.`);
    }
    // A dev server on "localhost" usually listens on IPv4 only.
    return answers.find((answer) => isIP(answer) === 4) ?? answers[0];
  }

  async isPrivate(url: URL): Promise<boolean> {
    return classifyAddress(await this.address(url)) === "private";
  }

  /** Prove ownership of every target host. `readProof` fetches the well-known file through the guard. */
  async verifyOwnership(readProof: (url: URL) => Promise<string>): Promise<void> {
    const { method, proof, verified_at: verifiedAt } = this.scope.authorization;
    const sites = new Map(this.targets.map((target) => [target.origin, target]));
    for (const target of sites.values()) {
      const host = hostOf(target);
      const address = await this.address(target);
      if (method === "manual") {
        if (!verifiedAt) throw new ScopeError("소유한 사이트인지 직접 확인하고 저장해야 합니다.");
      } else if (method === "local_workspace") {
        // Only this computer: another machine on the network may belong to someone else.
        if (!/^127\./.test(address) && address !== "::1") throw new ScopeError(`「이 PC의 개발 서버」는 localhost에만 쓸 수 있습니다. 다른 확인 방법을 골라 주세요: ${host}`);
      } else if (method === "dns_txt") {
        const records = await resolveTxt(host).catch(() => [] as string[][]);
        if (!records.some((parts) => parts.join("").trim() === proof)) throw new ScopeError(`${host}의 DNS TXT 레코드에서 확인 값을 찾지 못했습니다.`);
      } else {
        const url = new URL(OWNERSHIP_PATH, target.origin);
        const text = await readProof(url).catch((error: unknown) => {
          throw new ScopeError(`소유 확인 파일을 읽지 못했습니다: ${url.href} (${error instanceof Error ? error.message : String(error)})`);
        });
        if (!text.split(/\r?\n/).some((line) => line.trim() === proof)) throw new ScopeError(`소유 확인 파일에 확인 값이 없습니다: ${url.href}`);
      }
    }
  }
}
