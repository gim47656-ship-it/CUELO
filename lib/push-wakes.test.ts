import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { DELETE as deleteDevice } from "@/app/api/auth/devices/[id]/route";
import { DELETE as deletePush, PUT as putPush } from "@/app/api/auth/devices/[id]/push/route";
import { authorizeBearer, issueDeviceToken, listDevicePushes, listDevices, resolveDeviceTokenFile, setDevicePush } from "./device-auth";
import { FCM_SERVICE_ACCOUNT_FILENAME, sendFcmWakes } from "./fcm-push";
import { startPushWakes } from "./push-wakes";
import { notifyRunningChange, notifySessionFailed } from "./rpc/registry";

const ENV = ["CUELO_AUTH_FILE", "CUELO_EXTERNAL_UPDATE_ROOT", "CUELO_FCM_SERVICE_ACCOUNT"] as const;
let root = "";
let previousAgentDir = "";
let previousEnv: (string | undefined)[] = [];
let previousSessions: typeof globalThis.__ompSessions;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cuelo-push-"));
  previousAgentDir = getAgentDir();
  previousEnv = ENV.map((key) => process.env[key]);
  previousSessions = globalThis.__ompSessions;
  mkdirSync(join(root, "agent"));
  setAgentDir(join(root, "agent"));
  process.env.CUELO_AUTH_FILE = join(root, "cuelo-auth.json");
  process.env.CUELO_EXTERNAL_UPDATE_ROOT = join(root, "update");
  delete process.env.CUELO_FCM_SERVICE_ACCOUNT;
  globalThis.__ompSessions = new Map();
  globalThis.__cueloDeviceAuth = undefined;
});

