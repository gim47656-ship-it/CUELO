import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const store = require("../bin/web-auth-store.js");

const STORED_PASSWORD = "a-long-enough-password";
/** Keeps scrypt cheap: these tests exercise the decision, not the cost factor. */
const PARAMS = { cost: 16, keyLength: 32 };

async function withStore(run) {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-auth-"));
  try {
    return await run({ file: join(dir, "cuelo-auth.json"), env: {}, params: PARAMS });
  } finally {
    store.clearVerificationCache();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function loadSubject() {
  return import("./web-auth.ts");
}

function authorization(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

test("enables password authentication only for a non-empty configured password", async (t) => {
  const { isWebPasswordEnabled } = await loadSubject();
  // `undefined` falls back to the server's CUELO_PASSWORD; a server-launched run must not decide this.
  const previous = process.env.CUELO_PASSWORD;
  delete process.env.CUELO_PASSWORD;
  t.after(() => {
    if (previous !== undefined) process.env.CUELO_PASSWORD = previous;
  });
  assert.equal(isWebPasswordEnabled(undefined), false);
  assert.equal(isWebPasswordEnabled(""), false);
  assert.equal(isWebPasswordEnabled("secret"), true);
});

test("accepts only the fixed pi username and configured password", async () => {
  const { isValidBasicAuthorization } = await loadSubject();
  assert.equal(isValidBasicAuthorization(authorization("omp", "secret"), "secret"), true);
  assert.equal(isValidBasicAuthorization(authorization("admin", "secret"), "secret"), false);
  assert.equal(isValidBasicAuthorization(authorization("omp", "wrong"), "secret"), false);
});

test("supports UTF-8 passwords and colons in the password", async () => {
  const { isValidBasicAuthorization } = await loadSubject();
  const password = "口令:with:colons";
  assert.equal(isValidBasicAuthorization(authorization("omp", password), password), true);
});

test("rejects missing, malformed, and non-canonical authorization values", async () => {
  const { isValidBasicAuthorization } = await loadSubject();
  const valid = authorization("omp", "secret");

  assert.equal(isValidBasicAuthorization(null, "secret"), false);
  assert.equal(isValidBasicAuthorization("Bearer token", "secret"), false);
  assert.equal(isValidBasicAuthorization("Basic !!!", "secret"), false);
  assert.equal(isValidBasicAuthorization(`${valid}!`, "secret"), false);
  assert.equal(isValidBasicAuthorization(
    `Basic ${Buffer.from("missing-separator", "utf8").toString("base64")}`,
    "secret",
  ), false);
});

test("does not authenticate when password protection is disabled", async () => {
  const { isValidBasicAuthorization } = await loadSubject();
  assert.equal(isValidBasicAuthorization(authorization("omp", ""), ""), false);
  assert.equal(isValidBasicAuthorization(authorization("omp", "secret"), undefined), false);
});

test("splits basic credentials on the first colon only", async () => {
  const { parseBasicCredentials } = await loadSubject();
  assert.deepEqual(parseBasicCredentials(authorization("omp", "a:b:c")), { username: "omp", password: "a:b:c" });
  assert.equal(parseBasicCredentials("Basic !!!"), null);
  assert.equal(parseBasicCredentials(null), null);
});

test("lets every request through while no password is configured", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    assert.equal((await authorizeWebRequest(null, options)).result, "allow");
  });
});

test("authorizes against the stored password", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    store.setWebPassword(STORED_PASSWORD, options);

    assert.equal((await authorizeWebRequest(authorization("omp", STORED_PASSWORD), options)).result, "allow");
    assert.equal((await authorizeWebRequest(authorization("omp", "wrong-password"), options)).result, "unauthorized");
    assert.equal((await authorizeWebRequest(authorization("admin", STORED_PASSWORD), options)).result, "unauthorized");
    assert.equal((await authorizeWebRequest(null, options)).result, "unauthorized");
  });
});

test("authorizes against CUELO_PASSWORD ahead of the stored password", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    store.setWebPassword(STORED_PASSWORD, options);
    const withEnv = { ...options, env: { CUELO_PASSWORD: "environment-secret" } };

    assert.equal((await authorizeWebRequest(authorization("omp", "environment-secret"), withEnv)).result, "allow");
    assert.equal((await authorizeWebRequest(authorization("omp", STORED_PASSWORD), withEnv)).result, "unauthorized");
  });
});

test("stops refusing once the lock is switched off", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    store.setWebPassword(STORED_PASSWORD, options);
    store.setWebPasswordEnabled(false, options);

    assert.equal((await authorizeWebRequest(null, options)).result, "allow");
  });
});

test("reports an unreadable credential file rather than unlocking", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    store.setWebPassword(STORED_PASSWORD, options);
    writeFileSync(options.file, "{ not json");

    assert.equal((await authorizeWebRequest(authorization("omp", STORED_PASSWORD), options)).result, "unavailable");
  });
});

test("reports a spent failure budget as throttled, and an unreadable file still as unavailable", async () => {
  const { authorizeWebRequest } = await loadSubject();
  await withStore(async (options) => {
    store.setWebPassword(STORED_PASSWORD, options);
    for (let guess = 0; guess < 10; guess += 1) {
      assert.equal((await authorizeWebRequest(authorization("omp", `wrong-${guess}`), { ...options, now: 0 })).result, "unauthorized");
    }
    // A wrong username is refused before any password check, so it never spends the budget.
    assert.equal((await authorizeWebRequest(authorization("admin", STORED_PASSWORD), { ...options, now: 1 })).result, "unauthorized");
    assert.deepEqual(
      await authorizeWebRequest(authorization("omp", STORED_PASSWORD), { ...options, now: 1 }),
      { result: "throttled", retryAfterMs: 59_999 },
    );

    writeFileSync(options.file, "{ not json");
    assert.deepEqual(await authorizeWebRequest(authorization("omp", STORED_PASSWORD), { ...options, now: 1 }), { result: "unavailable" });
  });
});
