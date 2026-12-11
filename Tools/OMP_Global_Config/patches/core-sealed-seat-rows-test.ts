// Run against an isolated, patched OMP_CORE_PATCH_TARGET. No vault or network is used.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import { corePatchTargetFiles, forkBuild } from "./apply-core-patch.mjs";

// SHA-256 of sqlite-credential-store.ts from the pristine npm packages.
const pristineHashes: Record<string, string> = {
	"19.3.0": "91c63914d01ff9959b5e1f592b0495a1f255407cbcdca4b3cdfc91220b8778d2",
	"19.4.0": "dda4f4df957a492c7607cfa4dff35c8bc69233333200ac8bb63c90e6f1b25203",
};

const core = process.env.OMP_CORE_PATCH_TARGET;
if (!core) throw new Error("OMP_CORE_PATCH_TARGET must point to an isolated core copy");
const auth = join(core, "../pi-ai/src/auth");
const { CredentialCipher } = await import(join(auth, "credential-cipher.ts"));
const { SqliteAuthCredentialStore } = await import(join(auth, "sqlite-credential-store.ts"));
const provider = "anthropic";
const login = {
	type: "oauth" as const,
	access: "fixture-access",
	refresh: "fixture-refresh",
	expires: Date.now() + 86_400_000,
	email: "seat@example.test",
	accountId: "fixture-seat",
	orgId: "fixture-org",
};

let failures = 0;
async function check(label: string, run: () => void | Promise<void>) {
	try {
		await run();
		console.log(`PASS ${label}`);
	} catch (error) {
		failures++;
		console.error(`FAIL ${label}`, error);
	}
}

for (const encrypt of [false, true]) {
	const mode = encrypt ? "sealed" : "plaintext";
	async function withTombstone(run: (store: InstanceType<typeof SqliteAuthCredentialStore>, db: Database, id: number) => void | Promise<void>) {
		using db = new Database(":memory:");
		const cipher = new CredentialCipher(new Uint8Array(32).fill(7));
		const store = new SqliteAuthCredentialStore(db, { cipher, encrypt, borrowConnection: true });
		try {
			const [{ id }] = await store.upsertAuthCredential(provider, login);
			assert.equal(await store.deleteAuthCredential(id, "oauth refresh failed: invalid_grant"), true);
			const row = db.query<{ data: string; salt: string | null }, [number]>("SELECT data, salt FROM auth_credentials WHERE id = ?").get(id);
			assert.ok(row);
			assert.equal(row.salt !== null, encrypt);
			assert.equal(row.data.includes(login.access), !encrypt);
			await run(store, db, id);
		} finally {
			store.close();
		}
	}

	await check(`${mode}: an auth-failed tombstone keeps its seat until an active row supersedes it`, () =>
		withTombstone((store, db, id) => {
			assert.deepEqual(store.listOAuthSeatHolderIds(provider), [id]);
			// Simulate a persisted active replacement before the normal upsert purge runs.
			db.run("INSERT INTO auth_credentials (provider, credential_type, data, salt, identity_key) SELECT provider, credential_type, data, salt, identity_key FROM auth_credentials WHERE id = ?", [id]);
			assert.deepEqual(store.listOAuthSeatHolderIds(provider), []);
		}));

	await check(`${mode}: same-account re-login revives the original row`, () =>
		withTombstone(async (store, db, id) => {
			const relogin = { ...login, access: "fixture-relogin" };
			assert.deepEqual((await store.upsertAuthCredential(provider, relogin)).map((row: { id: number }) => row.id), [id]);
			assert.deepEqual(store.listAuthCredentials(provider)[0]?.credential, relogin);
			assert.deepEqual(await store.listDisabledCredentials(provider), []);
			const row = db.query<{ data: string; salt: string | null }, [number]>("SELECT data, salt FROM auth_credentials WHERE id = ?").get(id);
			assert.ok(row);
			assert.equal(row.salt !== null, encrypt);
			assert.equal(row.data.includes(relogin.access), !encrypt);
		}));
}

