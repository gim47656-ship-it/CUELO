import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { DELETE as deleteDevice } from "@/app/api/auth/devices/[id]/route";
import { GET as getDevices } from "@/app/api/auth/devices/route";
import { POST as postPair } from "@/app/api/auth/pair/route";
import { POST as postRedeem } from "@/app/api/auth/pair/redeem/route";
import { GET as getContract } from "@/app/api/client-contract/route";
import { GET as getEvents } from "@/app/api/events/global/route";
import { GET as getInbox } from "@/app/api/inbox/route";
import { createMaintenanceWatch } from "./maintenance-heartbeat";
import { notifyRunningChange, notifySessionFailed } from "./rpc/registry";
import { invalidateSessionListCache } from "./session-reader";
import type { ExtensionUiRequest } from "./types";
import type { UpdateMutationBlock } from "./update-maintenance";

/**
 * The desktop and Android clients read these fields and update separately from the server. A failure here
 * means an installed client breaks: restore the field, or raise `PROTOCOL_VERSION` on purpose.
 */

let root = "";
let previous: { agentDir: string; auth?: string; update?: string; sessions: typeof globalThis.__ompSessions };
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, "fetch">>;
let maintenance: UpdateMutationBlock | null = null;

type Fake = { id: string; running: boolean; pending: ExtensionUiRequest[] };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cuelo-contract-"));
  previous = {
    agentDir: getAgentDir(), auth: process.env.CUELO_AUTH_FILE, update: process.env.CUELO_EXTERNAL_UPDATE_ROOT, sessions: globalThis.__ompSessions,
  };
  setAgentDir(join(root, "agent"));
  process.env.CUELO_AUTH_FILE = join(root, "cuelo-auth.json");
  process.env.CUELO_EXTERNAL_UPDATE_ROOT = join(root, "update");
  globalThis.__ompSessions = new Map();
  globalThis.__cueloDeviceAuth = undefined;
  globalThis.__cueloContractRelease = undefined;
  maintenance = null;
  globalThis.__cueloMaintenanceWatch = createMaintenanceWatch(() => maintenance, 60_000);
  invalidateSessionListCache();
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async () => Response.json({
    tag_name: "v99.0.0", html_url: "https://github.com/gim47656-ship-it/CUELO/releases/tag/v99.0.0", published_at: "2026-12-24T00:00:00Z",
  })) as unknown as typeof fetch);
});

afterEach(() => {
  fetchSpy.mockRestore();
  setAgentDir(previous.agentDir);
  for (const [key, value] of [["CUELO_AUTH_FILE", previous.auth], ["CUELO_EXTERNAL_UPDATE_ROOT", previous.update]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.__ompSessions = previous.sessions;
  globalThis.__cueloDeviceAuth = undefined;
  globalThis.__cueloContractRelease = undefined;
  globalThis.__cueloMaintenanceWatch = undefined;
  globalThis.__cueloRuntimeActivityWritten = undefined;
  invalidateSessionListCache();
  rmSync(root, { recursive: true, force: true });
});

function addSession(fake: Fake): Fake {
  const timestamp = "2026-12-24T01:00:00.000Z";
  globalThis.__ompSessions!.set(fake.id, {
    sessionId: fake.id, cwd: "/work", isPromptRunning: fake.running, isAlive: () => true, isRunning: () => fake.running,
    isWaitingForUser: () => fake.pending.length > 0, getPendingUiRequests: () => fake.pending,
    inner: {
      isStreaming: fake.running, model: { id: "m", provider: "p" },
      sessionManager: {
        getHeader: () => ({ id: fake.id, cwd: "/work", timestamp }), getSessionName: () => "Named", getSessionFile: () => undefined,
        getEntries: () => [{ type: "message", timestamp, message: { role: "user", content: "hello" } }],
      },
    },
  } as never);
  return fake;
}

const confirm = (id: string, message = "Sure?"): ExtensionUiRequest => ({ type: "extension_ui_request", id, method: "confirm", title: "Deploy?", message });

const req = (path: string, init: RequestInit = {}) => new Request(`http://127.0.0.1:30141${path}`, {
  ...init, headers: { host: "127.0.0.1:30141", "content-type": "application/json", ...init.headers },
});

/** The type of every field, so a renamed, removed or retyped one fails. */
function shape(value: unknown): unknown {
  if (Array.isArray(value)) return value.length ? [shape(value[0])] : [];
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shape(item)]));
  return value === null ? "null" : typeof value;
}

