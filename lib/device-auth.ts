import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { resolveWebAuthFile } from "../bin/web-auth-store.js";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { processGlobal } from "./process-globals";

/**
 * Device tokens for clients outside the browser (desktop, Android) and the one-time codes that pair them.
 *
 * A token is 256 random bits shown once, in the redeem response. The file keeps only its SHA-256, which
 * needs no salt or slow hash at that entropy. Every check reads the file again, so a revoked token stops
 * working on the next request. Pairing codes and failure counts live in process memory only.
 *
 * A device's push registration sits in the same record, so revoking the device removes it in the same write.
 * It has to be kept as is, because the push service needs the token itself.
 *
 * Every read-modify-write here is synchronous, so requests of this process cannot interleave inside one.
 */

export type DevicePlatform = "desktop" | "android" | "other";

export interface DeviceInfo {
  id: string;
  name: string;
  platform: DevicePlatform;
  /** Epoch milliseconds. */
  createdAt: number;
  /** Epoch milliseconds, refreshed at most every five minutes; null until the token is first used. */
  lastUsedAt: number | null;
}

/** Where to wake a device that is not connected. */
export interface DevicePush {
  provider: "fcm";
  token: string;
  /** The app's own name for this server, sent back with every wake. */
  hostId: string;
}

interface StoredDevice extends DeviceInfo {
  /** SHA-256 of the token, hex. */
  tokenHash: string;
  push?: DevicePush;
}

export interface DeviceAuthOptions {
  file?: string;
  now?: number;
}

export type BearerDecision =
  | { result: "allow"; device: DeviceInfo }
  | { result: "unauthorized" }
  | { result: "throttled"; retryAfterMs: number }
  /** The token file exists but cannot be read. Not a rejected token: the client should keep it and retry. */
  | { result: "unavailable" };

export type RedeemResult =
  | { ok: true; device: DeviceInfo; token: string }
  | { ok: false; reason: "invalid-code" }
  | { ok: false; reason: "throttled"; retryAfterMs: number };

export const DEVICE_TOKEN_FILENAME = "device-tokens.json";
export const PAIRING_CODE_TTL_MS = 2 * 60_000;
export const MAX_ACTIVE_PAIRING_CODES = 5;
export const PAIRING_FAILURE_BUDGET = 5;
export const PAIRING_FAILURE_WINDOW_MS = 5 * 60_000;
export const BEARER_FAILURE_BUDGET = 10;
export const BEARER_FAILURE_WINDOW_MS = 60_000;
export const LAST_USED_WRITE_INTERVAL_MS = 5 * 60_000;
const MAX_DEVICE_NAME_LENGTH = 80;
const MAX_PUSH_TOKEN_LENGTH = 4096;
const MAX_PUSH_HOST_ID_LENGTH = 200;
const TOKEN_PATTERN = /^cuelo_dev_[A-Za-z0-9_-]{43,}$/;

/** Times of the latest failures, oldest first; at most one budget's worth. */
type FailureWindow = number[];

interface DeviceAuthState {
  /** SHA-256 of an unspent pairing code to its expiry, oldest first. */
  codes: Map<string, number>;
  pairingFailures: FailureWindow;
  bearerFailures: FailureWindow;
  /** Aborted when the device is revoked, which ends the event streams it has open. */
  revocations: Map<string, AbortController>;
}

declare global {
  var __cueloDeviceAuth: DeviceAuthState | undefined;
}

function state(): DeviceAuthState {
  return processGlobal("__cueloDeviceAuth", () => ({
    codes: new Map(), pairingFailures: [], bearerFailures: [], revocations: new Map(),
  }));
}

/** How long until fewer than `budget` failures lie within the last `windowMs`. Forgets older ones. */
function throttledForMs(failures: FailureWindow, budget: number, windowMs: number, now: number): number {
  while (failures.length > 0 && now - failures[0] >= windowMs) failures.shift();
  return failures.length < budget ? 0 : failures[0] + windowMs - now;
}

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest();

/**
 * Next to the password file, so `CUELO_AUTH_FILE` and the agent directory settings move both. When the
 * password file itself has this name, the devices go one folder down instead of overwriting it.
 */
export function resolveDeviceTokenFile(webAuthFile = resolveWebAuthFile()): string {
  const folder = dirname(webAuthFile);
  return basename(webAuthFile) === DEVICE_TOKEN_FILENAME
    ? join(folder, "paired-devices", DEVICE_TOKEN_FILENAME)
    : join(folder, DEVICE_TOKEN_FILENAME);
}

function isStoredDevice(value: unknown): value is StoredDevice {
  if (!value || typeof value !== "object") return false;
  const device = value as Partial<Record<keyof StoredDevice, unknown>>;
  return typeof device.id === "string" && typeof device.name === "string" && isDevicePlatform(device.platform)
    && typeof device.tokenHash === "string" && /^[0-9a-f]{64}$/.test(device.tokenHash)
    && typeof device.createdAt === "number" && (device.lastUsedAt === null || typeof device.lastUsedAt === "number");
}

