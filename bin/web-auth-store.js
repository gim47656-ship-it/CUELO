"use strict";

/**
 * Credential store for CUELO's password lock.
 *
 * The password protects a server that can run a high-privilege agent, so it is
 * never written to disk in a recoverable form: the file keeps a `scrypt` digest
 * plus the salt and cost parameters that produced it, and verification recomputes
 * the digest. Recovery codes are stored as a salted SHA-256 (see `recoveryCodeHash`).
 *
 * This module lives in `bin/` rather than `lib/` on purpose. Both halves of
 * CUELO need it — the launcher (`bin/cuelo.js`, plain Node CommonJS, before
 * Bun is even resolved) and the server (`proxy.ts` and the `/api/web-access`
 * routes) — and only `bin/` is part of the published npm `files` list. It
 * therefore stays dependency-free CommonJS that both runtimes can load.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createHash, createHmac, randomBytes, randomUUID, scrypt, scryptSync, timingSafeEqual } = require("node:crypto");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } = require("node:fs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { lstat, readFile, rename } = require("node:fs/promises");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { homedir } = require("node:os");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { basename, dirname, join, resolve } = require("node:path");

/** Basic Auth username CUELO accepts. The password is the only secret. */
const WEB_AUTH_USERNAME = "omp";

/** Credential filename, kept next to the agent configuration. */
const WEB_AUTH_FILENAME = "cuelo-auth.json";

/** Pre-rename credential filename (omp-web). Adopted once by `adoptLegacyStateFile`. */
const LEGACY_WEB_AUTH_FILENAME = "omp-web-auth.json";

/** Current on-disk schema version. */
const WEB_AUTH_VERSION = 1;

const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 256;

/**
 * scrypt cost. `cost` (N) 16384 with `blockSize` (r) 8 needs 16 MiB and lands
 * around 50 ms — expensive enough to make an intercepted digest impractical to
 * crack, cheap enough that a cold request pays it once (see `verifyWebPassword`,
 * which caches successful verifications).
 */
const SCRYPT_PARAMS = { algorithm: "scrypt", cost: 16384, blockSize: 8, parallelization: 1, keyLength: 64 };

/** Upper bounds applied to *stored* parameters, so a corrupt file cannot ask for gigabytes. */
const MAX_SCRYPT_COST = 1 << 20;
const MAX_SCRYPT_BLOCK_SIZE = 32;
const MAX_SCRYPT_PARALLELIZATION = 8;
const MAX_SCRYPT_KEY_LENGTH = 128;

/** Recovery codes are short-lived and single-use. */
const RECOVERY_CODE_TTL_MS = 10 * 60 * 1000;
/** Crockford base32 minus the ambiguous letters, so a code can be read off a console. */
const RECOVERY_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const RECOVERY_GROUPS = 3;
const RECOVERY_GROUP_LENGTH = 4;

const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Resolve omp's agent directory without importing the SDK.
 *
 * `@oh-my-pi/pi-utils` ships TypeScript sources and `bun:` builtins, so the
 * launcher cannot load it, and `proxy.ts` must not pull the SDK into its bundle.
 * This mirrors omp's default layout: an explicit `PI_CODING_AGENT_DIR` wins,
 * otherwise `~/.omp/agent` with `PI_CONFIG_DIR` and the active profile applied.
 * Anything more exotic (an XDG migration) is addressed with `CUELO_AUTH_FILE`.
 */
function resolveAgentDir(env = process.env) {
  if (env.PI_CODING_AGENT_DIR) return resolve(env.PI_CODING_AGENT_DIR);
  const configRoot = join(homedir(), env.PI_CONFIG_DIR || ".omp");
  const profile = normalizeProfileName(env.OMP_PROFILE !== undefined ? env.OMP_PROFILE : env.PI_PROFILE);
  return profile ? join(configRoot, "profiles", profile, "agent") : join(configRoot, "agent");
}

