// Run against an isolated OMP_CORE_PATCH_TARGET. No vault or network is used.
import assert from "node:assert/strict";
import { join } from "node:path";
import { Database } from "bun:sqlite";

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

if (failures) process.exitCode = 1;