/** Throws when the file exists but is unusable, so no write replaces devices it could not read. */
function readDevices(file: string): StoredDevice[] {
  let contents: string;
  try {
    contents = readFileSync(file, "utf8");
  } catch (error) {
    // A symlink to nothing (an unmounted credential folder) is an unreadable list, not an empty one.
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !lstatSync(file, { throwIfNoEntry: false })) return [];
    throw error;
  }
  const devices = (JSON.parse(contents) as { devices?: unknown } | null)?.devices;
  if (!Array.isArray(devices) || !devices.every(isStoredDevice)) throw new Error("The device token file is not valid.");
  return devices;
}

function writeDevices(file: string, devices: StoredDevice[]): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writePrivateFileAtomicSync(file, `${JSON.stringify({ version: 1, devices }, null, 2)}\n`);
}

function publicInfo({ id, name, platform, createdAt, lastUsedAt }: StoredDevice): DeviceInfo {
  return { id, name, platform, createdAt, lastUsedAt };
}

export function isDevicePlatform(value: unknown): value is DevicePlatform {
  return value === "desktop" || value === "android" || value === "other";
}

/** The name to store, or null when it is empty, too long or carries control characters. */
export function normalizeDeviceName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim();
  return name && name.length <= MAX_DEVICE_NAME_LENGTH && !/\p{Cc}/u.test(name) ? name : null;
}

export function listDevices(options: DeviceAuthOptions = {}): DeviceInfo[] {
  return readDevices(options.file ?? resolveDeviceTokenFile()).map(publicInfo);
}

export function issueDeviceToken(
  name: string,
  platform: DevicePlatform,
  options: DeviceAuthOptions = {},
): { device: DeviceInfo; token: string } {
  const file = options.file ?? resolveDeviceTokenFile();
  const token = `cuelo_dev_${randomBytes(32).toString("base64url")}`;
  const device: StoredDevice = {
    id: randomUUID(), name, platform, tokenHash: sha256(token).toString("hex"), createdAt: options.now ?? Date.now(), lastUsedAt: null,
  };
  writeDevices(file, [...readDevices(file), device]);
  return { device: publicInfo(device), token };
}

/** Delete the device and end its open event streams. False when no such device exists. */
export function revokeDevice(id: string, options: DeviceAuthOptions = {}): boolean {
  const file = options.file ?? resolveDeviceTokenFile();
  const devices = readDevices(file);
  const kept = devices.filter((device) => device.id !== id);
  if (kept.length === devices.length) return false;
  writeDevices(file, kept);
  const { revocations } = state();
  revocations.get(id)?.abort();
  revocations.delete(id);
  return true;
}

/** The registration to store, or null when a field is missing, too long or carries characters it cannot have. */
export function parseDevicePush(value: unknown): DevicePush | null {
  if (!value || typeof value !== "object") return null;
  const { provider, token, hostId } = value as Record<string, unknown>;
  if (provider !== "fcm" || typeof token !== "string" || typeof hostId !== "string") return null;
  if (token.length > MAX_PUSH_TOKEN_LENGTH || !/^[\x21-\x7e]+$/.test(token)) return null;
  if (!hostId || hostId.length > MAX_PUSH_HOST_ID_LENGTH || /\p{Cc}/u.test(hostId)) return null;
  return { provider, token, hostId };
}

/** Save or, with null, remove the device's push registration. False when no such device exists. */
export function setDevicePush(id: string, push: DevicePush | null, options: DeviceAuthOptions = {}): boolean {
  const file = options.file ?? resolveDeviceTokenFile();
  const devices = readDevices(file);
  const device = devices.find((item) => item.id === id);
  if (!device) return false;
  if (!push && !device.push) return true;
  if (push) device.push = push;
  else delete device.push;
  writeDevices(file, devices);
  return true;
}

export function listDevicePushes(options: DeviceAuthOptions = {}): { deviceId: string; push: DevicePush }[] {
  return readDevices(options.file ?? resolveDeviceTokenFile()).flatMap((device) => {
    const push = parseDevicePush(device.push);
    return push ? [{ deviceId: device.id, push }] : [];
  });
}

/** The credential of a `Bearer` header, "" when it has none, or null for another scheme or no header. */
export function bearerCredential(authorization: string | null): string | null {
  const match = /^Bearer(?:\s+(.*))?$/i.exec(authorization?.trim() ?? "");
  return match ? (match[1] ?? "").trim() : null;
}

