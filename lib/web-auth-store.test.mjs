import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const store = require("../bin/web-auth-store.js");

/** Keeps scrypt cheap: these tests exercise the protocol, not the cost factor. */
const PARAMS = { cost: 16, keyLength: 32 };
const PASSWORD = "a-long-enough-password";

async function withStore(run) {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-auth-"));
  const options = { file: join(dir, "cuelo-auth.json"), env: {}, params: PARAMS };
  try {
    return await run(options);
  } finally {
    store.clearVerificationCache();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("starts unlocked when no credential file exists", async () => {
  await withStore(async (options) => {
    const status = store.getWebAuthStatus(options);
    assert.equal(status.enabled, false);
    assert.equal(status.configured, false);
    assert.equal(status.source, "none");
    assert.equal((await store.resolveWebAuthPolicy(options)).mode, "open");
  });
});

test("stores the password as a scrypt digest and never in plaintext", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);

    const contents = readFileSync(options.file, "utf8");
    assert.equal(contents.includes(PASSWORD), false);
    const parsed = JSON.parse(contents);
    assert.equal(parsed.password.algorithm, "scrypt");
    assert.ok(parsed.password.salt.length > 0);
    assert.ok(parsed.password.hash.length > 0);
  });
});

test("writes the credential file with owner-only permissions", { skip: process.platform === "win32" }, async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    assert.equal(statSync(options.file).mode & 0o777, 0o600);
  });
});

test("verifies the stored password and rejects everything else", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    assert.equal((await store.verifyWebPassword(PASSWORD, options)).ok, true);
    assert.equal((await store.verifyWebPassword(`${PASSWORD} `, options)).ok, false);
    assert.equal((await store.verifyWebPassword("", options)).ok, false);
    assert.equal((await store.verifyWebPassword(undefined, options)).ok, false);
  });
});

test("a fresh salt is drawn per password, so the same secret hashes differently", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const first = JSON.parse(readFileSync(options.file, "utf8")).password;
    store.setWebPassword(PASSWORD, options);
    const second = JSON.parse(readFileSync(options.file, "utf8")).password;

    assert.notEqual(first.salt, second.salt);
    assert.notEqual(first.hash, second.hash);
    assert.equal((await store.verifyWebPassword(PASSWORD, options)).ok, true);
  });
});

test("the lock can be switched off and back on without losing the password", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);

    const disabled = store.setWebPasswordEnabled(false, options);
    assert.equal(disabled.enabled, false);
    assert.equal(disabled.stored, true);
    assert.equal((await store.resolveWebAuthPolicy(options)).mode, "open");

    const enabled = store.setWebPasswordEnabled(true, options);
    assert.equal(enabled.enabled, true);
    assert.equal((await store.resolveWebAuthPolicy(options)).mode, "stored");
    assert.equal((await store.verifyWebPassword(PASSWORD, options)).ok, true);
  });
});

test("refuses to lock the server with no password to unlock it", async () => {
  await withStore(async (options) => {
    assert.throws(() => store.setWebPasswordEnabled(true, options), /Set a password/);
  });
});

test("clearing the password unlocks the server", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const status = store.clearWebPassword(options);

    assert.equal(status.configured, false);
    assert.equal(status.enabled, false);
    assert.equal((await store.resolveWebAuthPolicy(options)).mode, "open");
    assert.equal(readFileSync(options.file, "utf8").includes("\"password\""), false);
  });
});

test("CUELO_PASSWORD overrides the stored credential", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const env = { CUELO_PASSWORD: "from-the-environment" };

    const status = store.getWebAuthStatus({ ...options, env });
    assert.equal(status.source, "environment");
    assert.equal(status.managedByEnvironment, true);
    assert.equal(status.enabled, true);

    assert.equal((await store.verifyWebPassword("from-the-environment", { ...options, env })).ok, true);
    assert.equal((await store.verifyWebPassword(PASSWORD, { ...options, env })).ok, false);
  });
});

test("an unparsable credential file fails closed instead of unlocking the server", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    writeFileSync(options.file, "{ not json");

    assert.equal((await store.resolveWebAuthPolicy(options)).mode, "unavailable");
    assert.equal(store.getWebAuthStatus(options).unreadable, true);
  });
});

