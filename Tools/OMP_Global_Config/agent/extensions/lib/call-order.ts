/**
 * The calls of one reply start together. Built-in tools wait for the earlier calls they depend on; a registered tool
 * waits only when its definition carries this matcher, which the core reads as `earlierCallMatcher`.
 */
type EarlierCall = { effect: "read" | "write" | "exec" };

/** For a tool that reads files: run after the reply's earlier edits and commands. Spread into the definition. */
export const AFTER_CHANGES = { earlierCallMatcher: () => (call: EarlierCall): boolean => call.effect !== "read" };

/** For a tool that publishes: run after everything the reply asked for before it. Spread into the definition. */
export const AFTER_ALL = { earlierCallMatcher: () => (_call: EarlierCall): boolean => true };