/** The device a request's token belongs to, without counting a failure. Throws when the file is unusable. */
function findDevice(token: string, file: string): { device: StoredDevice; devices: StoredDevice[] } | null {
  if (!TOKEN_PATTERN.test(token)) return null;
  const hash = sha256(token);
  const devices = readDevices(file);
  let found: StoredDevice | undefined;
  for (const device of devices) {
    if (timingSafeEqual(hash, Buffer.from(device.tokenHash, "hex"))) found = device;
  }
  return found ? { device: found, devices } : null;
}

/** The paired device that sent `request`, or null. For checks behind the guard, which already counted failures. */
export function requestDevice(request: Request, options: DeviceAuthOptions = {}): DeviceInfo | null {
  const token = bearerCredential(request.headers.get("authorization"));
  if (token === null) return null;
  try {
    const match = findDevice(token, options.file ?? resolveDeviceTokenFile());
    return match && publicInfo(match.device);
  } catch {
    return null; // Unreadable file: no device is trusted. The guard reports it as 503.
  }
}

/**
 * Check a presented token. A valid one always passes, even while the failure budget is spent: strangers
 * share that budget, and at 256 bits checking a token is no help to a guesser.
 */
export function authorizeBearer(token: string, options: DeviceAuthOptions = {}): BearerDecision {
  const file = options.file ?? resolveDeviceTokenFile();
  const now = options.now ?? Date.now();
  let match: ReturnType<typeof findDevice>;
  try {
    match = findDevice(token, file);
  } catch (error) {
    console.error("[device-auth] cannot read the device token file:", error instanceof Error ? error.message : error);
    return { result: "unavailable" };
  }
  if (!match) {
    const { bearerFailures } = state();
    const retryAfterMs = throttledForMs(bearerFailures, BEARER_FAILURE_BUDGET, BEARER_FAILURE_WINDOW_MS, now);
    if (retryAfterMs > 0) return { result: "throttled", retryAfterMs };
    bearerFailures.push(now);
    return { result: "unauthorized" };
  }
  const { device, devices } = match;
  if (device.lastUsedAt === null || now - device.lastUsedAt >= LAST_USED_WRITE_INTERVAL_MS) {
    device.lastUsedAt = now;
    try {
      writeDevices(file, devices);
    } catch (error) {
      // The time is only informational; a full disk must not sign the device out.
      console.warn("[device-auth] cannot record the last use:", error instanceof Error ? error.message : error);
    }
  }
  return { result: "allow", device: publicInfo(device) };
}

/**
 * `request.signal`, also aborted when the paired device that sent the request is revoked. Already aborted
 * when that happened after the guard let the request in, so a stream opened late does not outlive the token.
 */
export function deviceRequestSignal(request: Request): AbortSignal {
  if (bearerCredential(request.headers.get("authorization")) === null) return request.signal;
  const device = requestDevice(request);
  if (!device) return AbortSignal.abort();
  const { revocations } = state();
  let controller = revocations.get(device.id);
  if (!controller) revocations.set(device.id, controller = new AbortController());
  return AbortSignal.any([request.signal, controller.signal]);
}

/** Mint a one-time code. Past the cap the oldest unspent code stops working. */
export function issuePairingCode(options: { now?: number } = {}): { code: string; expiresAt: number } {
  const now = options.now ?? Date.now();
  const { codes } = state();
  for (const [hash, expiresAt] of codes) if (expiresAt <= now) codes.delete(hash);
  while (codes.size >= MAX_ACTIVE_PAIRING_CODES) codes.delete(codes.keys().next().value!);
  const code = randomBytes(32).toString("base64url");
  const expiresAt = now + PAIRING_CODE_TTL_MS;
  codes.set(sha256(code).toString("hex"), expiresAt);
  return { code, expiresAt };
}

/** How long redeeming stays refused because of wrong codes; 0 when it is open. */
export function pairingThrottledForMs(now = Date.now()): number {
  return throttledForMs(state().pairingFailures, PAIRING_FAILURE_BUDGET, PAIRING_FAILURE_WINDOW_MS, now);
}

/** Spend a pairing code for a new device token. The code is spent only once the device is saved. */
export function redeemPairingCode(
  code: string,
  name: string,
  platform: DevicePlatform,
  options: DeviceAuthOptions = {},
): RedeemResult {
  const now = options.now ?? Date.now();
  const retryAfterMs = pairingThrottledForMs(now);
  if (retryAfterMs > 0) return { ok: false, reason: "throttled", retryAfterMs };
  const { codes, pairingFailures } = state();
  const hash = sha256(code).toString("hex");
  const expiresAt = codes.get(hash);
  if (expiresAt === undefined || expiresAt <= now) {
    codes.delete(hash);
    pairingFailures.push(now);
    return { ok: false, reason: "invalid-code" };
  }
  const issued = issueDeviceToken(name, platform, options);
  codes.delete(hash);
  return { ok: true, ...issued };
}