test("a locked config whose digest is unusable fails closed", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const config = JSON.parse(readFileSync(options.file, "utf8"));
    config.password.cost = 12345; // not a power of two
    writeFileSync(options.file, JSON.stringify(config));

    assert.equal((await store.resolveWebAuthPolicy(options)).mode, "unavailable");
  });
});

test("rejects passwords too short to be worth storing", async () => {
  assert.match(store.validatePassword("short"), /at least/);
  assert.match(store.validatePassword("        "), /whitespace/);
  assert.equal(store.validatePassword(undefined), "A password is required.");
  assert.equal(store.validatePassword(PASSWORD), null);
  await withStore(async (options) => {
    assert.throws(() => store.setWebPassword("short", options), /at least/);
  });
});

test("a recovery code sets a new password and is spent in the process", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);

    const issued = store.issueRecoveryCode(options);
    assert.equal(issued.ok, true);
    assert.match(issued.code, /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/);
    // The code itself is never persisted in the clear.
    assert.equal(readFileSync(options.file, "utf8").includes(issued.code), false);

    const result = store.consumeRecoveryCode(issued.code, "brand-new-password", options);
    assert.equal(result.ok, true);
    assert.equal((await store.verifyWebPassword("brand-new-password", options)).ok, true);
    assert.equal((await store.verifyWebPassword(PASSWORD, options)).ok, false);

    const replay = store.consumeRecoveryCode(issued.code, "another-password", options);
    assert.deepEqual(replay, { ok: false, reason: "no-code" });
  });
});

test("recovery codes are read back forgivingly", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const issued = store.issueRecoveryCode(options);

    const typed = issued.code.toLowerCase().replace(/-/g, " ");
    assert.equal(store.consumeRecoveryCode(typed, "brand-new-password", options).ok, true);
  });
});

test("wrong recovery codes never discard the pending one", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const issued = store.issueRecoveryCode(options);
    const before = readFileSync(options.file, "utf8");

    for (let attempt = 0; attempt < 20; attempt += 1) {
      assert.deepEqual(store.consumeRecoveryCode("0000-0000-0000", "brand-new-password", options), { ok: false, reason: "invalid-code" });
    }
    assert.equal(readFileSync(options.file, "utf8"), before);
    assert.equal((await store.verifyWebPassword(PASSWORD, options)).ok, true);
    assert.equal(store.consumeRecoveryCode(issued.code, "brand-new-password", options).ok, true);
  });
});

test("an expired recovery code is refused and discarded", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const issued = store.issueRecoveryCode(options);

    const later = issued.expiresAt + 1;
    assert.equal(store.consumeRecoveryCode(issued.code, "brand-new-password", { ...options, now: later }).reason, "expired");
    assert.equal(store.consumeRecoveryCode(issued.code, "brand-new-password", options).reason, "no-code");
    assert.equal((await store.verifyWebPassword(PASSWORD, options)).ok, true);
  });
});

test("a second request keeps the pending recovery code until it expires", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const start = 1_000_000;
    const issued = store.issueRecoveryCode({ ...options, now: start });
    // Also with the clock set back a little: the code still works then, so it must not be replaced.
    for (const now of [start - 1, start + 31_000, issued.expiresAt - 1]) {
      assert.deepEqual(store.issueRecoveryCode({ ...options, now }), { ok: false, reason: "pending", expiresAt: issued.expiresAt });
    }
    assert.equal(store.consumeRecoveryCode(issued.code, "short", { ...options, now: issued.expiresAt - 1 }).reason, "invalid-password");

    assert.equal(store.issueRecoveryCode({ ...options, now: issued.expiresAt }).ok, true);
  });
});

test("a recovery code stored by an older version is replaced, not trusted", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const config = JSON.parse(readFileSync(options.file, "utf8"));
    const old = { ...store.createDigest("ABCDEFGHJKMN", PARAMS), issuedAt: Date.now(), expiresAt: Date.now() + 60_000, attempts: 0 };
    writeFileSync(options.file, JSON.stringify({ ...config, recovery: old }));
    assert.equal(store.consumeRecoveryCode("ABCD-EFGH-JKMN", "brand-new-password", options).reason, "no-code");
    assert.equal(store.issueRecoveryCode(options).ok, true);
  });
});

