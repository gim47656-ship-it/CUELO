import { ActionButton } from "@seed-design/react";
import { useI18n } from "@/hooks/useI18n";
import { formatAttachmentSize, type AttachedDocument } from "@/lib/document-attachments";
import { getFileIcon } from "../FileIcons";
import { isTranscriptionBusy, type AttachedImage, type ComposerDocument } from "./attachments";

const DOCUMENT_KIND_LABEL: Record<AttachedDocument["mimeType"], string> = {
  "text/markdown": "Markdown",
  "text/plain": "Text",
  "application/pdf": "PDF",
};

function formatAudioDuration(seconds: number): string {
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const rest = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

/** Image thumbnails and document chips, and the transcription row under each saved audio file. */
export function AttachmentTray({
  attachedImages, maskingImages, attachedDocuments, transcriptionDocuments, removeImage, removeDocument,
  runTranscription, cancelTranscription, requestTranscriptionPlan,
}: {
  attachedImages: AttachedImage[];
  /** Images company mode is still masking; they join the list when done. */
  maskingImages: number;
  attachedDocuments: ComposerDocument[];
  transcriptionDocuments: ComposerDocument[];
  removeImage: (index: number) => void;
  removeDocument: (id: number) => void;
  runTranscription: (attachmentId: string, confirmed: boolean) => Promise<void>;
  cancelTranscription: (attachmentId: string) => void;
  requestTranscriptionPlan: (attachmentId: string) => Promise<void>;
}) {
  const { t } = useI18n();
  return (
    <>
        {(attachedImages.length > 0 || maskingImages > 0 || attachedDocuments.length > 0) && (
          <div
            role="list"
            aria-label={t("chat.attachments")}
            style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6, flexWrap: "wrap" }}
          >
            {attachedImages.map((img, i) => (
              <div role="listitem" key={`image-${i}`} style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, minWidth: 0 }}>
                <div style={{ position: "relative", flexShrink: 0 }}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={img.previewUrl}
                    alt=""
                    style={{ width: 56, height: 56, objectFit: "cover", borderRadius: "var(--radius-control)", display: "block" }}
                  />
                  <button
                    type="button"
                    aria-label={t("chat.removeImage", { index: i + 1 })}
                    onClick={() => removeImage(i)}
                    style={{
                      position: "absolute", top: -4, right: -4,
                      width: 16, height: 16, borderRadius: "50%",
                      background: "var(--bg-raised)", border: 0, boxShadow: "var(--shadow-float)",
                      display: "flex", alignItems: "center", justifyContent: "center",
                      cursor: "pointer", padding: 0, color: "var(--text-muted)",
                    }}
                  >
                    <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                      <line x1="1" y1="1" x2="7" y2="7" /><line x1="7" y1="1" x2="1" y2="7" />
                    </svg>
                  </button>
                </div>
                {img.review && (
                  <span role="status" style={{ maxWidth: 150, fontSize: 11, lineHeight: 1.3, color: "var(--text-muted)" }}>
                    <strong style={{ display: "block", color: "var(--text)" }}>{t("company.review")}</strong>
                    {t("company.reviewReason")}
                  </span>
                )}
              </div>
            ))}
            {maskingImages > 0 && (
              <div className="composer-chip" role="listitem" aria-busy="true" style={{ display: "flex", alignItems: "center", gap: 7, height: 32, padding: "0 9px", fontSize: 12 }}>
                <span aria-hidden="true" className="workbench-lamp" style={{ animation: "lamp-breathe 1.2s ease-in-out infinite" }} />
                {t("company.masking", { count: maskingImages })}
              </div>
            )}
            {attachedDocuments.map((document) => (
              <div
                className="composer-chip"
                role="listitem"
                aria-busy={document.status !== "ready" || isTranscriptionBusy(document) || undefined}
                key={document.id}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 7,
                  minWidth: 0,
                  maxWidth: 320,
                  height: 32,
                  padding: "0 7px 0 9px",
                }}
              >
                {document.status !== "ready" || document.transcription?.state === "planning" || document.transcription?.state === "running" ? (
                  <span
                    aria-hidden="true"
                    className="workbench-lamp"
                    style={{ animation: "lamp-breathe 1.2s ease-in-out infinite" }}
                  />
                ) : getFileIcon(document.name, 14)}
                <span style={{ minWidth: 0, display: "flex", flexDirection: "column", lineHeight: 1.15 }}>
                  <span title={document.name} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text)", fontSize: 12 }}>
                    {document.name}
                  </span>
                  <span style={{ color: "var(--text-dim)", fontSize: 10 }}>
                    {document.stored === "audio"
                      ? t("chat.attachKindAudio")
                      : document.stored === "file"
                        ? t("chat.attachKindFile")
                        : DOCUMENT_KIND_LABEL[document.mimeType]}
                    {" · "}{formatAttachmentSize(document.sourceSize ?? document.size)}
                    {document.status === "extracting" ? ` · ${t("chat.attachExtracting")}` : ""}
                    {document.status === "uploading" ? ` · ${t("chat.attachUploading")}` : ""}
                    {document.transcription?.state === "planning" ? ` · ${t("chat.transcribeChecking")}` : ""}
                    {document.transcription?.state === "confirm" ? ` · ${t("chat.attachTranscribePending")}` : ""}
                    {document.transcription?.state === "running" ? ` · ${t("chat.attachTranscribing")}` : ""}
                    {document.transcription?.state === "failed" && (
                      <span style={{ color: "var(--danger)" }}>{` · ${t("chat.attachTranscribeFailed")}`}</span>
                    )}
                  </span>
                </span>
                <button
                  type="button"
                  onClick={() => removeDocument(document.id)}
                  aria-label={t("chat.removeAttachment", { name: document.name })}
                  title={t("chat.removeAttachment", { name: document.name })}
                  style={{
                    width: 24,
                    height: 24,
                    flexShrink: 0,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    padding: 0,
                    border: "none",
                    background: "transparent",
                    color: "var(--text-muted)",
                    cursor: "pointer",
                  }}
                >
                  <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                    <line x1="1.5" y1="1.5" x2="8.5" y2="8.5" />
                    <line x1="8.5" y1="1.5" x2="1.5" y2="8.5" />
                  </svg>
                </button>
              </div>
            ))}
          </div>
        )}
        {transcriptionDocuments.length > 0 && (
          <div
            role="group"
            aria-label={t("chat.transcribeGroup")}
            aria-live="polite"
            style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 6 }}
          >
            {transcriptionDocuments.map((document) => {
              const attachmentId = document.attachmentId!;
              const transcription = document.transcription;
              const plan = transcription?.state === "confirm" || transcription?.state === "running" ? transcription.plan : null;
              const summary = plan
                ? t("chat.transcribePlanSummary", {
                    duration: plan.durationSeconds === null ? t("chat.transcribeDurationUnknown") : formatAudioDuration(plan.durationSeconds),
                    calls: plan.estimatedCalls,
                  })
                : null;
              const title = transcription?.state === "confirm"
                ? t("chat.transcribeConfirmTitle", { name: document.name })
                : transcription?.state === "running"
                    ? t("chat.transcribeRunning", { name: document.name })
                    : transcription?.state === "planning"
                      ? `${document.name} · ${t("chat.transcribeChecking")}`
                      : transcription?.state === "failed"
                        ? t("chat.transcribeFailedRow", { name: document.name, error: transcription.error })
                        : t("chat.transcribeSkipped", { name: document.name });
              return (
                <div
                  key={document.id}
                  data-transcription-state={transcription?.state ?? "idle"}
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    gap: 8,
                    padding: "7px 10px",
                    border: 0,
                    borderRadius: "var(--radius-control)",
                    background: transcription?.state === "failed" ? "var(--danger-soft)" : "var(--bg-panel)",
                    fontSize: 12,
                    lineHeight: 1.45,
                  }}
                >
                  <div style={{ flex: "1 1 220px", minWidth: 0 }}>
                    <div style={{ color: transcription?.state === "failed" ? "var(--danger)" : "var(--text)", overflowWrap: "anywhere" }}>{title}</div>
                    {summary && <div style={{ color: "var(--text-dim)", fontVariantNumeric: "tabular-nums" }}>{summary}</div>}
                    {transcription?.state === "confirm" && (
                      <>
                        {transcription.plan.notice && (
                          <div style={{ color: "var(--text-dim)", overflowWrap: "anywhere" }}>{transcription.plan.notice}</div>
                        )}
                        <div style={{ color: "var(--text-dim)" }}>{t("chat.transcribeUsageNotice")}</div>
                      </>
                    )}
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {transcription?.state === "confirm" && (
                      <>
                        <ActionButton type="button" variant="neutralSolid" size="small" onClick={() => void runTranscription(attachmentId, true)}>
                          {t("chat.transcribeStart")}
                        </ActionButton>
                        <ActionButton type="button" variant="neutralWeak" size="small" onClick={() => cancelTranscription(attachmentId)}>
                          {t("chat.transcribeSkip")}
                        </ActionButton>
                      </>
                    )}
                    {(transcription?.state === "planning" || transcription?.state === "running") && (
                      <ActionButton type="button" variant="neutralWeak" size="small" onClick={() => cancelTranscription(attachmentId)}>
                        {t("chat.transcribeCancel")}
                      </ActionButton>
                    )}
                    {(transcription === undefined || transcription.state === "skipped" || transcription.state === "failed") && (
                      <ActionButton type="button" variant="neutralWeak" size="small" onClick={() => void requestTranscriptionPlan(attachmentId)}>
                        {t(transcription?.state === "failed" ? "chat.transcribeRetry" : "chat.transcribeAction")}
                      </ActionButton>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
    </>
  );
}
