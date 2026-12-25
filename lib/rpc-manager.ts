// Facade: the RPC session core lives in lib/rpc/*; every consumer keeps importing from here.
export { beginGuardedSessionDeletion, closeSessionForDeletion, reserveWorktreeRemoval, getRpcSession, watchRpcSessionStart, getRpcSessionInfos, getRunningRpcSessionIds, getDrainableRpcSessionIds, getDialogRpcSessionIds, getLiveSessionWorktreeUses, getWaitingRpcSessionIds, notifyRunningChange } from "./rpc/registry";
export { AgentSessionWrapper } from "./rpc/wrapper";
export { toToolProgressEvent, createMessageUpdateCoalescer } from "./rpc/events";
export type { AgentEvent, MessageUpdateCoalescer, SessionSnapshotEvent, EventSubscriptionOptions } from "./rpc/events";
export { resolveForkEntryId, BROWSER_NATIVE_SLASH_COMMANDS, getAvailableSlashCommands } from "./rpc/commands";
export { startRpcSession, startNewRpcSession } from "./rpc/start";
export type { RpcSessionStartOptions } from "./rpc/start";
export { snapshotProviderAccount, restoreProviderAccount, pinProviderAccount } from "./rpc/model-account";
export type { ProviderAccountSnapshot } from "./rpc/model-account";
export { restoreRpcSessionTools, restoreThinkingCeiling, withExtensionTools } from "./rpc/tools";