test("setting a password invalidates a pending recovery code", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const issued = store.issueRecoveryCode(options);
    store.setWebPassword("a-different-password", options);

    assert.equal(store.consumeRecoveryCode(issued.code, "brand-new-password", options).reason, "no-code");
  });
});

test("a valid code still rejects an unacceptable new password, without being spent", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const issued = store.issueRecoveryCode(options);

    const result = store.consumeRecoveryCode(issued.code, "short", options);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "invalid-password");
    assert.equal(store.consumeRecoveryCode(issued.code, "brand-new-password", options).ok, true);
  });
});

test("resolves the credential path from the agent directory, and honours the override", async () => {
  assert.equal(
    store.resolveWebAuthFile({ PI_CODING_AGENT_DIR: "/srv/omp/agent" }),
    resolve("/srv/omp/agent", store.WEB_AUTH_FILENAME),
  );
  assert.equal(store.resolveWebAuthFile({ CUELO_AUTH_FILE: "/srv/creds.json" }), resolve("/srv/creds.json"));
  assert.match(store.resolveAgentDir({}), /\.omp[/\\]agent$/);
  assert.match(store.resolveAgentDir({ OMP_PROFILE: "work" }), /\.omp[/\\]profiles[/\\]work[/\\]agent$/);
  assert.match(store.resolveAgentDir({ OMP_PROFILE: "  " }), /\.omp[/\\]agent$/);
});

test("a new password replaces a credential file that cannot be parsed", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    writeFileSync(options.file, "{ not json");
    // Everything else refuses to touch a file it cannot read, so a mutation can
    // never silently drop a credential and unlock the server.
    assert.throws(() => store.setWebPasswordEnabled(false, options), /reset-password/);
    assert.throws(() => store.issueRecoveryCode(options), /reset-password/);

    // `cuelo --reset-password` is the way out, so it has to work here.
    const status = store.setWebPassword("a-replacement-password", options);
    assert.equal(status.enabled, true);
    assert.equal((await store.resolveWebAuthPolicy(options)).mode, "stored");
    assert.equal((await store.verifyWebPassword("a-replacement-password", options)).ok, true);
  });
});

test("adopts a pre-rename omp-web-auth.json once and keeps the lock", async () => {
  await withStore(async (options) => {
    const dir = resolve(options.file, "..");
    store.setWebPassword(PASSWORD, { ...options, file: join(dir, "omp-web-auth.json") });

    // Only the legacy file exists: reading it as "missing" would unlock the server.
    assert.equal((await store.resolveWebAuthPolicy(options)).mode, "stored");
    assert.equal((await store.verifyWebPassword(PASSWORD, options)).ok, true);
    assert.throws(() => statSync(join(dir, "omp-web-auth.json")), { code: "ENOENT" });
    assert.equal(statSync(options.file).isFile(), true);
  });
});

test("keeps the new credential file when a legacy one is also present", async () => {
  await withStore(async (options) => {
    const dir = resolve(options.file, "..");
    store.setWebPassword(PASSWORD, options);
    writeFileSync(join(dir, "omp-web-auth.json"), JSON.stringify({ version: 1, enabled: false }));

    assert.equal((await store.resolveWebAuthPolicy(options)).mode, "stored");
    assert.equal(statSync(join(dir, "omp-web-auth.json")).isFile(), true);
  });
});