/** Profile names omp would reject are ignored here rather than thrown on: the CLI reports them. */
function normalizeProfileName(profile) {
  const normalized = typeof profile === "string" ? profile.trim() : "";
  if (!normalized || normalized === "default") return undefined;
  return PROFILE_NAME_RE.test(normalized) && !normalized.endsWith(".") ? normalized : undefined;
}

/** Absolute path of the credential file. `CUELO_AUTH_FILE` overrides the location entirely. */
function resolveWebAuthFile(env = process.env) {
  return env.CUELO_AUTH_FILE
    ? resolve(env.CUELO_AUTH_FILE)
    : join(resolveAgentDir(env), WEB_AUTH_FILENAME);
}

/** Reject passwords that cannot protect anything. Returns an error message, or null when acceptable. */
function validatePassword(password) {
  if (typeof password !== "string") return "A password is required.";
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `The password must be at least ${MIN_PASSWORD_LENGTH} characters long.`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `The password must be at most ${MAX_PASSWORD_LENGTH} characters long.`;
  }
  if (password.trim().length === 0) return "The password cannot be only whitespace.";
  return null;
}

function scryptOptions(params) {
  // maxmem must cover 128 * N * r * p; node's 32 MiB default is below what the
  // upper bounds allow, so it is derived rather than left implicit.
  const needed = 128 * params.cost * params.blockSize * params.parallelization;
  return {
    N: params.cost,
    r: params.blockSize,
    p: params.parallelization,
    maxmem: Math.max(needed * 2, 32 * 1024 * 1024),
  };
}

function isPowerOfTwo(value) {
  return Number.isInteger(value) && value > 1 && (value & (value - 1)) === 0;
}

/** A digest read back from disk is untrusted input: shape and cost are both checked. */
function isUsableDigest(digest) {
  return Boolean(digest)
    && typeof digest === "object"
    && digest.algorithm === "scrypt"
    && typeof digest.salt === "string" && digest.salt.length > 0
    && typeof digest.hash === "string" && digest.hash.length > 0
    && isPowerOfTwo(digest.cost) && digest.cost <= MAX_SCRYPT_COST
    && Number.isInteger(digest.blockSize) && digest.blockSize >= 1 && digest.blockSize <= MAX_SCRYPT_BLOCK_SIZE
    && Number.isInteger(digest.parallelization) && digest.parallelization >= 1
    && digest.parallelization <= MAX_SCRYPT_PARALLELIZATION
    && Number.isInteger(digest.keyLength) && digest.keyLength >= 16 && digest.keyLength <= MAX_SCRYPT_KEY_LENGTH;
}

/** Derive a storable digest. The plaintext is used here and nowhere else. */
function createDigest(secret, params = SCRYPT_PARAMS) {
  const resolved = { ...SCRYPT_PARAMS, ...params, algorithm: "scrypt" };
  const salt = randomBytes(16);
  const hash = scryptSync(secret, salt, resolved.keyLength, scryptOptions(resolved));
  return {
    ...resolved,
    salt: salt.toString("base64"),
    hash: hash.toString("base64"),
  };
}

/** Salt and expected hash of a usable digest, or null when `secret` or `digest` cannot be compared. */
function digestInputs(secret, digest) {
  if (typeof secret !== "string" || !isUsableDigest(digest)) return null;
  const salt = Buffer.from(digest.salt, "base64");
  const expected = Buffer.from(digest.hash, "base64");
  if (salt.length === 0 || expected.length !== digest.keyLength) return null;
  return { salt, expected };
}

/** Timing-safe digest comparison. Any malformed input verifies as `false`. */
function verifyDigest(secret, digest) {
  const inputs = digestInputs(secret, digest);
  if (!inputs) return false;
  try {
    const actual = scryptSync(secret, inputs.salt, digest.keyLength, scryptOptions(digest));
    return timingSafeEqual(actual, inputs.expected);
  } catch {
    return false;
  }
}

