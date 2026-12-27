import type { CueloReleaseInfo, CueloUpdateResponse } from "@/lib/api-types";
import { processGlobal } from "./process-globals";

export const CUELO_RELEASES_URL = "https://github.com/gim47656-ship-it/CUELO/releases";
export const CUELO_GITHUB_RELEASE_API_URL = "https://api.github.com/repos/gim47656-ship-it/CUELO/releases/latest";

const RELEASE_CACHE_SECONDS = 60 * 60;
const REQUEST_TIMEOUT_MS = 12_000;
const MAX_CHANGELOG_LENGTH = 40_000;

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[] | null;
}

interface GitHubReleasePayload {
  tag_name?: unknown;
  name?: unknown;
  body?: unknown;
  html_url?: unknown;
  published_at?: unknown;
}

interface UpdateStatusOptions {
  currentAppVersion?: string;
  fetcher?: Fetcher;
  /** A scheduled check must consult the upstream release, not a cached result. */
  fresh?: boolean;
  /** Display only: an installation must not select an expired target on error. */
  allowStale?: boolean;
}

function parseVersion(value: unknown): ParsedVersion | null {
  const normalized = String(value ?? "").trim().replace(/^[^0-9]*/, "");
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(normalized);
  if (!match) return null;

  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : null,
  };
}

/** The running build's own version string, normalised the same way release tags are. */
export function canonicalVersion(value: unknown): string | null {
  const parsed = parseVersion(value);
  if (!parsed) return null;
  const core = `${parsed.major}.${parsed.minor}.${parsed.patch}`;
  return parsed.prerelease ? `${core}-${parsed.prerelease.join(".")}` : core;
}

/** Compare SemVer-like values without throwing on malformed upstream data. */
export function compareVersions(left: unknown, right: unknown): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return 0;

  for (const key of ["major", "minor", "patch"] as const) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }

  if (!a.prerelease && !b.prerelease) return 0;
  if (!a.prerelease) return 1;
  if (!b.prerelease) return -1;

  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = a.prerelease[index];
    const rightPart = b.prerelease[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;

    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric && rightNumeric) {
      const leftNumber = Number(leftPart);
      const rightNumber = Number(rightPart);
      if (leftNumber !== rightNumber) return leftNumber > rightNumber ? 1 : -1;
      continue;
    }
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return leftPart > rightPart ? 1 : -1;
  }
  return 0;
}

export function isNewerVersion(latest: string | null, current: string | null): boolean {
  return Boolean(latest && current && compareVersions(latest, current) > 0);
}

function releaseFromPayload(payload: GitHubReleasePayload): CueloReleaseInfo {
  const version = canonicalVersion(payload.tag_name);
  if (!version) throw new Error("The CUELO release did not contain a valid version tag");

  const tagName = typeof payload.tag_name === "string" && payload.tag_name.trim()
    ? payload.tag_name.trim()
    : `v${version}`;
  const htmlUrl = typeof payload.html_url === "string" && payload.html_url.startsWith(`${CUELO_RELEASES_URL}/`)
    ? payload.html_url
    : `${CUELO_RELEASES_URL}/tag/${encodeURIComponent(tagName)}`;
  const body = typeof payload.body === "string" ? payload.body.slice(0, MAX_CHANGELOG_LENGTH) : "";

  return {
    version,
    tagName,
    name: typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : tagName,
    body,
    htmlUrl,
    publishedAt: typeof payload.published_at === "string" ? payload.published_at : null,
  };
}

/** Latest CUELO release, or null when the repository has not published one (HTTP 404). */
async function fetchLatestRelease(fetcher: Fetcher): Promise<CueloReleaseInfo | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetcher(CUELO_GITHUB_RELEASE_API_URL, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "cuelo-update-check",
      },
      signal: controller.signal,
      cache: "no-store",
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Update source returned HTTP ${response.status}`);
    return releaseFromPayload(await response.json());
  } finally {
    clearTimeout(timeout);
  }
}

interface ReleaseSnapshot {
  release: CueloReleaseInfo | null;
  checkedAt: number;
}

interface Source {
  last?: ReleaseSnapshot;
  pending?: Promise<ReleaseSnapshot>;
  retryAt?: number;
}

declare global {
  var __cueloReleaseRequests: WeakMap<Fetcher, Source> | undefined;
}

// Both the client handshake and web tabs use this source. Bun does not
// implement Next's fetch revalidation; share only verified release metadata,
// never the version comparison, request headers, or a consumed Response.
async function lookup(options: UpdateStatusOptions): Promise<ReleaseSnapshot> {
  const fetcher = options.fetcher ?? fetch;
  const sources = processGlobal("__cueloReleaseRequests", () => new WeakMap());
  const source: Source = sources.get(fetcher) ?? {};
  sources.set(fetcher, source);
  const now = Date.now();
  if (!options.fresh && source.last && (
    now < source.last.checkedAt + RELEASE_CACHE_SECONDS * 1000 ||
    (options.allowStale && now < (source.retryAt ?? 0))
  )) return source.last;

  // A forced check can overtake a regular lookup. The older response must
  // never undo the newer decision, even if it arrives last.
  const request = !options.fresh && source.pending || fetchLatestRelease(fetcher)
    .then(release => ({ release, checkedAt: Date.now() }));
  source.pending = request;
  try {
    const snapshot = await request;
    if (source.pending === request) {
      source.last = snapshot;
      source.retryAt = undefined;
    }
    return snapshot;
  } catch (error) {
    if (!options.fresh && options.allowStale && source.last) {
      if (source.pending === request) source.retryAt = Date.now() + 60_000;
      return source.last;
    }
    throw error;
  } finally {
    if (source.pending === request) source.pending = undefined;
  }
}

export async function getCueloUpdateStatus(options: UpdateStatusOptions = {}): Promise<CueloUpdateResponse> {
  const currentAppVersion = canonicalVersion(options.currentAppVersion ?? process.env.NEXT_PUBLIC_APP_VERSION) ?? "unknown";

  const { release, checkedAt } = await lookup(options);
  const latestRelease = release && { ...release };

  return {
    currentAppVersion,
    latestRelease,
    updateAvailable: isNewerVersion(latestRelease?.version ?? null, currentAppVersion),
    checkedAt: new Date(checkedAt).toISOString(),
  };
}