const CONTRACT = {
  protocolVersion: "number", minClientProtocol: "number", serverVersion: "string", coreVersion: "string", capabilities: ["string"], update: { currentVersion: "string" },
};
const HOST = { hostname: "string", version: "string", platform: "string", homeDir: "string" };
const IDS = { runningSessionIds: ["string"], waitingSessionIds: ["string"], waitingCount: "number", ts: "number" };

test("GET /api/client-contract", async () => {
  const first = await getContract(req("/api/client-contract"));
  expect(first.headers.get("cache-control")).toBe("no-store");
  const body = await first.json();
  expect(shape(body)).toEqual(CONTRACT);
  expect(body).toMatchObject({ protocolVersion: 1, minClientProtocol: 1 });
  expect(body.capabilities).toEqual(expect.arrayContaining(["device-auth", "pair-qr", "inbox-v1", "global-sse-v1", "video-stream", "worktrees", "fcm-wake-v1", "security-audit-v1"]));

  await Bun.sleep(5); // The release lookup finishes in the background.
  const later = await (await getContract(req("/api/client-contract"))).json();
  expect(shape(later.update.latestRelease)).toEqual({ version: "string", htmlUrl: "string", publishedAt: "string" });
  expect(typeof later.update.updateAvailable).toBe("boolean");
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});

test("the app sees the web build's embedded core, not a release tag or a guessed version", async () => {
  const previous = process.env.NEXT_PUBLIC_OMP_VERSION;
  try {
    process.env.NEXT_PUBLIC_OMP_VERSION = "19.8.14-cuelo.1";
    expect(await (await getContract(req("/api/client-contract"))).json()).toMatchObject({ coreVersion: "19.8.14-cuelo.1" });
    delete process.env.NEXT_PUBLIC_OMP_VERSION;
    expect(await (await getInbox(req("/api/inbox"))).json()).toMatchObject({ host: { coreVersion: "unknown" } });
  } finally {
    if (previous === undefined) delete process.env.NEXT_PUBLIC_OMP_VERSION;
    else process.env.NEXT_PUBLIC_OMP_VERSION = previous;
  }
});

test("POST /api/auth/pair, redeem, and the device list", async () => {
  const pair = await postPair(req("/api/auth/pair", { method: "POST" }));
  expect(pair.headers.get("cache-control")).toBe("no-store");
  const code = await pair.json();
  expect(shape(code)).toEqual({ code: "string", expiresAt: "number", hostHint: "string", version: "string" });
  expect(code.hostHint).toBe("http://127.0.0.1:30141");

  const redeem = (body: object) => postRedeem(req("/api/auth/pair/redeem", { method: "POST", body: JSON.stringify(body) }));
  expect((await redeem({ code: code.code, deviceName: "Pixel", platform: "ios" })).status).toBe(400);
  const paired = await redeem({ code: code.code, deviceName: "Pixel", platform: "android" });
  expect(paired.headers.get("cache-control")).toBe("no-store");
  const device = await paired.json();
  expect(shape(device)).toEqual({ deviceId: "string", token: "string", deviceName: "string", platform: "string", hostHint: "string", version: "string" });

  const listed = await (await getDevices(req("/api/auth/devices"))).text();
  expect(shape(JSON.parse(listed))).toEqual({ devices: [{ id: "string", name: "string", platform: "string", createdAt: "number", lastUsedAt: "null" }] });
  expect(listed).not.toContain(device.token);
  const remove = async (id: string) => (await deleteDevice(req(`/api/auth/devices/${id}`, { method: "DELETE" }), { params: Promise.resolve({ id }) })).status;
  expect([await remove(device.deviceId), await remove(device.deviceId)]).toEqual([200, 404]);

  for (let guess = 0; guess < 5; guess += 1) expect((await redeem({ code: code.code, deviceName: "Pixel", platform: "android" })).status).toBe(403);
  const throttled = await redeem({ code: code.code, deviceName: "Pixel", platform: "android" });
  expect(throttled.status).toBe(429);
  expect(Number(throttled.headers.get("retry-after"))).toBeGreaterThan(0);
});