/** `verifyDigest` on the libuv thread pool, so a request never blocks the event loop on scrypt. */
function verifyDigestAsync(secret, digest) {
  const inputs = digestInputs(secret, digest);
  if (!inputs) return Promise.resolve(false);
  return new Promise((resolveVerified) => {
    scrypt(secret, inputs.salt, digest.keyLength, scryptOptions(digest), (error, actual) => {
      resolveVerified(!error && timingSafeEqual(actual, inputs.expected));
    });
  });
}

/** Stable, non-reversible identity of a digest and every parameter that verifies against it. */
function digestFingerprint(digest) {
  const { algorithm, salt, hash, cost, blockSize, parallelization, keyLength } = digest;
  return createHash("sha256")
    .update(JSON.stringify([algorithm, salt, hash, cost, blockSize, parallelization, keyLength]), "utf8")
    .digest("base64");
}

/** Whether `path` resolves to something, following symlinks: a dangling link counts as missing. */
function statusOf(path) {
  try {
    statSync(path);
    return "present";
  } catch (error) {
    if (error && error.code === "ENOENT") return "missing";
    throw error;
  }
}

/**
 * One-time adoption of a state file written under the pre-rename (omp-web) name.
 *
 * When `file` is missing and `<dir>/<legacyName>` exists, the legacy file is
 * renamed onto `file` in the same directory (atomic). Returns without doing
 * anything when `file` already exists or there is nothing to adopt. Any other
 * failure throws: a caller guarding a lock must fail closed instead of reading
 * "no file" and unlocking the server.
 */
function adoptLegacyStateFile(file, legacyName) {
  if (statusOf(file) === "present") return;
  const legacy = join(dirname(file), legacyName);
  if (statusOf(legacy) === "missing") return;
  try {
    renameSync(legacy, file);
  } catch (error) {
    // A concurrent process may have adopted it first.
    if (statusOf(file) === "present") return;
    throw error;
  }
}

function parseWebAuthState(contents) {
  try {
    const parsed = JSON.parse(contents);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { status: "unreadable", config: null };
    }
    return { status: "ok", config: parsed };
  } catch {
    return { status: "unreadable", config: null };
  }
}

const UNREADABLE_STATE = Object.freeze({ status: "unreadable", config: null });
const MISSING_STATE = Object.freeze({ status: "missing", config: null });

/**
 * `readFile` throws ENOENT both when nothing is at `path` and when a symlink
 * there points nowhere. Only the first means "no lock configured"; the second
 * is a credential that cannot be read, so it must fail closed.
 */
function entryMissingSync(path) {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if (error && error.code === "ENOENT") return true;
    throw error;
  }
}

async function entryMissing(path) {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if (error && error.code === "ENOENT") return true;
    throw error;
  }
}

/**
 * The state at `file`, or null when no directory entry exists there at all.
 *
 * An entry that appears between a failed read and the `lstat` is read once
 * more: it may be a credential another reader just adopted, or a symlink to
 * nothing, and only a second failed read says it is the latter.
 */
function readStateFileSync(file) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return parseWebAuthState(readFileSync(file, "utf8"));
    } catch (error) {
      if (!error || error.code !== "ENOENT") return UNREADABLE_STATE;
    }
    try {
      if (entryMissingSync(file)) return null;
    } catch {
      return UNREADABLE_STATE;
    }
  }
  return UNREADABLE_STATE;
}

async function readStateFile(file) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return parseWebAuthState(await readFile(file, "utf8"));
    } catch (error) {
      if (!error || error.code !== "ENOENT") return UNREADABLE_STATE;
    }
    try {
      if (await entryMissing(file)) return null;
    } catch {
      return UNREADABLE_STATE;
    }
  }
  return UNREADABLE_STATE;
}