test("wrong passwords spend a fixed budget, then nothing is checked until the window ends", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const start = 1_000_000;
    assert.deepEqual(await store.verifyWebPassword(PASSWORD, { ...options, now: start }), { ok: true });
    for (let guess = 0; guess < 10; guess += 1) {
      assert.deepEqual(await store.verifyWebPassword(`wrong-${guess}`, { ...options, now: start + guess }), { ok: false, reason: "invalid" });
    }

    // Even the right password is refused unchecked: a cache hit must not answer guesses for free.
    const refused = await store.verifyWebPassword(PASSWORD, { ...options, now: start + 30_000 });
    assert.deepEqual(refused, { ok: false, reason: "throttled", retryAfterMs: 30_000 });
    // Refusals are not counted, so hammering the endpoint does not push the window out.
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await store.verifyWebPassword(`more-${attempt}`, { ...options, now: start + 40_000 });
    }
    assert.deepEqual(await store.verifyWebPassword(PASSWORD, { ...options, now: start + 59_999 }), {
      ok: false, reason: "throttled", retryAfterMs: 1,
    });
    assert.deepEqual(await store.verifyWebPassword(PASSWORD, { ...options, now: start + 60_000 }), { ok: true });
  });
});

test("the environment password is held to the same failure budget", async () => {
  await withStore(async (options) => {
    const env = { CUELO_PASSWORD: "from-the-environment" };
    for (let guess = 0; guess < 10; guess += 1) {
      assert.equal((await store.verifyWebPassword(`wrong-${guess}`, { ...options, env, now: 5 })).ok, false);
    }
    const refused = await store.verifyWebPassword("from-the-environment", { ...options, env, now: 6 });
    assert.equal(refused.reason, "throttled");
  });
});

for (const mode of ["stored", "environment"]) {
  test(`a known client is not locked out by strangers, and its own wrong guesses are limited too (${mode} password)`, async () => {
    await withStore(async (base) => {
      store.setWebPassword(PASSWORD, base);
      const options = { ...base, now: 1000, env: mode === "environment" ? { CUELO_PASSWORD: PASSWORD } : {} };
      const token = store.knownClientToken(await store.resolveWebAuthPolicy(options));
      const known = { ...options, knownClientToken: token };
      for (let guess = 0; guess < 10; guess += 1) await store.verifyWebPassword(`wrong-${guess}`, options);

      // Nothing is cached yet, so the known client really has its password checked.
      assert.deepEqual(await store.verifyWebPassword(PASSWORD, known), { ok: true });
      for (const forged of [undefined, "", "x", token.slice(1)]) {
        assert.equal((await store.verifyWebPassword(PASSWORD, { ...options, knownClientToken: forged })).reason, "throttled");
      }
      // The token is not a login, and holding it does not allow unlimited guesses.
      for (let guess = 0; guess < 10; guess += 1) {
        assert.equal((await store.verifyWebPassword(`wrong-${guess}`, known)).reason, "invalid");
      }
      assert.equal((await store.verifyWebPassword(PASSWORD, known)).reason, "throttled");
    });
  });
}

test("strangers' checks in progress do not take the known client's place", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const policy = await store.resolveWebAuthPolicy(options);
    const checks = await Promise.all([
      store.verifyWebPassword("a-guess-one", { policy }),
      store.verifyWebPassword("a-guess-two", { policy }),
      store.verifyWebPassword(PASSWORD, { policy, knownClientToken: store.knownClientToken(policy) }),
    ]);
    assert.deepEqual(checks.map((check) => check.ok), [false, false, true]);
  });
});

test("the known-client token survives a re-read and changes with the password", async () => {
  await withStore(async (options) => {
    assert.equal(store.knownClientToken(await store.resolveWebAuthPolicy(options)), null);
    store.setWebPassword(PASSWORD, options);
    const token = store.knownClientToken(await store.resolveWebAuthPolicy(options));
    assert.equal(store.knownClientToken(await store.resolveWebAuthPolicy(options)), token);
    assert.equal(readFileSync(options.file, "utf8").includes(token), false);
    store.setWebPassword(PASSWORD, options);
    assert.notEqual(store.knownClientToken(await store.resolveWebAuthPolicy(options)), token);
  });
});

test("a successful check is cached only for the digest that accepted it", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    assert.equal((await store.verifyWebPassword(PASSWORD, options)).ok, true);
    // Another process (the launcher) replaces the password: the cached success must not carry over.
    const other = { ...options, file: `${options.file}.other` };
    store.setWebPassword("a-different-password", other);
    writeFileSync(options.file, readFileSync(other.file));
    assert.equal((await store.verifyWebPassword(PASSWORD, options)).ok, false);
    assert.equal((await store.verifyWebPassword("a-different-password", options)).ok, true);
  });
});

