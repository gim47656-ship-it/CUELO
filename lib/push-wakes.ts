import { sendFcmWakes, type WakeKind } from "./fcm-push";
import { watchSessionChanges, type SessionChange } from "./global-events";
import { wakeOutcome } from "./native/runs.rules";
import { processGlobal } from "./process-globals";
import { getRpcSession } from "./rpc/registry";
import { pendingNotice } from "./session-policy";

/** A state must hold this long before it wakes a phone: a turn that goes on by itself, or a question answered at once, does not. */
export const SETTLE_MS = 2_000;
/** Wakes for one session are at least this far apart. A later one waits and then reports the state of that moment. */
export const MIN_INTERVAL_MS = 15_000;
/** A wake that reached no phone is tried again after these waits, then only when the session changes. */
export const RETRY_MS: readonly number[] = [60_000, 5 * 60_000];

interface SessionWake {
  ended: "finished" | "error" | null;
  /** Open questions a wake has reported or is reporting. */
  reported: Set<string>;
  /** Open questions a wake has actually got out. */
  delivered: Set<string>;
  /** How many changes this session has had, and how many wakes in a row failed since the last one. */
  changes: number;
  failures: number;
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
  const failed = ended === "error";
  const waiting = !failed && getRpcSession(sessionId)?.getPendingUiRequests().some(({ id }) => !reported.has(id));
  return pendingNotice(failed, waiting === true, ended === "finished");
}

function apply(wake: SessionWake, { sessionId, kind, after }: SessionChange): void {
  wake.running = after.running;
  wake.changes++;
  wake.failures = 0;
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
    const open = new Set(openQuestions(sessionId));
    wake.reported = wake.reported.intersection(open);
    wake.delivered = wake.delivered.intersection(open);
    if (kind === "waiting_cleared" && wake.sending?.kind === "waiting") wake.sending.cancel.abort();
  }
}

/** Wake phones when a session waits for the user, finishes or fails. Returns the function that stops it. */
export function startPushWakes(
  { send = sendFcmWakes, settleMs = SETTLE_MS, intervalMs = MIN_INTERVAL_MS, retryMs = RETRY_MS }: {
    /** Resolving false, or rejecting, means no phone got the wake. */
    send?: (sessionId: string, kind: WakeKind, signal: AbortSignal) => Promise<boolean | void>;
    settleMs?: number; intervalMs?: number; retryMs?: readonly number[];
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
    const questions = openQuestions(sessionId);
    const { changes } = wake;
    Object.assign(wake, { ended: null, reported: new Set(questions), sentAt: Date.now(), sending });
    const settle = (sent: boolean) => {
      if (sent) for (const id of questions) wake.delivered.add(id);
      const current = wake.sending === sending;
      const cancelled = sending.cancel.signal.aborted;
      const changed = wake.changes !== changes;
      const outcome = wakeOutcome(+current, +sent, +cancelled, +changed)
        ?? (!current ? 0 : sent ? 1 : cancelled ? 2 : changed ? 3 : 4);
      if (outcome === 0) return;
      wake.sending = undefined;
      // An aborted wake is about something the session has left behind.
      if (outcome === 1 || outcome === 2) {
        if (outcome === 1) wake.failures = 0;
        return schedule(sessionId, wake);
      }
      wake.reported = wake.reported.intersection(wake.delivered);
      if (kind !== "waiting") wake.ended ??= kind;
      // A change that arrived meanwhile is reason enough to send again at the usual pace.
      if (outcome === 3) return schedule(sessionId, wake);
      const wait = retryMs[wake.failures++];
      if (wait !== undefined) schedule(sessionId, wake, wait);
    };
    void send(sessionId, kind, sending.cancel.signal).then((sent) => settle(sent !== false), (error) => {
      console.warn("[push-wakes] a wake was not sent:", error instanceof Error ? error.message : error);
      settle(false);
    });
  };
  /** Send what is due once it has settled, or forget a session with nothing left to report. */
  const schedule = (sessionId: string, wake: SessionWake, wait = 0) => {
    if (wakes.get(sessionId) !== wake) return;
    clearTimeout(wake.timer);
    wake.timer = setTimeout(flush, Math.max(wait, dueKind(sessionId, wake) ? settleMs : 0, wake.sentAt + intervalMs - Date.now()), sessionId, wake);
    wake.timer.unref();
  };
  const { stop } = watchSessionChanges((changes) => {
    for (const change of changes) {
      const { sessionId } = change;
      const wake: SessionWake = wakes.get(sessionId) ?? { ended: null, reported: new Set(), delivered: new Set(), changes: 0, failures: 0, running: false, sentAt: 0 };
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