function readWebAuthState(file = resolveWebAuthFile()) {
  if (basename(file) !== WEB_AUTH_FILENAME) return readStateFileSync(file) ?? MISSING_STATE;
  try {
    // A symlink to nothing at the current path is a broken credential to refuse,
    // never a gap to fill with the legacy one (the shared helper follows links).
    if (entryMissingSync(file)) adoptLegacyStateFile(file, LEGACY_WEB_AUTH_FILENAME);
  } catch {
    return UNREADABLE_STATE;
  }
  const current = readStateFileSync(file);
  if (current) return current;
  try {
    // Adoption skips a legacy symlink to nothing; it is still a credential nobody can read.
    if (!entryMissingSync(join(dirname(file), LEGACY_WEB_AUTH_FILENAME))) return UNREADABLE_STATE;
  } catch {
    return UNREADABLE_STATE;
  }
  // Another process may have adopted the legacy file since the read above.
  return readStateFileSync(file) ?? MISSING_STATE;
}

/**
 * `readWebAuthState` without blocking the event loop: the request path reads the
 * credential file on every check, so the common cases cost one read and no write.
 *
 * Adoption is a single atomic rename, so at every instant the credential is at
 * the legacy path or the current one. "Missing" is therefore answered only when
 * the current path is empty, then the legacy path, then the current path again
 * (a concurrent reader may have adopted it in between). Anything else that
 * leaves no readable credential fails closed.
 */
async function readWebAuthStateAsync(file = resolveWebAuthFile()) {
  const current = await readStateFile(file);
  if (current) return current;
  if (basename(file) !== WEB_AUTH_FILENAME) return MISSING_STATE;

  const legacy = join(dirname(file), LEGACY_WEB_AUTH_FILENAME);
  try {
    if (await entryMissing(legacy)) return (await readStateFile(file)) ?? MISSING_STATE;
  } catch {
    return UNREADABLE_STATE;
  }
  try {
    await rename(legacy, file);
  } catch {
    // A concurrent reader may have adopted it first; the read below decides.
  }
  return (await readStateFile(file)) ?? UNREADABLE_STATE;
}

/**
 * Replace the credential file atomically, never widening its permissions.
 *
 * `lib/atomic-file.ts` does the same for the server half; the launcher cannot
 * import TypeScript, so the few lines are repeated here rather than adding a
 * build step to `bin/`.
 */
function writeWebAuthConfig(config, file = resolveWebAuthFile()) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempPath = join(dir, `.${basename(file)}-${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    renameSync(tempPath, file);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // The temp file was never created, or is already gone.
    }
    throw error;
  }
}

/**
 * The config to build the next write on top of.
 *
 * An unreadable file normally throws rather than being silently discarded — a
 * mutation that dropped a credential it could not parse would unlock the
 * server. `setWebPassword` is the deliberate exception (`replaceUnreadable`):
 * it writes a complete config, so nothing is lost, and it is the escape hatch
 * `cuelo --reset-password` needs when the file has been corrupted.
 */
function currentConfig(file, { replaceUnreadable = false } = {}) {
  const state = readWebAuthState(file);
  if (state.status === "unreadable") {
    if (replaceUnreadable) return { version: WEB_AUTH_VERSION };
    throw new Error(`The CUELO credential file at ${file} could not be read. Run \`cuelo --reset-password\` to replace it.`);
  }
  return state.config ?? { version: WEB_AUTH_VERSION };
}

function environmentPassword(env = process.env) {
  const password = env.CUELO_PASSWORD;
  return typeof password === "string" && password.length > 0 ? password : null;
}

/** Policy for a credential file already read, when `CUELO_PASSWORD` is not set. */
function policyFromState(state, file) {
  if (state.status === "missing") return { mode: "open", file };
  if (state.status === "unreadable") return { mode: "unavailable", file };

  const config = state.config;
  if (config.enabled !== true) return { mode: "open", file };
  if (!isUsableDigest(config.password)) {
    // Locked with no usable credential: nobody could authenticate, so refusing
    // is the only honest answer. `--reset-password` or `/recover` clears it.
    return { mode: "unavailable", file };
  }
  return { mode: "stored", digest: config.password, file };
}

/**
 * What the lock currently is, from the server's point of view.
 *
 * `mode` drives every caller: `open` lets requests through, `environment` and
 * `stored` demand credentials, `unavailable` fails closed.
 */