test("concurrent checks share one scrypt per candidate and cap distinct ones", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    // A resolved policy keeps every call synchronous up to the scrypt, so they really overlap.
    const locked = { ...options, policy: await store.resolveWebAuthPolicy(options) };
    const same = await Promise.all(Array.from({ length: 20 }, () => store.verifyWebPassword(PASSWORD, locked)));
    assert.deepEqual(same.map((check) => check.ok), Array(20).fill(true));

    store.clearVerificationCache();
    const distinct = await Promise.all(["a-guess-one", "a-guess-two", "a-guess-three", "a-guess-four"]
      .map((guess) => store.verifyWebPassword(guess, locked)));
    assert.deepEqual(distinct.map((check) => check.reason), ["invalid", "invalid", "throttled", "throttled"]);
    assert.equal(distinct[2].retryAfterMs, 1000);
  });
});

test("the request path reads the credential file without blocking calls", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const status = await store.getWebAuthStatusAsync(options);
    assert.deepEqual(status, store.getWebAuthStatus(options));
    writeFileSync(options.file, "{ not json");
    assert.equal((await store.resolveWebAuthPolicy(options)).mode, "unavailable");
    assert.equal((await store.getWebAuthStatusAsync(options)).unreadable, true);
  });
});

test("concurrent distinct guesses cannot overrun the failure budget", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const locked = { ...options, policy: await store.resolveWebAuthPolicy(options), now: 1000 };
    for (let guess = 0; guess < 9; guess += 1) {
      assert.equal((await store.verifyWebPassword(`wrong-${guess}`, locked)).reason, "invalid");
    }
    const last = await Promise.all(["last-guess-one", "last-guess-two"].map((guess) => store.verifyWebPassword(guess, locked)));
    assert.deepEqual(last.map((check) => check.reason), ["invalid", "throttled"]);
  });
});

test("a cached or shared success never carries over to a digest with other scrypt parameters", async () => {
  await withStore(async (options) => {
    store.setWebPassword(PASSWORD, options);
    const original = await store.resolveWebAuthPolicy(options);
    const recosted = { ...original, digest: { ...original.digest, cost: original.digest.cost * 2 } };
    assert.equal(store.verifyDigest(PASSWORD, recosted.digest), false);

    const together = await Promise.all([original, recosted].map((policy) => store.verifyWebPassword(PASSWORD, { policy })));
    assert.deepEqual(together.map((check) => check.ok), [true, false]);
    assert.equal((await store.verifyWebPassword(PASSWORD, { policy: recosted })).ok, false);
  });
});

/** A fresh copy of the store that binds `patches` as its `fs/promises` functions at load time. */
function loadStoreWith(patches) {
  const fsp = require("node:fs/promises");
  const storePath = require.resolve("../bin/web-auth-store.js");
  const cached = require.cache[storePath];
  const originals = Object.fromEntries(Object.keys(patches).map((name) => [name, fsp[name]]));
  Object.assign(fsp, patches);
  try {
    delete require.cache[storePath];
    const copy = require(storePath);
    assert.notEqual(copy, store);
    return copy;
  } finally {
    Object.assign(fsp, originals);
    require.cache[storePath] = cached;
  }
}

test("a reader that loses the legacy adoption race reads the adopted file instead of unlocking", async () => {
  await withStore(async (options) => {
    const dir = resolve(options.file, "..");
    store.setWebPassword(PASSWORD, { ...options, file: join(dir, "omp-web-auth.json") });

    // This copy's rename runs only after another reader has adopted the file.
    const { rename } = require("node:fs/promises");
    const racing = loadStoreWith({ rename: async (from, to) => {
      assert.equal(store.getWebAuthStatus(options).enabled, true);
      return rename(from, to);
    } });

    assert.equal((await racing.resolveWebAuthPolicy(options)).mode, "stored");
    assert.throws(() => statSync(join(dir, "omp-web-auth.json")), { code: "ENOENT" });
  });
});