// Independent copies of the 0.10.403 bodies, not derived from today's patch definitions.
const legacySeats = `	/**
	 * CUELO: ids of \`provider\` tombstones that keep their account seat — auth failures whose
	 * identity no active row has taken over (the superseded-tombstone purge's own rule).
	 */
	listOAuthSeatHolderIds(provider: string): number[] {
		const active: AuthCredential[] = [];
		for (const row of this.#listActiveByProviderStmt.all(provider) as AuthRow[]) {
			const credential = deserializeCredential(row);
			if (credential?.type === "oauth") active.push(credential);
		}
		const ids: number[] = [];
		for (const row of this.#listDisabledByProviderStmt.all(provider) as AuthRow[]) {
			if (!holdsOAuthSeat(row)) continue;
			const credential = deserializeCredential(row);
			if (credential === null) continue;
			const identityKey = resolveRowCredentialIdentityKey(provider, row);
			if (active.some(current => matchesReplacementCredential(provider, credential, identityKey, current))) continue;
			ids.push(row.id);
		}
		return ids;
	}

`;
const legacySealedWrite = `this.#updateRow(row.id, serialized);
					const revived = this.#db.query("UPDATE auth_credentials SET disabled_cause = NULL WHERE id = ? AND disabled_cause IS NOT NULL").run(row.id);`;
const legacyRevive = `			// CUELO: an auth-failed account that logs in again revives its own tombstone in place
			// instead of getting a new row, so its credential id, account seat and the session pins
			// that name it survive re-authentication. Upstream's replacement matcher decides identity:
			// another member of the same org never claims the row. Blocks on the id stay as they were.
			if (targetId === null && item.type === "oauth") {
				for (const row of this.#listDisabledByProviderStmt.all(providerName) as AuthRow[]) {
					if (!holdsOAuthSeat(row)) continue;
					const identityKey = resolveRowCredentialIdentityKey(providerName, row);
					if (!matchesReplacementCredential(providerName, deserializeCredential(row), identityKey, item)) continue;
					${legacySealedWrite}
					if (revived.changes > 0) {
						targetId = row.id;
						break;
					}
				}
			}

`;

// Text-only patcher fixture: the three anchor excerpts from OMP 19.2.1
// (@oh-my-pi/pi-ai, sqlite-credential-store.ts, MIT). No runnable upstream file is needed.
const disabledList = "\tasync listDisabledCredentials(provider?: string): Promise<DisabledCredentialSummary[]> {\n";
const oldInsert = "\t\t\tif (targetId === null) {\n\t\t\t\tconst row = this.#insertStmt.get(\n";
const oldStorePrefix = "\n/**\n * Whether upserting `incoming` replaces the active row holding `existing` (stored\n */\nexport function matchesReplacementCredential(\n\n";
const oldStoreRegions = `${disabledList}
				this.#deleteStmt.run("replaced by newer credential", row.id);
			}

${oldInsert}`;
const oldRevive = legacyRevive.replace(legacySealedWrite, () => `const revived = this.#db
						.query(
							\`UPDATE auth_credentials SET credential_type = ?, data = ?, identity_key = ?, disabled_cause = NULL, updated_at = \${SQLITE_NOW_EPOCH} WHERE id = ? AND disabled_cause IS NOT NULL\`,
						)
						.run(serialized.credentialType, serialized.data, serialized.identityKey, row.id) as { changes: number };`);