async function resolveWebAuthPolicy(options = {}) {
  const env = options.env ?? process.env;
  const file = options.file ?? resolveWebAuthFile(env);

  const fromEnvironment = environmentPassword(env);
  if (fromEnvironment) return { mode: "environment", password: fromEnvironment, file };
  return policyFromState(await readWebAuthStateAsync(file), file);
}

function statusFromState(state, env, file) {
  const fromEnvironment = environmentPassword(env);
  const config = state.config ?? {};
  const storedPassword = isUsableDigest(config.password);

  return {
    enabled: Boolean(fromEnvironment) || (state.status === "ok" && config.enabled === true && storedPassword),
    configured: Boolean(fromEnvironment) || storedPassword,
    stored: storedPassword,
    source: fromEnvironment ? "environment" : storedPassword ? "stored" : "none",
    managedByEnvironment: Boolean(fromEnvironment),
    unreadable: state.status === "unreadable",
    username: WEB_AUTH_USERNAME,
    updatedAt: typeof config.updatedAt === "string" ? config.updatedAt : null,
    file,
  };
}

/** Human-readable state for the settings UI and the launcher. */
function getWebAuthStatus(options = {}) {
  const env = options.env ?? process.env;
  const file = options.file ?? resolveWebAuthFile(env);
  return statusFromState(readWebAuthState(file), env, file);
}

/** `getWebAuthStatus` for request handlers, which must not block the event loop on the file read. */
async function getWebAuthStatusAsync(options = {}) {
  const env = options.env ?? process.env;
  const file = options.file ?? resolveWebAuthFile(env);
  return statusFromState(await readWebAuthStateAsync(file), env, file);
}

/**
 * Verification cache.
 *
 * `proxy.ts` runs on every request — including SSE reconnects and the sidebar's
 * running-session poll — and scrypt is deliberately slow. Only *successful*
 * verifications are cached, at most `VERIFICATION_CACHE_MAX_ENTRIES` of them,
 * and each entry is keyed by the digest that accepted it: the policy is read
 * again on every request, so changing or clearing the password — in this
 * process or from the launcher — leaves every older entry unreachable.
 */
const verificationCache = new Map();
const VERIFICATION_CACHE_TTL_MS = 5 * 60 * 1000;
const VERIFICATION_CACHE_MAX_ENTRIES = 32;

function cacheKey(secret, fingerprint) {
  return createHash("sha256").update(`${fingerprint}:${secret}`, "utf8").digest("base64");
}

function readVerificationCache(key) {
  const entry = verificationCache.get(key);
  if (!entry) return false;
  if (entry <= Date.now()) {
    verificationCache.delete(key);
    return false;
  }
  return true;
}

function writeVerificationCache(key) {
  if (verificationCache.size >= VERIFICATION_CACHE_MAX_ENTRIES) {
    const now = Date.now();
    for (const [existing, expiresAt] of verificationCache) {
      if (expiresAt <= now) verificationCache.delete(existing);
    }
    if (verificationCache.size >= VERIFICATION_CACHE_MAX_ENTRIES) {
      verificationCache.delete(verificationCache.keys().next().value);
    }
  }
  verificationCache.set(key, Date.now() + VERIFICATION_CACHE_TTL_MS);
}

/**
 * Failed-guess budget.
 *
 * At most `FAILURE_BUDGET` wrong passwords are checked per fixed
 * `FAILURE_WINDOW_MS` window; past that every credential check answers
 * `throttled` until the window ends. The proxy sees no trustworthy client
 * address (`X-Forwarded-For` is caller-supplied), so all unknown clients share
 * one budget. A client that presents the known-client token, which only a
 * successful login hands out, spends a separate one: strangers guessing
 * passwords cannot lock out a browser that has signed in before. The token
 * never replaces the password.
 * Throttled checks are not counted, so refusals never extend the lockout, and
 * the budget is consulted before the success cache so a throttled caller cannot
 * use cache hits to test guesses for free.
 *
 * Distinct uncached verifications are capped, per budget, at `MAX_VERIFICATIONS_IN_FLIGHT`
 * (each scrypt holds 16 MiB on the thread pool); identical ones — a browser
 * loading a page with the same header on every request — share one.
 */
