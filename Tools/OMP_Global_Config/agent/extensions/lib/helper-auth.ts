// Which session id a helper call (cross_review, skim, consult, prompt suggestion, interpreter, preflight) hands to
// credential resolution. Only auth changes here: the completion keeps its own sessionId for cache keys and ledgers.
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

/**
 * `isRestricted`/`isExplicit` are the public SessionsApi queries. Older local cores only have SessionAffinity's
 * `get`/`exactPin`; older worker-thread proxies have neither, so detection fails there and the Main id stays.
 */
type HelperSessions = {
  isRestricted?(provider: string, sessionId: string | undefined): boolean;
  isExplicit?(provider: string, sessionId: string): boolean;
  get?(provider: string, sessionId: string): { explicit?: boolean } | null | undefined;
  exactPin?(provider: string, sessionId: string): unknown;
};

function pinnedByUser(sessions: HelperSessions, provider: string, sessionId: string): boolean {
  if (typeof sessions.isExplicit === "function") return sessions.isExplicit(provider, sessionId);
  if (typeof sessions.get !== "function" || typeof sessions.exactPin !== "function") return true;
  // exactPin also sees an exact pin whose account row disappeared, which get() no longer returns.
  return sessions.get(provider, sessionId)?.explicit === true || Boolean(sessions.exactPin(provider, sessionId));
}

/**
 * An ordinary session resolves helper credentials without a session id, so the helper neither rides nor rewrites
 * the Main session's pin and the pool ranks each call afresh. A restricted session, an explicit user pin or an exact
 * character pin keeps the Main session id. When the core cannot answer (method missing or throwing), the Main
 * session id is kept as before.
 */
export function helperAuthSessionId(ctx: ExtensionContext, provider: string): string | undefined {
  const sessionId = ctx.sessionManager?.getSessionId();
  if (!sessionId) return undefined;
  try {
    const sessions = ctx.modelRegistry?.authStorage?.sessions as HelperSessions | undefined;
    if (typeof sessions?.isRestricted !== "function" || sessions.isRestricted(provider, sessionId)) return sessionId;
    return pinnedByUser(sessions, provider, sessionId) ? sessionId : undefined;
  } catch {
    return sessionId;
  }
}
