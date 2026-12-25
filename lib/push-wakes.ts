import { sendFcmWakes, type WakeKind } from "./fcm-push";
import { watchSessionChanges, type SessionChange } from "./global-events";
import { processGlobal } from "./process-globals";
import { getRpcSession } from "./rpc/registry";

/** A state must hold this long before it wakes a phone: a turn that goes on by itself, or a question answered at once, does not. */
export const SETTLE_MS = 2_000;
/** Wakes for one session are at least this far apart. A later one waits and then reports the state of that moment. */
export const MIN_INTERVAL_MS = 15_000;

interface SessionWake {
  ended: "finished" | "error" | null;
  /** Open questions a wake has already reported. */
  reported: Set<string>;
  running: boolean;
  sentAt: number;
  timer?: ReturnType<typeof setTimeout>;
  /** The wake being sent, which may still be waiting to try again. */
  sending?: { kind: WakeKind; cancel: AbortController };
}

function openQuestions(sessionId: string): string[] {
  return getRpcSession(sessionId)?.getPendingUiRequests().map(({ id }) => id) ?? [];
}

/** The app shows one notification per session, so only the most pressing news is sent. */
function dueKind(sessionId: string, { ended, reported }: SessionWake): WakeKind | null {
  if (ended === "error") return "error";
  return openQuestions(sessionId).some((id) => !reported.has(id)) ? "waiting" : ended;
}

function apply(wake: SessionWake, { sessionId, kind, after }: SessionChange): void {
  wake.running = after.running;
  if (kind === "started") {
    wake.ended = null;
    if (wake.sending?.kind !== "waiting") wake.sending?.cancel.abort();
  } else if (kind === "error") {
    wake.ended = "error";
  } else if (kind === "stopped") {
    // A turn that ends on an open question is still waiting, and that wake must stay on the phone.
    // A run that failed or was stopped, or whose session was closed, did not finish.
    if (after.pendingUiCount === 0 && getRpcSession(sessionId)?.runEnding === null) wake.ended = "finished";
  } else {
    wake.reported = wake.reported.intersection(new Set(openQuestions(sessionId)));
    if (kind === "waiting_cleared" && wake.sending?.kind === "waiting") wake.sending.cancel.abort();
  }
}

/** Wake phones when a session waits for the user, finishes or fails. Returns the function that stops it. */
export function startPushWakes(
  { send = sendFcmWakes, settleMs = SETTLE_MS, intervalMs = MIN_INTERVAL_MS }: {
    send?: (sessionId: string, kind: WakeKind, signal: AbortSignal) => Promise<void>; settleMs?: number; intervalMs?: number;
  } = {},
): () => void {
  const wakes = new Map<string, SessionWake>();
  const flush = (sessionId: string, wake: SessionWake) => {
    const kind = dueKind(sessionId, wake);
    if (!kind) {
      if (!wake.running && !wake.sending && wake.reported.size === 0) wakes.delete(sessionId);
      return;
    }
    wake.sending?.cancel.abort();
    const sending = { kind, cancel: new AbortController() };
    Object.assign(wake, { ended: null, reported: new Set(openQuestions(sessionId)), sentAt: Date.now(), sending });
    void send(sessionId, kind, sending.cancel.signal).finally(() => {
      if (wake.sending !== sending) return;
      wake.sending = undefined;
      schedule(sessionId, wake);
    });
  };
  /** Send what is due once it has settled, or forget a session with nothing left to report. */
  const schedule = (sessionId: string, wake: SessionWake) => {
    if (wakes.get(sessionId) !== wake) return;
    clearTimeout(wake.timer);
    wake.timer = setTimeout(flush, Math.max(dueKind(sessionId, wake) ? settleMs : 0, wake.sentAt + intervalMs - Date.now()), sessionId, wake);
    wake.timer.unref();
  };
  const { stop } = watchSessionChanges((changes) => {
    for (const change of changes) {
      const { sessionId } = change;
      const wake: SessionWake = wakes.get(sessionId) ?? { ended: null, reported: new Set(), running: false, sentAt: 0 };
      wakes.set(sessionId, wake);
      apply(wake, change);
      schedule(sessionId, wake);
    }
  });
  return () => {
    stop();
    for (const { timer, sending } of wakes.values()) {
      clearTimeout(timer);
      sending?.cancel.abort();
    }
    wakes.clear();
  };
}

declare global {
  var __cueloPushWakes: { stop: () => void } | undefined;
}

/** One watcher per server process, whether or not any client is connected. */
export function ensurePushWakes(): void {
  processGlobal("__cueloPushWakes", () => ({ stop: startPushWakes() }));
}