const FAILURE_WINDOW_MS = 60 * 1000;
const FAILURE_BUDGET = 10;
const MAX_VERIFICATIONS_IN_FLIGHT = 2;
const BUSY_RETRY_AFTER_MS = 1000;
const freshFailureWindows = () => ({
  unknown: { startedAt: -Infinity, count: 0 },
  known: { startedAt: -Infinity, count: 0 },
});
let failureWindows = freshFailureWindows();
const verificationsInFlight = { unknown: new Map(), known: new Map() };

/** How long until another guess may be checked, counting `pending` checks already admitted against the budget. */
function throttledForMs(client, now, pending = 0) {
  const failureWindow = failureWindows[client];
  const elapsed = now - failureWindow.startedAt;
  if (elapsed >= FAILURE_WINDOW_MS || failureWindow.count + pending < FAILURE_BUDGET) return 0;
  return FAILURE_WINDOW_MS - elapsed;
}

function recordFailure(client, now) {
  if (now - failureWindows[client].startedAt >= FAILURE_WINDOW_MS) failureWindows[client] = { startedAt: now, count: 0 };
  failureWindows[client].count += 1;
}

/** Drop cached verifications and the failed-guess budgets. Called after any credential change in this process. */
function clearVerificationCache() {
  verificationCache.clear();
  failureWindows = freshFailureWindows();
}

