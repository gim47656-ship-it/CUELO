"use client";

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** Shown under the last message of a session whose saved transcript stops mid-run. */
export function InterruptedRunNotice({ onDismiss, t }: { onDismiss: () => void; t: Translate }) {
  return (
    <div className="interrupted-run-notice" role="status">
      <span className="interrupted-run-mark" aria-hidden="true" />
      <span className="interrupted-run-text">
        <strong>{t("chat.interruptedTitle")}</strong>
        <span>{t("chat.interruptedDetail")}</span>
      </span>
      <button type="button" onClick={onDismiss} aria-label={t("chat.interruptedDismiss")} title={t("chat.interruptedDismiss")}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M18 6 6 18" /><path d="m6 6 12 12" /></svg>
      </button>
    </div>
  );
}
