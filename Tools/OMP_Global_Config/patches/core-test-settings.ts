// Minimal per-test Settings surface used by core harnesses.
// OMP 18.3.1 setting handles memoize reads through revision/valueCache and obtain raw
// configured values through rawValue. The real 18.3.1 Settings has no get/getGroup, so this
// surface must not expose them either: 2026-09-25 patched core still called
// `settings.get("mnemopi.autoRetain")`, the harness mock answered it, and every live session
// start failed with HTTP 500.
export function createSettingsTestScope(read: (key: string) => unknown) {
	// 18.3.1 `wait`는 launch.enabled(기본 true)면 project daemon에 서비스 목록을 묻는다.
	// harness는 daemon을 띄우지 않으므로 테스트가 따로 정하지 않으면 끈다.
	const get = (key: string) => {
		const value = read(key);
		return value === undefined && key === "launch.enabled" ? false : value;
	};
	const scope = {
		revision: 0,
		valueCache: [] as ({ revision: number; inputs: readonly unknown[]; value: unknown } | undefined)[],
		warnState: { invalid: new Map<string, unknown>(), items: new Map<string, unknown>() },
		rawValue(setting: { id: string }) {
			return get(setting.id);
		},
		// 실제 Settings도 저장소가 없으면 null을 돌려준다(model usage/perf 기록을 건너뛴다).
		getStorage() {
			return null;
		},
		// 18.14.2+ per-call model gate reads the operator layers; this scope has no project layer, so it is its own view.
		grantAuthority() {
			return scope;
		},
		// From 19.8.8 a Maker's model must be one of these operator roles (read through grantAuthority()).
		getModelRoles() {
			return (get("modelRoles") as Readonly<Record<string, string>> | undefined) ?? {};
		},
	};
	return scope;
}

/**
 * 18.3.0식 흉내 객체(get/getGroup/getModelRole…)를 18.3.1 setting handle이 읽을 수 있게 감싼다.
 * 18.3.1은 retry.maxRetries처럼 개별 키로 읽으므로, get이 모르는 키는 getGroup(prefix)[rest]로 푼다.
 * 흉내 객체의 get/getGroup은 값 공급원으로만 쓰고 결과에서는 뺀다(실제 18.3.1 Settings에 없다).
 */
export function settingsLike<T extends { get: (key: string) => unknown; getGroup?: (group: string) => unknown }>(mock: T): T {
	const scope = createSettingsTestScope(key => {
		const value = mock.get(key);
		if (value !== undefined || !mock.getGroup) return value;
		const dot = key.indexOf(".");
		if (dot < 0) return undefined;
		const group = mock.getGroup(key.slice(0, dot)) as Record<string, unknown> | undefined;
		return group?.[key.slice(dot + 1)];
	});
	const surface = Object.assign(Object.create(Object.getPrototypeOf(mock)), mock, scope);
	delete surface.get;
	delete surface.getGroup;
	return surface as T;
}

/**
 * In-process parent mnemopi state for a child (`parentMnemopiSessionState`) whose banks are the given stub store.
 * It is a real MnemopiSessionState, as backend.start builds it: from 18.17.0 a child shares the parent's banks only when
 * the parent is such an instance (anything else is a worker-thread remote parent). The stub stands in for every bank.
 */
export function mnemopiParentState<T extends {
	getScopedRetainTarget(): object;
	getScopedRecallTargets(): readonly object[];
}>(
	stateMod: { MnemopiSessionState: new (options: never) => T },
	config: Record<string, unknown>,
	memory: unknown,
	fields: Record<string, unknown> = {},
) {
	const state = new stateMod.MnemopiSessionState({ sessionId: "parent-session", config, session: {} } as never);
	for (const target of [state.getScopedRetainTarget(), ...state.getScopedRecallTargets()]) {
		Object.defineProperty(target, "memory", { value: memory, configurable: true });
		Object.defineProperty(target, "exists", { value: () => true, configurable: true });
	}
	return Object.assign(state, fields);
}
