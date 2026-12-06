"use client";

import { useI18n } from "@/hooks/useI18n";
import { useLiveVoice, type LiveFailure } from "@/hooks/useLiveVoice";

/*
 * The composer's live voice call. The call state lives in ChatInput, so the call survives the + menu closing: the menu
 * item starts it, and while a call runs (or the last attempt failed) the status and the hang-up button stay in the
 * input row.
 */

const FAILURE_KEYS: Record<LiveFailure, string> = {
  unsupported: "chat.liveUnsupported",
  "mic-denied": "chat.liveMicDenied",
  "mic-unavailable": "chat.liveMicUnavailable",
  auth: "chat.liveAuthRequired",
  upstream: "chat.liveUpstreamFailed",
  failed: "chat.liveFailed",
};

export function useVoiceControl(
  sessionId: string | undefined,
  onEnsureSession: (() => Promise<string | null>) | undefined,
  onTranscriptPersisted: ((sessionId: string) => void | Promise<void>) | undefined,
) {
  const live = useLiveVoice(sessionId, onEnsureSession, onTranscriptPersisted);
  const active = live.state === "connecting" || live.state === "live" || live.state === "working";
  const statusKey = live.state === "connecting"
    ? "chat.liveConnecting"
    : live.state === "working"
      ? "chat.liveWorking"
      : live.state === "live" ? "chat.liveOn" : null;
  // `supported` is null until the browser check runs; claiming the browser cannot call before knowing would flash an
  // error on every first paint.
  const failureKey = live.supported === false
    ? FAILURE_KEYS.unsupported
    : live.failure ? FAILURE_KEYS[live.failure] : null;
  // A call speaks as one session's agent; only a surface that cannot create a session leaves it disabled, with why.
  const canCall = Boolean(sessionId || onEnsureSession);
  return {
    active,
    statusKey,
    failureKey,
    // An unsupported browser never attempted a call: the + menu item says why, the input row stays clear.
    attemptFailed: live.supported !== false && Boolean(live.failure),
    detail: live.detail,
    disabled: !live.supported || !canCall,
    hintKey: canCall ? null : "chat.liveNeedsSession",
    toggle: live.toggle,
  };
}

export type VoiceControl = ReturnType<typeof useVoiceControl>;

/** In the input row while a call runs or the last attempt failed: the state in words and the hang-up button. */
export function VoiceCallStatus({ voice }: { voice: VoiceControl }) {
  const { t } = useI18n();
  if (!voice.active && !voice.attemptFailed) return null;
  return (
    <div role="group" aria-label={t("chat.liveVoice")} className="composer-voice-status">
      {voice.attemptFailed && voice.failureKey && (
        <span role="status" className="composer-voice-status-text is-danger" title={voice.detail ?? undefined}>
          {t(voice.failureKey)}
        </span>
      )}
      {voice.statusKey && <span className="composer-voice-status-text">{t(voice.statusKey)}</span>}
      {voice.active && (
        <button
          type="button"
          className="composer-icon-button is-active"
          onClick={voice.toggle}
          aria-pressed={true}
          title={t("chat.liveStop")}
          aria-label={t("chat.liveStop")}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="4" y="4" width="16" height="16" rx="3" />
          </svg>
        </button>
      )}
    </div>
  );
}