function constantTimeStringEqual(actual, expected) {
  // Hashing first keeps the comparison constant-time regardless of length.
  const actualHash = createHash("sha256").update(actual, "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(actualHash, expectedHash);
}

/** Keys the token of a `CUELO_PASSWORD` server: a token derived from that password alone could be guessed offline. */
const environmentTokenKey = randomBytes(32);

/**
 * The token a client keeps after a successful login (see the failed-guess
 * budget). It is derived from the secret digest, so it survives a restart and
 * stops matching when the password changes; with `CUELO_PASSWORD` it lasts for
 * this process. Null when the policy has no credential.
 */
function knownClientToken(policy) {
  if (policy.mode === "stored") {
    return createHmac("sha256", Buffer.from(policy.digest.hash, "base64"))
      .update(`known-client:${digestFingerprint(policy.digest)}`, "utf8").digest("base64url");
  }
  if (policy.mode === "environment") {
    return createHmac("sha256", environmentTokenKey).update(`known-client:${policy.password}`, "utf8").digest("base64url");
  }
  return null;
}

const VALID = Object.freeze({ ok: true });
const INVALID = Object.freeze({ ok: false, reason: "invalid" });

function throttled(retryAfterMs) {
  return { ok: false, reason: "throttled", retryAfterMs };
}

/**
 * One scrypt check, shared by concurrent callers with the same candidate and
 * digest. A new check is admitted only while the budget still has room for it
 * on top of the checks already running.
 */
function verifyStoredDigest(key, password, digest, client, now) {
  const inFlight = verificationsInFlight[client];
  const shared = inFlight.get(key);
  if (shared) return shared;
  if (inFlight.size >= MAX_VERIFICATIONS_IN_FLIGHT) return throttled(BUSY_RETRY_AFTER_MS);
  const retryAfterMs = throttledForMs(client, now, inFlight.size);
  if (retryAfterMs > 0) return throttled(retryAfterMs);
  const pending = verifyDigestAsync(password, digest)
    .then((verified) => {
      if (!verified) {
        recordFailure(client, now);
        return INVALID;
      }
      writeVerificationCache(key);
      return VALID;
    })
    .finally(() => inFlight.delete(key));
  inFlight.set(key, pending);
  return pending;
}

/**
 * Check a candidate password against whichever credential is in force.
 *
 * Answers `invalid` when the lock is off — callers decide whether an unlocked
 * server should let the request through; this answers "are these credentials
 * valid", not "is this request allowed". `throttled` means the guess was not
 * checked at all (see the failed-guess budget above).
 */
async function verifyWebPassword(password, options = {}) {
  if (typeof password !== "string" || password.length === 0) return INVALID;
  const policy = options.policy ?? await resolveWebAuthPolicy(options);
  if (policy.mode !== "environment" && policy.mode !== "stored") return INVALID;

  const now = options.now ?? Date.now();
  const client = typeof options.knownClientToken === "string"
    && constantTimeStringEqual(options.knownClientToken, knownClientToken(policy)) ? "known" : "unknown";
  const retryAfterMs = throttledForMs(client, now);
  if (retryAfterMs > 0) return throttled(retryAfterMs);

  if (policy.mode === "environment") {
    if (constantTimeStringEqual(password, policy.password)) return VALID;
    recordFailure(client, now);
    return INVALID;
  }

  const key = cacheKey(password, digestFingerprint(policy.digest));
  if (readVerificationCache(key)) return VALID;
  return verifyStoredDigest(key, password, policy.digest, client, now);
}

function timestamp() {
  return new Date().toISOString();
}

/**
 * Store a new password and turn the lock on.
 *
 * Any pending recovery code is dropped: whoever set this password no longer
 * needs one, and a stale code must not outlive the credential it was minted for.
 */
function setWebPassword(password, options = {}) {
  const file = options.file ?? resolveWebAuthFile(options.env ?? process.env);
  const invalid = validatePassword(password);
  if (invalid) throw new Error(invalid);

  const config = currentConfig(file, { replaceUnreadable: true });
  writeWebAuthConfig({
    ...config,
    version: WEB_AUTH_VERSION,
    enabled: true,
    password: createDigest(password, options.params),
    updatedAt: timestamp(),
    recovery: undefined,
  }, file);
  clearVerificationCache();
  return getWebAuthStatus({ ...options, file });
}

/** Turn the lock on or off without touching the stored digest. */
function setWebPasswordEnabled(enabled, options = {}) {
  const file = options.file ?? resolveWebAuthFile(options.env ?? process.env);
  const config = currentConfig(file);
  if (enabled && !isUsableDigest(config.password)) {
    throw new Error("Set a password before enabling password access.");
  }

  writeWebAuthConfig({ ...config, version: WEB_AUTH_VERSION, enabled: Boolean(enabled) }, file);
  clearVerificationCache();
  return getWebAuthStatus({ ...options, file });
}

/** Forget the password entirely, leaving the server unlocked. */
function clearWebPassword(options = {}) {
  const file = options.file ?? resolveWebAuthFile(options.env ?? process.env);
  const config = currentConfig(file);
  writeWebAuthConfig({
    ...config,
    version: WEB_AUTH_VERSION,
    enabled: false,
    password: undefined,
    recovery: undefined,
    updatedAt: timestamp(),
  }, file);
  clearVerificationCache();
  return getWebAuthStatus({ ...options, file });
}

function formatRecoveryCode(bytes) {
  let code = "";
  for (let index = 0; index < RECOVERY_GROUPS * RECOVERY_GROUP_LENGTH; index += 1) {
    if (index > 0 && index % RECOVERY_GROUP_LENGTH === 0) code += "-";
    code += RECOVERY_ALPHABET[bytes[index] % RECOVERY_ALPHABET.length];
  }
  return code;
}

/**
 * Canonical form of a typed code: case and the Crockford look-alikes are
 * forgiven, so a code copied off a console cannot fail on `O` versus `0`.
 */
function normalizeRecoveryCode(code) {
  if (typeof code !== "string") return "";
  return code
    .toUpperCase()
    .replace(/[OQ]/g, "0")
    .replace(/[IL]/g, "1")
    .replace(/U/g, "V")
    .replace(/[^0-9A-Z]/g, "");
}

/**
 * Salted SHA-256 of a recovery code. A code is 60 random bits that live for ten
 * minutes, far beyond guessing even with the file in hand, so it needs neither
 * scrypt (which would let unauthenticated requests hold the event loop) nor an
 * attempt limit (which would let anyone discard the owner's code).
 */
function recoveryCodeHash(code, salt) {
  return createHash("sha256").update(`${salt}:${normalizeRecoveryCode(code)}`, "utf8").digest("base64");
}

/** The stored recovery code when it has the current format, expired or not. */
function storedRecovery(config) {
  const recovery = config.recovery;
  return recovery && typeof recovery === "object" && recovery.algorithm === "sha256"
    && typeof recovery.salt === "string" && typeof recovery.hash === "string"
    && Number.isFinite(recovery.expiresAt)
    ? recovery
    : null;
}

/**
 * Mint a one-time recovery code.
 *
 * The caller is expected to print it on the server's own console — the code is
 * the proof that whoever is resetting the password can see that console. It is
 * returned here, never persisted in the clear, and stored only as a digest.
 * While a code is valid no other is minted: anyone can ask for one, and a new
 * code would invalidate the one the owner is typing.
 */
function issueRecoveryCode(options = {}) {
  const file = options.file ?? resolveWebAuthFile(options.env ?? process.env);
  const now = options.now ?? Date.now();
  const config = currentConfig(file);
  const pending = storedRecovery(config);
  if (pending && pending.expiresAt > now) {
    return { ok: false, reason: "pending", expiresAt: pending.expiresAt };
  }

  // Rejection sampling would be overkill: the alphabet has 32 symbols and a
  // byte is reduced modulo 32, which is exact.
  const code = formatRecoveryCode(randomBytes(RECOVERY_GROUPS * RECOVERY_GROUP_LENGTH));
  const expiresAt = now + RECOVERY_CODE_TTL_MS;
  const salt = randomBytes(16).toString("base64");
  writeWebAuthConfig({
    ...config,
    version: WEB_AUTH_VERSION,
    recovery: { algorithm: "sha256", salt, hash: recoveryCodeHash(code, salt), expiresAt },
  }, file);

  return { ok: true, code, expiresAt };
}

/**
 * Spend a recovery code and set a new password.
 *
 * The code is cleared once it succeeds or expires. A wrong guess changes
 * nothing (see `recoveryCodeHash`).
 */
function consumeRecoveryCode(code, password, options = {}) {
  const file = options.file ?? resolveWebAuthFile(options.env ?? process.env);
  const now = options.now ?? Date.now();
  const config = currentConfig(file);
  const pending = storedRecovery(config);

  if (!pending) return { ok: false, reason: "no-code" };
  if (pending.expiresAt <= now) {
    writeWebAuthConfig({ ...config, recovery: undefined }, file);
    return { ok: false, reason: "expired" };
  }
  if (!constantTimeStringEqual(recoveryCodeHash(code, pending.salt), pending.hash)) {
    return { ok: false, reason: "invalid-code" };
  }

  // The password is validated only once the code is known good, so a caller
  // cannot use validation errors to probe whether a code was correct.
  const invalid = validatePassword(password);
  if (invalid) return { ok: false, reason: "invalid-password", message: invalid };

  return { ok: true, status: setWebPassword(password, { ...options, file }) };
}

module.exports = {
  MIN_PASSWORD_LENGTH,
  RECOVERY_CODE_TTL_MS,
  WEB_AUTH_FILENAME,
  WEB_AUTH_USERNAME,
  adoptLegacyStateFile,
  clearVerificationCache,
  clearWebPassword,
  consumeRecoveryCode,
  createDigest,
  getWebAuthStatus,
  getWebAuthStatusAsync,
  issueRecoveryCode,
  knownClientToken,
  normalizeRecoveryCode,
  readWebAuthState,
  resolveAgentDir,
  resolveWebAuthFile,
  resolveWebAuthPolicy,
  setWebPassword,
  setWebPasswordEnabled,
  validatePassword,
  verifyDigest,
  verifyWebPassword,
};
