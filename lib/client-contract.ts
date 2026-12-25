import { homedir, hostname } from "node:os";
import { canonicalVersion, getCueloUpdateStatus, isNewerVersion } from "./omp-updates";
import { processGlobal } from "./process-globals";
import type { DevicePlatform } from "./device-auth";
import { getUpdateMutationBlock, type UpdateMaintenancePhase } from "./update-maintenance";

/**
 * What the desktop and Android clients rely on. They ship on their own schedule and talk to servers of
 * different versions, so within one protocol version these shapes only grow: add optional fields or a new
 * capability. Removing or retyping a field needs a higher `PROTOCOL_VERSION`. `client-contract.test.ts` pins them.
 */
export const PROTOCOL_VERSION = 1;
/** The oldest client protocol this server still answers. */
export const MIN_CLIENT_PROTOCOL = 1;
export const CAPABILITIES = ["device-auth", "pair-qr", "inbox-v1", "global-sse-v1", "video-stream", "worktrees", "fcm-wake-v1", "security-audit-v1", "company-mode-v1", "account-logout-v1"] as const;

export interface ClientContract {
  protocolVersion: number;
  minClientProtocol: number;
  serverVersion: string;
  /** The same embedded OMP version shown by the web wordmark, not the latest release. */
  coreVersion: string;
  capabilities: readonly string[];
  update: {
    currentVersion: string;
    /** Absent until the first release lookup finishes, and when no release is published. */
    latestRelease?: { version: string; htmlUrl: string; publishedAt: string | null };
    updateAvailable?: boolean;
    /** Set only while an update is being installed. */
    phase?: UpdateMaintenancePhase;
  };
}

export interface HostInfo {
  hostname: string;
  version: string;
  platform: string;
  homeDir: string;
}

export interface MaintenanceState {
  active: boolean;
  /** `RESTARTING` is the last frame before the server closes its streams. */
  phase: UpdateMaintenancePhase | "RESTARTING" | null;
  /** Reserved: the update receipt does not name the version it installs. */
  targetVersion?: string;
  ts: number;
}

/** Times are epoch milliseconds. */
export interface PairingCodeResponse { code: string; expiresAt: number; hostHint: string; version: string }
export interface PairingRedeemResponse {
  deviceId: string;
  token: string;
  deviceName: string;
  platform: DevicePlatform;
  hostHint: string;
  version: string;
}

type LatestRelease = NonNullable<ClientContract["update"]["latestRelease"]>;

declare global {
  var __cueloContractRelease: { latest: LatestRelease | null; refreshAt: number } | undefined;
}

const RELEASE_REFRESH_MS = 60 * 60_000;
const RELEASE_RETRY_MS = 5 * 60_000;

export function serverVersion(): string {
  return canonicalVersion(process.env.NEXT_PUBLIC_APP_VERSION) ?? "unknown";
}

export function hostInfo(): HostInfo {
  return { hostname: hostname(), version: serverVersion(), platform: process.platform, homeDir: homedir() };
}

/** The last known release. A due lookup runs in the background, so no client waits on GitHub. */
function latestRelease(): LatestRelease | null {
  const cache = processGlobal("__cueloContractRelease", () => ({ latest: null, refreshAt: 0 }));
  const now = Date.now();
  if (now >= cache.refreshAt) {
    cache.refreshAt = now + RELEASE_RETRY_MS;
    void getCueloUpdateStatus().then(({ latestRelease: found }) => {
      cache.latest = found && { version: found.version, htmlUrl: found.htmlUrl, publishedAt: found.publishedAt };
      cache.refreshAt = Date.now() + RELEASE_REFRESH_MS;
    }).catch((error) => {
      console.warn("[client-contract] release lookup failed:", error instanceof Error ? error.message : error);
    });
  }
  return cache.latest;
}

export function maintenanceState(block = getUpdateMutationBlock()): MaintenanceState {
  return { active: block !== null, phase: block?.phase ?? null, ts: Date.now() };
}

export function clientContract(): ClientContract {
  const version = serverVersion();
  const latest = latestRelease();
  const phase = getUpdateMutationBlock()?.phase;
  return {
    protocolVersion: PROTOCOL_VERSION,
    minClientProtocol: MIN_CLIENT_PROTOCOL,
    serverVersion: version,
    coreVersion: process.env.NEXT_PUBLIC_OMP_VERSION?.trim() || "unknown",
    capabilities: CAPABILITIES,
    update: {
      currentVersion: version,
      ...(latest && { latestRelease: latest, updateAvailable: isNewerVersion(latest.version, version) }),
      ...(phase && { phase }),
    },
  };
}