await check("Node CLI upgrades 0.10.403 and preserves the pre-encryption patch variant", () => {
	const root = mkdtempSync(join(tmpdir(), "omp-sealed-seat-"));
	const target = join(root, "pi-coding-agent");
	const home = join(root, "home");
	const emptyHome = join(root, "revert-home");
	const storePath = "../pi-ai/src/auth/sqlite-credential-store.ts";
	const file = join(target, storePath);
	const patcher = join(import.meta.dirname, "apply-core-patch.mjs");
	function node(args: string[], exit: number, patchHome = home) {
		const result = spawnSync("node", [patcher, ...args], {
			encoding: "utf8",
			env: { ...process.env, HOME: patchHome, USERPROFILE: patchHome, OMP_CORE_PATCH_TARGET: target },
		});
		if (result.error) throw result.error;
		assert.equal(result.status, exit, `${args.join(" ") || "apply"}: signal=${result.signal}\n${result.stdout}${result.stderr}`);
		assert.doesNotMatch(result.stdout, /^  (?:anchor-lost|ambiguous|missing-file) +/m);
		return result.stdout.split(/\r?\n/).map(line => line.trim().split(/\s+/));
	}
	const statuses = (rows: string[][]) => rows
		.filter(([status, path]) => path === storePath && /^(?:applied|appliable|legacy)$/.test(status))
		.map(([status]) => status)
		.sort();
	try {
		mkdirSync(home, { recursive: true });
		mkdirSync(emptyHome);
		// A fork build cannot be patched or reverted. This case tests the patcher, so it then starts from the pristine npm core
		// and applies once to reach the patched state the installed core is in otherwise.
		const fork = forkBuild(core);
		const origin = fork ? process.env.CUELO_CI_PATCHER_PRISTINE || process.env.OMP_CORE_PATCH_BACKUP : core;
		assert.ok(origin && !forkBuild(origin), "CUELO_CI_PATCHER_PRISTINE must name the patchable npm core for a fork build");
		for (const relative of corePatchTargetFiles()) {
			const source = join(origin, relative);
			if (!existsSync(source)) continue;
			const dest = join(target, relative);
			mkdirSync(dirname(dest), { recursive: true });
			copyFileSync(source, dest);
		}
		if (fork) node([], 0);
		const patched = readFileSync(file, "utf8");
		node(["--revert"], 0, emptyHome);
		const pristine = readFileSync(file);
		let fixture = pristine.toString("utf8");
		for (const [anchor, body] of [
			[disabledList, legacySeats],
			["\t\t\tif (targetId === null) this.#insertRow(providerName, serialized);", legacyRevive],
		]) {
			assert.equal(fixture.split(anchor).length, 2, `unique fixture anchor: ${anchor}`);
			fixture = fixture.replace(anchor, () => body + anchor);
		}
		writeFileSync(file, fixture);
		assert.deepEqual(statuses(node(["--check"], 1)), ["appliable", "legacy", "legacy"]);
		node([], 0);
		const upgraded = readFileSync(file, "utf8");
		assert.equal(upgraded, patched);
		assert.ok(!upgraded.includes(legacySeats) && !upgraded.includes(legacyRevive));
		assert.deepEqual(statuses(node(["--check"], 0)), ["applied", "applied", "applied"]);
		node(["--revert"], 0, emptyHome);
		const restored = readFileSync(file);
		assert.deepEqual(restored, pristine);
		const { version } = JSON.parse(readFileSync(join(origin, "package.json"), "utf8")) as { version: string };
		const expectedHash = pristineHashes[version];
		if (expectedHash) {
			assert.equal(createHash("sha256").update(restored).digest("hex"), expectedHash, `pristine npm ${version} credential-store hash`);
		} else {
			const backup = fork ? origin : process.env.OMP_CORE_PATCH_BACKUP;
			assert.ok(backup, `OMP_CORE_PATCH_BACKUP must point to pristine core ${version}`);
			assert.deepEqual(restored, readFileSync(join(backup, storePath)));
		}
		console.log("Node CLI: --check 1 (2 legacy), apply 0, --check 0 (3 credential-store edits applied), --revert 0 (pristine bytes)");

		// The rest of the scratch tree provides the unchanged CLI targets; only this
		// file chooses the older candidate. The CLI does not import this fixture.
		const oldStore = Buffer.from(oldStorePrefix + oldStoreRegions);
		writeFileSync(file, oldStore);
		assert.deepEqual(statuses(node([], 0)), ["appliable", "appliable", "appliable"]);
		const oldPatched = readFileSync(file, "utf8");
		const expectedRegions = legacySeats + oldStoreRegions.replace(oldInsert, () => oldRevive + oldInsert);
		assert.ok(oldPatched.endsWith(expectedRegions), "original pre-encryption seat and revive bodies");
		assert.doesNotMatch(oldPatched, /#(?:activeRows|disabledRows|insertRow)\(/);
		assert.deepEqual(statuses(node(["--check"], 0)), ["applied", "applied", "applied"]);
		node(["--revert"], 0, emptyHome);
		assert.deepEqual(readFileSync(file), oldStore);
		console.log("Node CLI pre-encryption: apply 0 (3 appliable), --check 0 (3 applied), --revert 0 (original bytes)");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

if (failures) process.exitCode = 1;
