import { useI18n } from "@/hooks/useI18n";
import type { CompactResultInfo } from "@/hooks/useAgentSession";
import type { DeliveryRow } from "@/lib/answer-status/delivery";
import { formatTokenCount } from "@/lib/format-tokens";
import { DeliveryRows } from "../answer-status/DeliveryRows";
import { useAnswerStatusText } from "../answer-status/i18n";

function ModelNoticeBanner({ tone, title, body }: { tone: "error" | "warning"; title: string; body: string }) {
  const role = tone === "error" ? "danger" : "warning";
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        maxHeight: 120,
        marginBottom: 8,
        padding: "7px 10px",
        overflowY: "auto",
        border: 0,
        borderRadius: "var(--radius-control)",
        background: `var(--${role}-soft)`,
        color: `var(--${role})`,
        fontSize: 11,
        lineHeight: 1.45,
      }}
    >
      <svg
        width="13"
        height="13"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ flexShrink: 0, marginTop: 1 }}
        aria-hidden="true"
      >
        <path d="M10.3 2.9 1.8 17a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 2.9a2 2 0 0 0-3.4 0Z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontWeight: 600 }}>{title}</div>
        <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{body}</div>
      </div>
    </div>
  );
}

export function ModelErrorBanner({ error }: { error?: string | null }) {
  const { t } = useI18n();
  if (!error) return null;
  return <ModelNoticeBanner tone="error" title={t("chat.modelError")} body={error} />;
}

/** Surfaces `enabledModels` patterns that matched nothing, so a typo is visible (#307). */
export function ModelScopeWarningBanner({ warnings }: { warnings?: string[] }) {
  const { t } = useI18n();
  if (!warnings || warnings.length === 0) return null;
  return (
    <ModelNoticeBanner
      tone="warning"
      title={t(warnings.length > 1 ? "chat.modelScopeWarnings" : "chat.modelScopeWarning")}
      body={warnings.join("\n")}
    />
  );
}

/** What stacks above the attachments: model notices, the delivery queue, retry, compaction and attachment errors. */
export function ComposerNotices({
  modelError, modelScopeWarnings, deliveryRows, onRecallQueue, onRemoveQueuedMessage, retryInfo,
  compactResult, compactError, attachmentError, setAttachmentError,
}: {
  modelError?: string | null;
  modelScopeWarnings?: string[];
  deliveryRows: readonly DeliveryRow[];
  onRecallQueue?: () => void;
  onRemoveQueuedMessage?: (queue: "steering" | "followUp", text: string) => void;
  retryInfo?: { attempt: number; maxAttempts: number; errorMessage?: string } | null;
  compactResult?: CompactResultInfo | null;
  compactError?: string | null;
  attachmentError: string | null;
  setAttachmentError: (error: string | null) => void;
}) {
  const { t } = useI18n();
  const { st } = useAnswerStatusText();
  const hasQueuedDelivery = deliveryRows.some((row) => row.removable);
  const compactSavedTokens = compactResult
    ? Math.max(0, compactResult.tokensBefore - compactResult.estimatedTokensAfter)
    : 0;
  const compactResultText = compactResult
    ? `${compactResult.reason && compactResult.reason !== "manual" ? `${compactResult.reason[0].toUpperCase()}${compactResult.reason.slice(1)} ` : t("chat.compacted")} ${formatTokenCount(compactResult.tokensBefore)} -> ${formatTokenCount(compactResult.estimatedTokensAfter)} tokens (${t("chat.tokensSaved", { saved: formatTokenCount(compactSavedTokens) })})`
    : null;
  return (
    <>
        <ModelErrorBanner error={modelError} />
        <ModelScopeWarningBanner warnings={modelScopeWarnings} />
        {/* Inputs sent while busy: queued (server queue) and their observed delivery stage */}
        {deliveryRows.length > 0 && (
          <div style={{
            marginBottom: 8,
            border: 0,
            borderRadius: "var(--radius-control)",
            background: "var(--bg-subtle)",
            padding: "5px 0",
          }}>
            <div style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "2px 8px 4px 10px",
            }}>
              <span style={{
                fontSize: 12,
                fontWeight: 600,
                color: "var(--text-muted)",
              }}>
                {st("delivery.title", { count: deliveryRows.length })}
              </span>
              {onRecallQueue && hasQueuedDelivery && (
                <button
                  onClick={onRecallQueue}
                   title={t("chat.recallTitle")}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "4px 12px",
                    fontSize: 12,
                    color: "var(--text)",
                    background: "var(--bg-hover)",
                    border: 0,
                    borderRadius: "var(--radius-control)",
                    cursor: "pointer",
                    transition: "background 0.12s",
                    whiteSpace: "nowrap",
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = "var(--bg-selected)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = "var(--bg-hover)";
                  }}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="9 14 4 9 9 4" />
                    <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
                  </svg>
                   {t("chat.recall")}
                </button>
              )}
            </div>
            <DeliveryRows
              rows={deliveryRows}
              removeLabel={t("chat.queueRemove")}
              onRemove={onRemoveQueuedMessage ? (kind, text) => onRemoveQueuedMessage(kind === "steer" ? "steering" : "followUp", text) : undefined}
            />
          </div>
        )}
        {/* Retry banner */}
        {retryInfo && (
          <div style={{
            marginBottom: 8, padding: "5px 10px",
            background: "var(--warning-soft)", border: 0,
            borderRadius: "var(--radius-control)", fontSize: 12, color: "var(--warning)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
            </svg>
             {t("chat.retrying", { attempt: retryInfo.attempt, max: retryInfo.maxAttempts })}{retryInfo.errorMessage && <span style={{ opacity: 0.7, marginLeft: 4 }}>— {retryInfo.errorMessage}</span>}
          </div>
        )}
        {compactResultText && (
          <div style={{
            marginBottom: 8, padding: "5px 10px",
            background: "var(--success-soft)", border: 0,
            borderRadius: "var(--radius-control)", fontSize: 12, color: "var(--success)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <polyline points="20 6 9 17 4 12" />
            </svg>
            {compactResultText}
          </div>
        )}
        {compactError && (
          <div
            role="alert"
            style={{
              marginBottom: 8,
              padding: "7px 10px",
              background: "var(--danger-soft)",
              border: 0,
              borderRadius: "var(--radius-control)",
              color: "var(--danger)",
              fontFamily: "var(--font-mono)",
              fontSize: 12,
              lineHeight: 1.5,
              whiteSpace: "pre-wrap",
              overflowWrap: "anywhere",
            }}
          >
            {compactError}
          </div>
        )}
        {attachmentError && (
          <div
            role="alert"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              marginBottom: 8,
              padding: "7px 10px",
              background: "var(--danger-soft)",
              border: 0,
              borderRadius: "var(--radius-control)",
              color: "var(--danger)",
              fontSize: 12,
              lineHeight: 1.5,
            }}
          >
            <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>{attachmentError}</span>
            <button
              type="button"
              onClick={() => setAttachmentError(null)}
              aria-label={t("i18n.close")}
              title={t("i18n.close")}
              style={{
                flexShrink: 0,
                width: 24,
                height: 24,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: 0,
                border: "none",
                background: "transparent",
                color: "inherit",
                cursor: "pointer",
              }}
            >
              <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <line x1="2" y1="2" x2="10" y2="10" />
                <line x1="10" y1="2" x2="2" y2="10" />
              </svg>
            </button>
          </div>
        )}
    </>
  );
}
