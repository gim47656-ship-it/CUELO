import type { SideChatSessionCensus } from "@/lib/hanse-sidechat-client";

/** The side chat's session census and the request (refresh and selected session) it belongs to. */
export type CensusState = SideChatSessionCensus & { forKey: string };

/**
 * The census for `key`. A different key keeps the last sessions but marks them incomplete until that key's own answer
 * arrives, so returning to an earlier session never shows its old answer as complete again.
 */
export function censusFor(state: CensusState, key: string): CensusState {
  return state.forKey === key ? state : { forKey: key, sessions: state.sessions, complete: false };
}

/** An answer counts only for the key it was asked for; a late answer for another key changes nothing. */
export function settleCensus(state: CensusState, key: string, sessions: SideChatSessionCensus["sessions"]): CensusState {
  return state.forKey === key ? { forKey: key, sessions, complete: true } : state;
}
