// Mnemopi access for core harnesses on both sides of 19.4.8, which moved every bank onto a store worker:
// `state.memory` became a `MnemopiBank` RPC handle (async calls, no `conn`/`beam` on the main thread) and the
// module loaders moved from `src/mnemopi/state.ts` to `src/mnemopi/module.ts`.
import { existsSync } from "node:fs";
import { resolve } from "node:path";

type FixtureStore = { conn: any; beam: any; close(): void };
type BankHandle = { beam?: unknown; dbPath?: string };
type StateLike = {
	memory: BankHandle;
	config: { providerOptions?: Record<string, unknown> };
	getScopedRetainTarget(): { bank: string };
};

let mnemopiModule: { requireMnemopi(): { Mnemopi: new (options: Record<string, unknown>) => FixtureStore } } | undefined;
const fixtures = new Map<string, FixtureStore>();

/** Loads the Mnemopi packages through the core's own loader module and returns it. */
export async function loadMnemopiModules(core: string) {
	const modulePath = resolve(core, "src/mnemopi/module.ts");
	const mod = await import(existsSync(modulePath) ? modulePath : resolve(core, "src/mnemopi/state.ts"));
	await mod.loadMnemopi();
	await mod.loadMnemopiCore();
	mnemopiModule = mod;
	return mod;
}

/**
 * A main-thread store on `bank`'s database for fixture SQL and Beam calls. Before 19.4.8 that is the bank's own
 * Mnemopi. From 19.4.8 the bank lives on the store worker, so this opens a second Mnemopi on the same file, which
 * must already exist (write to the bank first); WAL lets each side read the other's committed rows. Extraction
 * state stays on the worker.
 */
export function fixtureStore(memory: BankHandle, bank: string, providerOptions: Record<string, unknown> = {}): FixtureStore {
	if (memory.beam) return memory as unknown as FixtureStore;
	if (!mnemopiModule) throw new Error("call loadMnemopiModules() first");
	const dbPath = memory.dbPath;
	if (!dbPath || !existsSync(dbPath)) throw new Error(`Mnemopi bank ${bank} has no database file yet; write to it first`);
	let store = fixtures.get(dbPath);
	if (!store) {
		const { Mnemopi } = mnemopiModule.requireMnemopi();
		store = new Mnemopi({
			dbPath,
			bank,
			sessionId: bank,
			authorId: "coding-agent",
			authorType: "agent",
			channelId: bank,
			...providerOptions,
		});
		fixtures.set(dbPath, store);
	}
	return store;
}

/** {@link fixtureStore} for a session state's retain bank. */
export function retainFixture(state: StateLike): FixtureStore {
	return fixtureStore(state.memory, state.getScopedRetainTarget().bank, state.config.providerOptions);
}

/** Closes the fixture stores {@link fixtureStore} opened (none before 19.4.8). */
export function closeFixtureStores(): void {
	for (const store of fixtures.values()) store.close();
	fixtures.clear();
}