test("a credential adopted between a failed read and the entry check is read, not reported unreadable", async () => {
  await withStore(async (options) => {
    const dir = resolve(options.file, "..");
    store.setWebPassword(PASSWORD, { ...options, file: join(dir, "omp-web-auth.json") });

    // Another reader adopts the legacy file right after this copy's first read of cuelo-auth.json failed.
    const { lstat } = require("node:fs/promises");
    let adopted = false;
    const racing = loadStoreWith({ lstat: async (path) => {
      if (!adopted && path === options.file) {
        adopted = true;
        store.adoptLegacyStateFile(options.file, "omp-web-auth.json");
      }
      return lstat(path);
    } });

    assert.equal((await racing.resolveWebAuthPolicy(options)).mode, "stored");
    assert.equal(adopted, true);
  });
});

test("adoption still replaces a current file that is a symlink to nothing", { skip: process.platform === "win32" }, async () => {
  await withStore(async (options) => {
    const dir = resolve(options.file, "..");
    // lib/session-archive.ts and lib/project-trust.ts rely on this for their own registries.
    const current = join(dir, "cuelo-archived.json");
    symlinkSync(join(dir, "missing-target.json"), current);
    writeFileSync(join(dir, "omp-web-archived.json"), JSON.stringify({ archived: ["old"] }));
    store.adoptLegacyStateFile(current, "omp-web-archived.json");
    assert.deepEqual(JSON.parse(readFileSync(current, "utf8")), { archived: ["old"] });
  });
});

test("a dangling current credential link is refused even when a readable legacy credential remains", { skip: process.platform === "win32" }, async () => {
  await withStore(async (options) => {
    const dir = resolve(options.file, "..");
    store.setWebPassword(PASSWORD, { ...options, file: join(dir, "omp-web-auth.json") });
    symlinkSync(join(dir, "missing-target.json"), options.file);

    assert.equal(store.getWebAuthStatus(options).unreadable, true);
    assert.equal((await store.resolveWebAuthPolicy(options)).mode, "unavailable");
    assert.equal(lstatSync(options.file).isSymbolicLink(), true);
    assert.equal(statSync(join(dir, "omp-web-auth.json")).isFile(), true);
  });
});

test("an adopted legacy credential that cannot be read fails closed on every request", { skip: process.platform === "win32" }, async () => {
  await withStore(async (options) => {
    const dir = resolve(options.file, "..");
    symlinkSync(join(dir, "missing-target.json"), join(dir, "omp-web-auth.json"));
    // The first request adopts the dangling link; the ones after it find it at the current path.
    for (let request = 0; request < 3; request += 1) {
      assert.equal((await store.resolveWebAuthPolicy(options)).mode, "unavailable");
    }
    assert.equal(store.getWebAuthStatus(options).unreadable, true);
  });
});

test("a dangling symlink at the sync launcher path or a custom path fails closed", { skip: process.platform === "win32" }, async () => {
  await withStore(async (options) => {
    const dir = resolve(options.file, "..");
    symlinkSync(join(dir, "missing-target.json"), join(dir, "omp-web-auth.json"));
    // The launcher's synchronous read does not adopt a link to nothing, but still refuses it.
    assert.equal(store.getWebAuthStatus(options).unreadable, true);
    assert.equal((await store.resolveWebAuthPolicy(options)).mode, "unavailable");

    const custom = { ...options, file: join(dir, "custom-auth.json") };
    symlinkSync(join(dir, "also-missing.json"), custom.file);
    assert.equal((await store.resolveWebAuthPolicy(custom)).mode, "unavailable");
    assert.equal(store.getWebAuthStatus(custom).unreadable, true);
  });
});

test("concurrent requests with no credential anywhere stay open without attempting a rename", async () => {
  await withStore(async (options) => {
    let renames = 0;
    const counting = loadStoreWith({ rename: async () => {
      renames += 1;
      throw new Error("no rename expected");
    } });
    const policies = await Promise.all(Array.from({ length: 10 }, () => counting.resolveWebAuthPolicy(options)));
    assert.deepEqual(policies.map((policy) => policy.mode), Array(10).fill("open"));
    assert.equal(renames, 0);
  });
});