test("GET /api/inbox", async () => {
  const saved = join(root, "agent", "sessions", "-work");
  mkdirSync(saved, { recursive: true });
  const ids = Array.from({ length: 53 }, (_, n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`);
  for (const [n, id] of ids.entries()) {
    const timestamp = new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString();
    writeFileSync(join(saved, `${id}.jsonl`), [
      { type: "session", version: 3, id, timestamp, cwd: n === 52 ? join(root, "agent", "test-sessions", "trial") : "/work" },
      { type: "message", id: "a", parentId: null, timestamp, message: { role: "user", content: "가".repeat(300), timestamp: Date.parse(timestamp) } },
      { type: "message", id: "b", parentId: "a", timestamp, message: { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: Date.parse(timestamp) } },
    ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  }
  addSession({ id: ids[51], running: true, pending: [confirm("q1", "x".repeat(2000))] });
  addSession({ id: ids[50], running: false, pending: [confirm("q2")] });

  const response = await getInbox(req("/api/inbox"));
  expect(response.headers.get("cache-control")).toBe("no-store");
  const inbox = await response.json();
  const base = { id: "string", name: "string", cwd: "string", modified: "string", firstMessage: "string" };
  expect(shape(inbox)).toEqual({
    host: { ...HOST, ...CONTRACT },
    running: [{
      ...base, model: { id: "string", provider: "string" }, isStreaming: "boolean", isPromptRunning: "boolean",
      waiting: "boolean", pendingUiCount: "number", pendingUiPreview: "string",
    }],
    waiting: [{ ...base, pendingExtensionUiRequests: [{ id: "string", method: "string", title: "string", message: "string" }] }],
    recent: [{ ...base, name: "null" }],
  });
  expect(inbox.running).toMatchObject([{ id: ids[51], waiting: true, pendingUiCount: 1, pendingUiPreview: "Deploy?" }]);
  expect(inbox.waiting.map((session: { id: string }) => session.id)).toEqual([ids[51], ids[50]]);
  expect(inbox.waiting[0].pendingExtensionUiRequests[0].message).toHaveLength(501);
  expect(inbox.recent).toHaveLength(20);
  expect(inbox.recent[0]).toMatchObject({ id: ids[49], firstMessage: `${"가".repeat(200)}…` });

  const recentCount = async (limit: string) => (await (await getInbox(req(`/api/inbox?limit=${limit}`))).json()).recent.length;
  expect([await recentCount("0"), await recentCount("3"), await recentCount("999"), await recentCount("-1")]).toEqual([0, 3, 50, 20]);
});

test("GET /api/events/global", async () => {
  const session = addSession({ id: "s1", running: true, pending: [confirm("q1")] });
  const abort = new AbortController();
  const response = await getEvents(req("/api/events/global", { signal: abort.signal }));
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  expect(response.headers.get("cache-control")).toBe("no-cache, no-transform");
  expect(response.headers.get("x-accel-buffering")).toBe("no");
  const reader = response.body!.getReader();
  const next = async () => {
    const frame = new TextDecoder().decode((await reader.read()).value);
    const [, event, data] = /^event: (\w+)\ndata: (.*)\n\n$/.exec(frame)!;
    return { event, data: JSON.parse(data) };
  };

  const snapshot = await next();
  expect(snapshot.event).toBe("snapshot");
  expect(shape(snapshot.data)).toEqual({
    protocolVersion: "number", serverVersion: "string", maintenance: { active: "boolean", phase: "null", ts: "number" }, host: HOST, ...IDS,
  });

  session.pending = [];
  notifyRunningChange();
  notifyRunningChange(); // No change, so no event.
  const cleared = await next();
  expect(cleared.event).toBe("session_changed");
  expect(shape(cleared.data)).toEqual({
    sessionId: "string", kind: "string", running: "boolean", waiting: "boolean", pendingUiCount: "number", ...IDS, waitingSessionIds: [],
  });
  expect(cleared.data).toMatchObject({ sessionId: "s1", kind: "waiting_cleared", running: true, waiting: false, runningSessionIds: ["s1"] });
  session.pending = [confirm("q2")];
  notifyRunningChange();
  expect((await next()).data).toMatchObject({ kind: "waiting", waitingSessionIds: ["s1"], pendingUiCount: 1 });
  notifySessionFailed("s1");
  expect((await next()).data).toMatchObject({ sessionId: "s1", kind: "error" });
  globalThis.__ompSessions!.clear();
  notifyRunningChange();
  expect([(await next()).data.kind, (await next()).data]).toMatchObject(["waiting_cleared", { kind: "stopped", running: false, runningSessionIds: [] }]);
  addSession({ id: "s2", running: true, pending: [] });
  notifyRunningChange();
  expect((await next()).data).toMatchObject({ sessionId: "s2", kind: "started" });

  // An update starts, is cancelled, and starts again.
  const setMaintenance = (next: UpdateMutationBlock | null) => {
    maintenance = next;
    globalThis.__cueloMaintenanceWatch!.tick();
  };
  const block: UpdateMutationBlock = { requestId: "a".repeat(32), stageHash: "b".repeat(64), phase: "DRAINING" };
  setMaintenance(block);
  const started = await next();
  expect(started.event).toBe("maintenance");
  expect(shape(started.data)).toEqual({ active: "boolean", phase: "string", ts: "number" });
  expect(started.data).toMatchObject({ active: true, phase: "DRAINING" });
  setMaintenance(null);
  expect((await next()).data).toMatchObject({ active: false, phase: null });
  setMaintenance(block);
  expect((await next()).data).toMatchObject({ active: true, phase: "DRAINING" });

  expect([globalThis.__cueloRunningChangeListeners!.size, globalThis.__cueloMaintenanceWatch!.listenerCount, globalThis.__cueloSseStreams!.ends.size]).toEqual([1, 1, 1]);
  const clearIntervals = spyOn(globalThis, "clearInterval");
  abort.abort();
  expect((await reader.read()).done).toBe(true);
  expect([globalThis.__cueloRunningChangeListeners!.size, globalThis.__cueloMaintenanceWatch!.listenerCount, globalThis.__cueloSseStreams!.ends.size]).toEqual([0, 0, 0]);
  expect(clearIntervals).toHaveBeenCalledTimes(2); // The keepalive and the shared maintenance poll.
  clearIntervals.mockRestore();
});

test("a stopping server announces the restart before it closes the stream", async () => {
  const response = await getEvents(req("/api/events/global"));
  const reader = response.body!.getReader();
  await reader.read();
  for (const stop of [...globalThis.__cueloSseStreams!.ends]) stop();
  const frame = new TextDecoder().decode((await reader.read()).value);
  expect(frame).toStartWith("event: maintenance\n");
  expect(JSON.parse(frame.split("data: ")[1])).toMatchObject({ active: true, phase: "RESTARTING" });
  expect((await reader.read()).done).toBe(true);
});