afterEach(() => {
  setAgentDir(previousAgentDir);
  ENV.forEach((key, index) => {
    const value = previousEnv[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
  globalThis.__ompSessions = previousSessions;
  globalThis.__cueloDeviceAuth = undefined;
  globalThis.__cueloRuntimeActivityWritten = undefined;
  rmSync(root, { recursive: true, force: true });
});

const PUSH = { provider: "fcm", token: "fcm-token:1", hostId: "호스트 1" } as const;

function call(method: "PUT" | "DELETE", id: string, bearer?: string, body: unknown = PUSH, headers: Record<string, string> = {}) {
  const request = new Request(`http://127.0.0.1:30141/api/auth/devices/${id}/push`, {
    method,
    headers: { host: "127.0.0.1:30141", "content-type": "application/json", ...(bearer && { authorization: `Bearer ${bearer}` }), ...headers },
    ...(method === "PUT" && { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  return (method === "PUT" ? putPush : deletePush)(request, { params: Promise.resolve({ id }) });
}

test("a device registers and removes its own push token, and a signed-in browser any device's", async () => {
  const phone = issueDeviceToken("Pixel", "android");
  const other = issueDeviceToken("Desk", "desktop");
  const stored = () => listDevicePushes().map(({ deviceId, push }) => [deviceId, push.token]);

  const saved = await call("PUT", phone.device.id, phone.token);
  expect([saved.status, await saved.json(), saved.headers.get("cache-control")]).toEqual([200, { ok: true }, "no-store"]);
  expect(listDevicePushes()).toEqual([{ deviceId: phone.device.id, push: PUSH }]);
  expect(statSync(resolveDeviceTokenFile()).mode & 0o777).toBe(0o600);
  expect(JSON.stringify(listDevices())).not.toContain(PUSH.token);

  expect((await call("PUT", phone.device.id, other.token, { ...PUSH, token: "stolen" })).status).toBe(403);
  expect((await call("DELETE", phone.device.id, other.token)).status).toBe(403);
  expect((await call("PUT", phone.device.id, "cuelo_dev_unknown")).status).toBe(403);
  expect((await call("PUT", phone.device.id, undefined, PUSH, { origin: "https://evil.example" })).status).toBe(403);
  expect((await call("DELETE", phone.device.id, undefined, PUSH, { origin: "https://evil.example" })).status).toBe(403);
  expect(stored()).toEqual([[phone.device.id, PUSH.token]]);

  // The last-use time is written back on the next request; the registration must survive that write.
  expect(authorizeBearer(phone.token).result).toBe("allow");
  expect(stored()).toEqual([[phone.device.id, PUSH.token]]);

  expect((await call("PUT", other.device.id, undefined, { ...PUSH, token: "from-browser" })).status).toBe(200);
  expect((await call("DELETE", other.device.id)).status).toBe(200);
  expect((await call("DELETE", phone.device.id, phone.token)).status).toBe(200);
  expect((await call("DELETE", phone.device.id, phone.token)).status).toBe(200);
  expect(stored()).toEqual([]);
  expect((await call("PUT", "missing")).status).toBe(404);
  expect((await call("DELETE", "missing")).status).toBe(404);
  expect(listDevices()).toHaveLength(2);
});

test("refuses a malformed registration", async () => {
  const { device, token } = issueDeviceToken("Pixel", "android");
  for (const body of [
    "{", null, [], { ...PUSH, provider: "apns" }, { ...PUSH, token: "" }, { ...PUSH, token: "a b" }, { ...PUSH, token: "a".repeat(4097) },
    { ...PUSH, hostId: "" }, { ...PUSH, hostId: "a\nb" }, { provider: "fcm", token: "t" },
  ]) expect((await call("PUT", device.id, token, body)).status).toBe(400);
  expect((await call("PUT", device.id, token, "x".repeat(9000))).status).toBe(413);
  expect((await call("PUT", device.id, token, PUSH, { "content-type": "text/plain" })).status).toBe(415);
  expect(listDevicePushes()).toEqual([]);
});

test("revoking a device removes its push token from disk", async () => {
  const { device } = issueDeviceToken("Pixel", "android");
  setDevicePush(device.id, PUSH);
  const request = new Request(`http://127.0.0.1:30141/api/auth/devices/${device.id}`, { method: "DELETE", headers: { host: "127.0.0.1:30141" } });
  expect((await deleteDevice(request, { params: Promise.resolve({ id: device.id }) })).status).toBe(200);
  expect(readFileSync(resolveDeviceTokenFile(), "utf8")).not.toContain(PUSH.token);
});

/** A service account on disk and Google's two endpoints. `answer` decides each FCM reply; `onLogin` runs while the sender signs in. */
function google(answer: (attempt: number) => Response = () => Response.json({ name: "sent" }), onLogin?: () => void) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(join(getAgentDir(), FCM_SERVICE_ACCOUNT_FILENAME), JSON.stringify({
    type: "service_account", project_id: "cuelo-test", client_email: "push@example.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  }));
  const logins: URLSearchParams[] = [];
  const sent: { url: string; authorization: string | null; body: unknown }[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (url: string, init: RequestInit) => {
    if (url === "https://oauth2.googleapis.com/token") {
      logins.push(init.body as URLSearchParams);
      onLogin?.();
      return Response.json({ access_token: `access-${logins.length}`, expires_in: 3600 });
    }
    sent.push({ url, authorization: new Headers(init.headers).get("authorization"), body: JSON.parse(init.body as string) });
    return answer(sent.length);
  }) as unknown as typeof fetch);
  return { publicKey, logins, sent, [Symbol.dispose]: () => spy.mockRestore() };
}

const refusal = (status: number, errorCode: string, message = "refused", headers?: HeadersInit) =>
  Response.json({ error: { code: status, message, details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode }] } }, { status, headers });

function registeredPhone() {
  const { device } = issueDeviceToken("Pixel", "android");
  setDevicePush(device.id, PUSH);
  return device.id;
}

test("sends only the wake data, signed in with the service account", async () => {
  registeredPhone();
  using fcm = google();
  await sendFcmWakes("s1", "waiting");
  await sendFcmWakes("s2", "finished");

  expect(fcm.sent[0]).toEqual({
    url: "https://fcm.googleapis.com/v1/projects/cuelo-test/messages:send",
    authorization: "Bearer access-1",
    body: { message: { token: PUSH.token, data: { type: "cuelo_wake", hostId: PUSH.hostId, sessionId: "s1", kind: "waiting" }, android: { priority: "HIGH" } } },
  });
  expect(fcm.sent).toHaveLength(2);
  expect(fcm.logins).toHaveLength(1); // The access token is reused.

  expect(fcm.logins[0].get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
  const [header, claims, signature] = fcm.logins[0].get("assertion")!.split(".");
  expect(createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(fcm.publicKey, signature, "base64url")).toBe(true);
  const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());
  expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT" });
  const { iat, exp, ...rest } = decode(claims);
  expect(rest).toEqual({
    iss: "push@example.com", scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token",
  });
  expect(exp - iat).toBe(3600);
  expect(Math.abs(iat - Date.now() / 1000)).toBeLessThan(60);
});

test("does nothing without a service account, and never prints a broken one", async () => {
  registeredPhone();
  const fetchSpy = spyOn(globalThis, "fetch");
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await sendFcmWakes("s1", "error");
    expect(warn).not.toHaveBeenCalled();
    const path = process.env.CUELO_FCM_SERVICE_ACCOUNT = join(root, "elsewhere.json");
    await sendFcmWakes("s1", "error");
    expect(warn).not.toHaveBeenCalled();
    writeFileSync(path, "PRIVATE-KEY-TEXT");
    await sendFcmWakes("s1", "error");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("PRIVATE-KEY-TEXT");
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
    warn.mockRestore();
  }
});

test("forgets a token FCM calls dead, and only then", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const [status, code, message, kept] of [
      [404, "UNREGISTERED", "Requested entity was not found.", 0],
      [400, "INVALID_ARGUMENT", "The registration token is not a valid FCM registration token", 0],
      [400, "INVALID_ARGUMENT", "Invalid value at 'message.data'", 1],
      [403, "SENDER_ID_MISMATCH", "SenderId mismatch", 1],
    ] as const) {
      const id = registeredPhone();
      using fcm = google(() => refusal(status, code, message));
      await sendFcmWakes("s1", "finished");
      expect(fcm.sent).toHaveLength(1);
      expect(listDevicePushes()).toHaveLength(kept);
      setDevicePush(id, null);
    }
    // A token registered while the old one was being refused stays.
    const id = registeredPhone();
    using fcm = google(() => {
      setDevicePush(id, { ...PUSH, token: "newer" });
      return refusal(404, "UNREGISTERED");
    });
    await sendFcmWakes("s1", "finished");
    expect(fcm.sent).toHaveLength(1);
    expect(listDevicePushes().map(({ push }) => push.token)).toEqual(["newer"]);
  } finally {
    warn.mockRestore();
  }
});

test("a phone registered twice is woken once, and its dead token removed from both devices", async () => {
  registeredPhone();
  registeredPhone();
  using fcm = google(() => refusal(404, "UNREGISTERED"));
  await sendFcmWakes("s1", "waiting");
  expect(fcm.sent).toHaveLength(1);
  expect(listDevicePushes()).toEqual([]);
});

test("sends nothing to a device removed while the server signs in", async () => {
  const id = registeredPhone();
  using fcm = google(undefined, () => setDevicePush(id, null));
  await sendFcmWakes("s1", "waiting");
  expect(fcm.logins).toHaveLength(1);
  expect(fcm.sent).toEqual([]);
});

test("tries a busy or signed-out FCM once more", async () => {
  registeredPhone();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    {
      using fcm = google((attempt) => attempt === 1 ? refusal(503, "UNAVAILABLE", "busy", { "retry-after": "0" }) : Response.json({}));
      await sendFcmWakes("s1", "finished");
      expect(fcm.sent).toHaveLength(2);
      expect(warn).not.toHaveBeenCalled();
    }
    using fcm = google(() => refusal(401, "THIRD_PARTY_AUTH_ERROR"));
    await sendFcmWakes("s1", "finished");
    expect(fcm.sent.map(({ authorization }) => authorization)).toEqual(["Bearer access-1", "Bearer access-2"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(PUSH.token);
  } finally {
    warn.mockRestore();
  }
});

/** Sessions whose state the test sets, and the wakes they lead to. */
function sessions(settleMs = 20, intervalMs = 20, deliver?: NonNullable<Parameters<typeof startPushWakes>[0]>["send"], retryMs: readonly number[] = []) {
  const sent: string[] = [];
  const stop = startPushWakes({ settleMs, intervalMs, retryMs, send: deliver ?? (async (sessionId, kind) => { sent.push(`${sessionId} ${kind}`); }) });
  /** `questions` is how many are open, or the ids of the open ones. */
  const set = (id: string, running: boolean, questions: number | string[] = 0, runEnding: "failed" | null = null) => {
    const open = typeof questions === "number" ? Array.from({ length: questions }, (_, index) => `q${index}`) : questions;
    globalThis.__ompSessions!.set(id, {
      sessionId: id, isAlive: () => true, isRunning: () => running, isWaitingForUser: () => open.length > 0, runEnding,
      getPendingUiRequests: () => open.map((question) => ({ id: question })),
    } as never);
    notifyRunningChange();
  };
  const fail = (id: string) => {
    set(id, true, 0, "failed");
    notifySessionFailed(id);
  };
  return { sent, set, fail, settle: () => Bun.sleep(settleMs + intervalMs + 40), [Symbol.dispose]: stop };
}

test("wakes for a question, a finished run and a failure", async () => {
  using run = sessions();
  run.set("s1", true);
  await run.settle();
  expect(run.sent).toEqual([]);
  run.set("s1", true, 1);
  await run.settle();
  run.set("s1", true);
  run.set("s1", false);
  await run.settle();
  run.set("s1", true);
  run.fail("s1");
  run.set("s1", false, 0, "failed");
  await run.settle();
  expect(run.sent).toEqual(["s1 waiting", "s1 finished", "s1 error"]);
});

test("does not wake for a state that passes at once or was already reported", async () => {
  using run = sessions();
  run.set("goes-on", true);
  run.set("goes-on", false);
  run.set("goes-on", true);
  run.set("answered", true, 1);
  run.set("answered", true, 0);
  await run.settle();
  expect(run.sent).toEqual([]);

  run.set("two", true, 2);
  await run.settle();
  run.set("two", true, 1); // One of two questions answered.
  run.set("two", false, 1); // The turn ends on the open one.
  await run.settle();
  expect(run.sent).toEqual(["two waiting"]);
});

test("a question is reported once, whatever opens and closes beside it", async () => {
  using run = sessions();
  run.set("s1", true, ["a"]);
  await run.settle();
  run.set("s1", true, ["a", "b"]);
  run.set("s1", true, ["a"]); // The newer one was answered at once.
  await run.settle();
  run.set("s1", false, ["a"]);
  await run.settle();
  run.set("s1", true, ["a"]); // The next run starts with the old one still open.
  await run.settle();
  expect(run.sent).toEqual(["s1 waiting"]);
  run.set("s1", true, ["a", "c"]);
  run.set("s1", true, ["c"]); // The reported one was answered, the new one was not.
  await run.settle();
  expect(run.sent).toEqual(["s1 waiting", "s1 waiting"]);
});

test("the end of a failed run is not reported as finished", async () => {
  using run = sessions();
  run.set("s1", true);
  run.fail("s1");
  await run.settle();
  run.set("s1", false, 0, "failed");
  await run.settle();
  expect(run.sent).toEqual(["s1 error"]);
  run.set("s1", true);
  run.set("s1", false);
  await run.settle();
  expect(run.sent).toEqual(["s1 error", "s1 finished"]);
});

test("a delayed retry is dropped once the session has moved on, and kept while it has not", async () => {
  registeredPhone();
  const refused = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<void>();
  using fcm = google((attempt) => {
    if (attempt === 2) refused.resolve();
    return attempt <= 2 ? refusal(503, "UNAVAILABLE", "busy", { "retry-after": "0.3" }) : Response.json({});
  });
  let completed = 0;
  using run = sessions(10, 50, async (...args) => {
    await sendFcmWakes(...args);
    if (++completed === 3) settled.resolve();
  });
  run.set("answered", true, 1);
  run.set("open", true, 2);
  await refused.promise;
  run.set("answered", true, 0);
  run.set("answered", false);
  run.set("open", true, 1);
  run.set("open", false, 1);
  await settled.promise;
  const wakes = fcm.sent.map(({ body }) => (body as { message: { data: { sessionId: string; kind: string } } }).message.data);
  // The two sessions can finish signing in in either order. Each must preserve its own sequence.
  expect(wakes).toHaveLength(4);
  expect(wakes.filter(w => w.sessionId === "answered").map(w => w.kind)).toEqual(["waiting", "finished"]);
  expect(wakes.filter(w => w.sessionId === "open").map(w => w.kind)).toEqual(["waiting", "waiting"]);
});

test("spaces out one session's wakes without losing the last state or holding up another session", async () => {
  using run = sessions(10, 200);
  run.set("s1", true, 1);
  await Bun.sleep(50);
  run.set("s1", true, 0);
  run.set("s1", true, 1);
  run.set("s2", true, 1);
  await Bun.sleep(50);
  expect(run.sent).toEqual(["s1 waiting", "s2 waiting"]);
  await Bun.sleep(250);
  expect(run.sent).toEqual(["s1 waiting", "s2 waiting", "s1 waiting"]);
});

/** A sender whose every wake is held until the test says whether it got out. */
function held() {
  const wakes: { name: string; answer: (sent: boolean) => void; refuse: (error: Error) => void }[] = [];
  const send = (sessionId: string, kind: string) => {
    const { promise, resolve, reject } = Promise.withResolvers<boolean>();
    wakes.push({ name: `${sessionId} ${kind}`, answer: resolve, refuse: reject });
    return promise;
  };
  return { wakes, send };
}

test("a wake that did not get out is tried a few times, then only on a change, and never again once sent", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const { wakes, send } = held();
    using run = sessions(10, 10, send, [20, 20]);
    run.set("s1", true, ["a"]);
    await run.settle();
    wakes[0].refuse(new Error("offline"));
    await run.settle();
    wakes[1].answer(false);
    await run.settle();
    wakes[2].answer(false);
    await run.settle();
    await run.settle();
    expect(wakes).toHaveLength(3); // No endless retrying.
    run.set("s1", false, ["a"]); // The turn ends on the same question.
    await run.settle();
    wakes[3].answer(true);
    await run.settle();
    run.set("s1", true, ["a"]);
    await run.settle();
    expect(wakes.map(({ name }) => name)).toEqual(Array(4).fill("s1 waiting"));
  } finally {
    warn.mockRestore();
  }
});

test("a failed wake for a newer question still owes the older one only if it never got out", async () => {
  const { wakes, send } = held();
  using run = sessions(10, 10, send);
  run.set("s1", true, ["a"]);
  await run.settle();
  run.set("s1", true, ["a", "b"]); // Overtakes the wake for "a", which has not answered.
  await run.settle();
  wakes[1].answer(false);
  await run.settle();
  run.set("s1", true, ["a"]); // "b" is answered; "a" was never delivered.
  await run.settle();
  expect(wakes).toHaveLength(3);
  wakes[2].answer(true);
  await run.settle();
  run.set("s1", true, ["a", "c"]);
  await run.settle();
  wakes[3].answer(false);
  await run.settle();
  run.set("s1", true, ["a"]);
  await run.settle();
  expect(wakes).toHaveLength(4);
});

test("a failed finish is retried, unless the session ran again or the watcher stopped", async () => {
  const { wakes, send } = held();
  {
    using run = sessions(10, 10, send, [30]);
    for (const id of ["idle", "resumed"]) run.set(id, true);
    for (const id of ["idle", "resumed"]) run.set(id, false);
    await run.settle();
    for (const wake of wakes) wake.answer(false);
    run.set("resumed", true);
    await run.settle();
    expect(wakes.map(({ name }) => name)).toEqual(["idle finished", "resumed finished", "idle finished"]);
    wakes[2].answer(false);
    run.set("stopped", true, 1);
  }
  await Bun.sleep(100);
  expect(wakes).toHaveLength(3);
});

test("a phone FCM cannot reach gets the question once FCM is back", async () => {
  registeredPhone();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    let down = true;
    using fcm = google(() => down ? refusal(503, "UNAVAILABLE", "busy", { "retry-after": "0" }) : Response.json({}));
    const results: boolean[] = [];
    using run = sessions(10, 10, async (...args) => {
      results.push(await sendFcmWakes(...args));
      down = false;
      return results.at(-1);
    }, [20, 20]);
    run.set("s1", true, 1);
    await Bun.sleep(400);
    expect(results).toEqual([false, true]);
    expect(fcm.sent).toHaveLength(3);
  } finally {
    warn.mockRestore();
  }
});
