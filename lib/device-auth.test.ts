import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  authorizeBearer, deviceRequestSignal, issueDeviceToken, issuePairingCode, listDevices, PAIRING_CODE_TTL_MS,
  PAIRING_FAILURE_WINDOW_MS, redeemPairingCode, resolveDeviceTokenFile, revokeDevice,
} from "./device-auth";

let dir = "";
let file = "";
let previousAuthFile: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "cuelo-device-auth-"));
  previousAuthFile = process.env.CUELO_AUTH_FILE;
  process.env.CUELO_AUTH_FILE = join(dir, "cuelo-auth.json");
  file = resolveDeviceTokenFile();
  globalThis.__cueloDeviceAuth = undefined;
});

afterEach(() => {
  if (previousAuthFile === undefined) delete process.env.CUELO_AUTH_FILE;
  else process.env.CUELO_AUTH_FILE = previousAuthFile;
  globalThis.__cueloDeviceAuth = undefined;
  rmSync(dir, { recursive: true, force: true });
});

test("stores only the token's SHA-256 in a private file and lists neither", () => {
  const { device, token } = issueDeviceToken("Pixel", "android");
  expect(token).toMatch(/^cuelo_dev_[\w-]{43}$/);
  const contents = readFileSync(file, "utf8");
  expect(contents).not.toContain(token);
  expect(contents).toContain(createHash("sha256").update(token).digest("hex"));
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(listDevices()).toEqual([device]);
  expect(Object.keys(device).sort()).toEqual(["createdAt", "id", "lastUsedAt", "name", "platform"]);
});

test("records the last use at most every five minutes", () => {
  const { token } = issueDeviceToken("Pixel", "android", { now: 0 });
  const usedAt = (now: number) => {
    expect(authorizeBearer(token, { now }).result).toBe("allow");
    return listDevices()[0].lastUsedAt;
  };
  expect(usedAt(1_000)).toBe(1_000);
  expect(usedAt(60_000)).toBe(1_000);
  expect(usedAt(301_000)).toBe(301_000);
});

test("revoking stops the token and ends the device's open streams, and only that device's", () => {
  const gone = issueDeviceToken("Desk", "desktop");
  const kept = issueDeviceToken("Pixel", "android");
  const signal = (token: string) => deviceRequestSignal(new Request("http://localhost/", { headers: { authorization: `Bearer ${token}` } }));
  const goneSignal = signal(gone.token);
  const keptSignal = signal(kept.token);
  expect(revokeDevice(gone.device.id)).toBe(true);
  expect(revokeDevice(gone.device.id)).toBe(false);
  expect(goneSignal.aborted).toBe(true);
  expect(keptSignal.aborted).toBe(false);
  expect(signal(gone.token).aborted).toBe(true); // Revoked while its request was still being handled.
  expect(authorizeBearer(gone.token).result).toBe("unauthorized");
  expect(authorizeBearer(kept.token).result).toBe("allow");
});

test("an unreadable file is never overwritten", () => {
  const { token } = issueDeviceToken("Desk", "desktop");
  writeFileSync(file, "{ not json");
  expect(authorizeBearer(token).result).toBe("unavailable");
  expect(() => issueDeviceToken("Other", "other")).toThrow();
  expect(() => revokeDevice("any")).toThrow();
  expect(readFileSync(file, "utf8")).toBe("{ not json");

  rmSync(file);
  symlinkSync(join(dir, "unmounted"), file);
  expect(authorizeBearer(token).result).toBe("unavailable");
  expect(() => listDevices()).toThrow();
});

test("never shares a file with the password lock", () => {
  const passwordFile = join(dir, "device-tokens.json");
  expect(resolveDeviceTokenFile(passwordFile)).toBe(join(dir, "paired-devices", "device-tokens.json"));
});

test("a pairing code works once, before it expires, and survives a failed save", () => {
  const { code, expiresAt } = issuePairingCode({ now: 0 });
  expect(expiresAt).toBe(PAIRING_CODE_TTL_MS);
  writeFileSync(file, "{ not json");
  expect(() => redeemPairingCode(code, "Desk", "desktop", { now: 1 })).toThrow();
  rmSync(file);
  const redeemed = redeemPairingCode(code, "Desk", "desktop", { now: 1 });
  if (!redeemed.ok) throw new Error(redeemed.reason);
  expect(authorizeBearer(redeemed.token).result).toBe("allow");
  expect(redeemPairingCode(code, "Again", "desktop", { now: 2 })).toEqual({ ok: false, reason: "invalid-code" });

  const late = issuePairingCode({ now: 0 });
  expect(redeemPairingCode(late.code, "Late", "other", { now: late.expiresAt })).toEqual({ ok: false, reason: "invalid-code" });
  expect(listDevices()).toHaveLength(1);
});

test("keeps five codes, dropping the oldest", () => {
  const codes = Array.from({ length: 6 }, () => issuePairingCode({ now: 0 }).code);
  expect(redeemPairingCode(codes[0], "A", "other", { now: 1 }).ok).toBe(false);
  expect(redeemPairingCode(codes[1], "B", "other", { now: 1 }).ok).toBe(true);
  expect(redeemPairingCode(codes[5], "C", "other", { now: 1 }).ok).toBe(true);
});

test("five wrong codes close redeeming for five minutes, even to a right code", () => {
  for (let guess = 0; guess < 5; guess += 1) {
    expect(redeemPairingCode(`wrong-${guess}`, "A", "other", { now: 0 })).toEqual({ ok: false, reason: "invalid-code" });
  }
  const { code } = issuePairingCode({ now: 1_000 });
  expect(redeemPairingCode(code, "A", "other", { now: 1_000 })).toEqual({ ok: false, reason: "throttled", retryAfterMs: PAIRING_FAILURE_WINDOW_MS - 1_000 });
  const later = issuePairingCode({ now: PAIRING_FAILURE_WINDOW_MS });
  expect(redeemPairingCode(later.code, "A", "other", { now: PAIRING_FAILURE_WINDOW_MS }).ok).toBe(true);
});

test("counts wrong codes over the last five minutes, not in fixed windows", () => {
  for (const now of [0, 299_000, 299_000, 299_000, 299_000, 300_000]) {
    expect(redeemPairingCode("wrong", "A", "other", { now })).toEqual({ ok: false, reason: "invalid-code" });
  }
  expect(redeemPairingCode("wrong", "A", "other", { now: 300_001 })).toEqual({ ok: false, reason: "throttled", retryAfterMs: 298_999 });
});
