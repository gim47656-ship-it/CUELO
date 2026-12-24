"use client";
import { Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ExtensionUiRequest } from "@/lib/types";
import { normalizeCustomPanelLines, parseAnsiLine } from "@/lib/ansi";
import { asBracketedPaste, toTerminalKeyData } from "@/lib/terminal-input";
import { AskForm, type AskFormRequest } from "../AskForm";
import { MarkdownBody } from "../MarkdownBody";
import { useI18n } from "@/hooks/useI18n";
import type { ExtensionResponseState } from "@/hooks/useAgentSession";

export function InboxQuestion({ request, onRespond }: {
  request: AskFormRequest;
  onRespond: (request: AskFormRequest, response: { value: string } | { cancelled: true }) => Promise<void>;
}) {
  const [delivery, setDelivery] = useState<ExtensionResponseState | null>(null);
  const send = async (form: AskFormRequest, response: { value: string } | { cancelled: true }) => {
    if (delivery?.status === "sending") return;
    setDelivery({ id: form.id, status: "sending" });
    try {
      await onRespond(form, response);
    } catch (error) {
      setDelivery({ id: form.id, status: "failed", error: error instanceof Error ? error.message : String(error) });
    }
  };
  return <>
    <AskForm request={request} onRespond={send} delivery={delivery} />
    {delivery?.status === "failed" && <p role="alert" style={{ color: "var(--danger)" }}>{delivery.error}</p>}
  </>;
}

type ExtensionDialogRequest = Extract<
  ExtensionUiRequest,
  { method: "select" | "confirm" | "input" | "editor" | "ask" | "form" | "plan_review" }
>;

/**
 * The agent's request for a response sits next to the composer, in the same
 * column as the conversation, rather than covering the chat: the transcript
 * stays readable while the reader answers. It is a non-modal dialog - focus is
 * not trapped and the composer remains reachable - so `aria-modal` is false,
 * and Escape cancels from anywhere inside the surface for every request kind
 * whose approved behaviour has a cancel - that is all of them except plan
 * review, which must be answered explicitly.
 */
const RESPONSE_SURFACE_FOCUSABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function ResponseSurface({
  focusKey,
  label,
  labelledBy,
  maxBlockSize = "min(56dvh, 620px)",
  onCancel,
  delivery,
  children,
}: {
  /** Changing it re-runs initial focus, so a new request is reachable at once. */
  focusKey: string;
  label?: string;
  labelledBy?: string;
  maxBlockSize?: string;
  /**
   * Only for request kinds whose approved behaviour has an Escape cancel; the
   * others (plan review) must not gain one.
   */
  onCancel?: () => void;
  /** Set while this request's answer is in flight or after it failed. */
  delivery?: ExtensionResponseState | null;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  // What the keyboard owes back is whatever had focus before this request appeared, and that has to
  // be read while rendering: an `autoFocus`ed field inside the surface (input, editor) takes focus
  // in the commit that follows, so by the time effects run `document.activeElement` is already ours
  // and the element we would restore is the one about to be unmounted.
  const restoreRef = useRef<{ key: string; element: HTMLElement | null }>({ key: "", element: null });
  if (restoreRef.current.key !== focusKey) {
    const active = typeof document === "undefined" ? null : document.activeElement;
    restoreRef.current = {
      key: focusKey,
      element: active instanceof HTMLElement && !surfaceRef.current?.contains(active) ? active : null,
    };
  }
  // The surface is non-modal by design - it sits in the conversation column, so
  // Tab still reaches the composer and no focus trap is installed. What it does
  // owe the keyboard is a first stop on mount and the caller's focus back when
  // the request is answered or withdrawn. The view stays at the start of the question.
  useEffect(() => {
    const surface = surfaceRef.current;
    if (surface && !surface.contains(document.activeElement)) {
      const first = surface.querySelector<HTMLElement>(RESPONSE_SURFACE_FOCUSABLE);
      (first ?? surface).focus({ preventScroll: true });
    }
    const previous = restoreRef.current.element;
    return () => {
      if (!previous?.isConnected) return;
      // The surface is non-modal, so while an answer is in flight the user may have moved on to
      // another control. Focus is only owed back when the focus that is disappearing is this
      // surface's own, or when the document is left with none.
      const active = document.activeElement;
      if (active === null || active === document.body || surface?.contains(active)) previous.focus();
    };
  }, [focusKey]);

  return (
    <div
      ref={surfaceRef}
      role="dialog"
      aria-modal="false"
      aria-label={label}
      aria-labelledby={labelledBy}
      className="chat-response-surface"
      tabIndex={-1}
      onKeyDown={onCancel
        ? (event) => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          onCancel();
        }
        : undefined}
      aria-busy={delivery?.status === "sending" ? true : undefined}
      style={{ maxBlockSize }}
    >
      {delivery ? (
        <p
          className="chat-response-delivery"
          role={delivery.status === "failed" ? "alert" : "status"}
          data-state={delivery.status}
        >
          {delivery.status === "sending" ? t("chat.responseSending") : `${t("chat.responseFailed")}${delivery.error ? ` (${delivery.error})` : ""}`}
        </p>
      ) : null}
      {children}
    </div>
  );
}

/** Picked option indexes and typed answers of an `ask` dialog, keyed by question id. */
export interface AskAnswers {
  selected: Record<string, number[]>;
  custom: Record<string, string>;
}

type AskQuestion = Extract<ExtensionDialogRequest, { method: "ask" }>["questions"][number];

export function initialAskAnswers(questions: AskQuestion[]): AskAnswers {
  const selected: Record<string, number[]> = {};
  for (const question of questions) {
    selected[question.id] = question.recommended !== undefined
      && question.options[question.recommended] !== undefined
      ? [question.recommended]
      : [];
  }
  return { selected, custom: {} };
}

// A single-choice question takes one answer, like omp's TUI ask: a typed answer
// replaces the picked option (its "Other" row clears the selection), and picking
// an option drops the typed answer. A multi-choice question keeps both.
export function chooseAskOption(answers: AskAnswers, question: AskQuestion, optionIndex: number): AskAnswers {
  const current = answers.selected[question.id] ?? [];
  if (question.multi) {
    const next = current.includes(optionIndex)
      ? current.filter((index) => index !== optionIndex)
      : [...current, optionIndex];
    return { ...answers, selected: { ...answers.selected, [question.id]: next } };
  }
  return {
    selected: { ...answers.selected, [question.id]: [optionIndex] },
    custom: { ...answers.custom, [question.id]: "" },
  };
}

export function typeAskAnswer(answers: AskAnswers, question: AskQuestion, text: string): AskAnswers {
  const custom = { ...answers.custom, [question.id]: text };
  if (question.multi || text.trim().length === 0) return { ...answers, custom };
  return { selected: { ...answers.selected, [question.id]: [] }, custom };
}

export function canSubmitAskAnswers(questions: AskQuestion[], answers: AskAnswers): boolean {
  return questions.every((question) =>
    (answers.selected[question.id]?.length ?? 0) > 0
    || (answers.custom[question.id]?.trim().length ?? 0) > 0);
}

export function askSubmissionValue(questions: AskQuestion[], answers: AskAnswers): string {
  return JSON.stringify({
    kind: "submit",
    results: questions.map((question) => {
      const customInput = answers.custom[question.id]?.trim();
      return {
        id: question.id,
        question: question.question,
        options: question.options.map((option) => option.label),
        multi: question.multi ?? false,
        selectedOptions: (answers.selected[question.id] ?? [])
          .map((index) => question.options[index]?.label)
          .filter((option): option is string => option !== undefined),
        ...(customInput ? { customInput } : {}),
      };
    }),
  });
}

export function ExtensionDialog({
  request,
  onRespond,
  onActivity,
  delivery,
}: {
  request: ExtensionDialogRequest;
  onRespond: (request: ExtensionDialogRequest, response: { value: string } | { confirmed: boolean } | { cancelled: true }) => void;
  /**
   * Reports choosing/typing in a timed ask or form so the server restarts its wait (lib/rpc-manager.ts
   * EXTENSION_UI_ACTIVITY); a form passes its current values as `data`.
   */
  onActivity?: (request: ExtensionDialogRequest, data?: string) => void;
  /** Non-null while this request's answer is in flight or after it failed. */
  delivery?: ExtensionResponseState | null;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(request.method === "editor" ? request.prefill ?? "" : "");
  const [askAnswers, setAskAnswers] = useState<AskAnswers>(() => (request.method === "ask" ? initialAskAnswers(request.questions) : { selected: {}, custom: {} }));
  const [planFeedback, setPlanFeedback] = useState("");
  const lastActivityRef = useRef(0);
  // Only a timed ask auto-selects; one report per second is enough to keep a 120s wait open.
  const reportActivity = useCallback(() => {
    if (request.method !== "ask" || !request.timeout || !onActivity) return;
    const now = Date.now();
    if (now - lastActivityRef.current < 1_000) return;
    lastActivityRef.current = now;
    onActivity(request);
  }, [request, onActivity]);

  const [answeredRequest, setAnsweredRequest] = useState(request);
  if (answeredRequest !== request) {
    setAnsweredRequest(request);
    setValue(request.method === "editor" ? request.prefill ?? "" : "");
    setPlanFeedback("");
    setAskAnswers(request.method === "ask" ? initialAskAnswers(request.questions) : { selected: {}, custom: {} });
  }

  const submitValue = () => {
    if (request.method === "confirm") {
      onRespond(request, { confirmed: true });
    } else {
      onRespond(request, { value });
    }
  };
  if (request.method === "form") {
    // No Escape cancel: Cancel ends the agent's turn, and a long form must not be lost to a stray key.
    return (
      <ResponseSurface focusKey={request.id} label={t("chat.agentQuestion")} delivery={delivery}>
        <AskForm key={request.id} request={request} onRespond={onRespond} onActivity={onActivity} delivery={delivery} />
      </ResponseSurface>
    );
  }
  if (request.method === "ask") {
    const canSubmit = canSubmitAskAnswers(request.questions, askAnswers);
    const submitAnswers = () => {
      if (!canSubmit) return;
      onRespond(request, { value: askSubmissionValue(request.questions, askAnswers) });
    };

    return (
      <ResponseSurface
        focusKey={request.id}
        label={t("chat.agentQuestion")}
        onCancel={() => onRespond(request, { cancelled: true })}
        delivery={delivery}
      >
        <div style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "12px 16px" }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ color: "var(--text)", fontSize: "var(--seed-font-size-t4-static)", fontWeight: 600 }}>{t("chat.agentQuestion")}</div>
              <div style={{ marginTop: 2, color: "var(--text-muted)", fontSize: "var(--seed-font-size-t3-static)" }}>{t("chat.agentQuestionHint")}</div>
              {request.timeout ? (
                <div style={{ marginTop: 2, color: "var(--text-muted)", fontSize: "var(--seed-font-size-t3-static)" }}>
                  {t("chat.askAutoSelectHint", { seconds: Math.round(request.timeout / 1000) })}
                </div>
              ) : null}
            </div>
          </div>

          <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: 16 }}>
            <div style={{ display: "grid", gap: 20 }}>
              {request.questions.map((question, questionIndex) => {
                const selected = askAnswers.selected[question.id] ?? [];
                return (
                  <section
                    key={question.id}
                    style={{
                      paddingTop: questionIndex === 0 ? 0 : 20,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginBottom: 10 }}>
                      {question.header && (
                        <span style={{ color: "var(--text-muted)", fontSize: "var(--seed-font-size-t2-static)", fontWeight: 600 }}>
                          {question.header}
                        </span>
                      )}
                      {request.questions.length > 1 && (
                        <span style={{ marginLeft: "auto", color: "var(--text-muted)", fontSize: "var(--seed-font-size-t2-static)", fontVariantNumeric: "tabular-nums" }}>
                          {questionIndex + 1}/{request.questions.length}
                        </span>
                      )}
                    </div>
                    <div style={{ marginBottom: 10, color: "var(--text)", fontSize: "var(--seed-font-size-t4-static)", fontWeight: 600, lineHeight: 1.5 }}>
                      {question.question}
                    </div>
                    <div
                      role={question.multi ? "group" : "radiogroup"}
                      aria-label={question.question}
                      style={{ display: "grid", gap: 4 }}
                    >
                      {question.options.map((option, optionIndex) => {
                        const checked = selected.includes(optionIndex);
                        const recommended = question.recommended === optionIndex;
                        return (
                          <button
                            key={`${question.id}:${optionIndex}`}
                            type="button"
                            role={question.multi ? "checkbox" : "radio"}
                            aria-checked={checked}
                            onClick={() => {
                              reportActivity();
                              setAskAnswers((current) => chooseAskOption(current, question, optionIndex));
                            }}
                            style={{
                              display: "grid",
                              gridTemplateColumns: "18px minmax(0, 1fr) auto",
                              alignItems: "start",
                              gap: 9,
                              width: "100%",
                              minHeight: 40,
                              padding: "9px 10px",
                              border: 0,
                              borderRadius: "var(--radius-control)",
                              background: checked ? "var(--bg-selected)" : "transparent",
                              color: "var(--text)",
                              cursor: "pointer",
                              textAlign: "left",
                            }}
                          >
                            <span
                              aria-hidden="true"
                              style={{
                                display: "grid",
                                placeItems: "center",
                                width: 16,
                                height: 16,
                                marginTop: 1,
                                border: 0,
                                borderRadius: question.multi ? "var(--radius-control)" : "50%",
                                background: checked ? "var(--seed-color-fg-neutral)" : "var(--bg-selected)",
                                color: "var(--seed-color-fg-neutral-inverted)",
                                fontSize: "var(--seed-font-size-t2-static)",
                                lineHeight: 1,
                              }}
                            >
                              {checked && (question.multi ? (
                                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                  <polyline points="2 5.2 4.1 7.2 8 2.8" />
                                </svg>
                              ) : (
                                <span style={{ width: 5, height: 5, borderRadius: "50%", background: "currentColor" }} />
                              ))}
                            </span>
                            <span style={{ minWidth: 0 }}>
                              <span style={{ display: "block", fontSize: "var(--seed-font-size-t4-static)", fontWeight: checked ? 600 : 500 }}>{option.label}</span>
                              {option.description && (
                                <span style={{ display: "block", marginTop: 3, color: "var(--text-muted)", fontSize: "var(--seed-font-size-t3-static)", lineHeight: 1.45 }}>
                                  {option.description}
                                </span>
                              )}
                              {checked && option.preview && (
                                <span style={{ display: "block", marginTop: 8, padding: "7px 8px", borderRadius: "var(--radius-control)", background: "var(--bg-hover)", color: "var(--text-muted)", fontSize: "var(--seed-font-size-t3-static)", lineHeight: 1.5, whiteSpace: "pre-wrap" }}>
                                  {option.preview}
                                </span>
                              )}
                            </span>
                            {recommended && (
                              <span style={{ color: "var(--text-muted)", fontSize: "var(--seed-font-size-t2-static)", fontWeight: 600 }}>
                                {t("chat.recommended")}
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                    <input
                      value={askAnswers.custom[question.id] ?? ""}
                      onChange={(event) => {
                        reportActivity();
                        const text = event.target.value;
                        setAskAnswers((current) => typeAskAnswer(current, question, text));
                      }}
                      onKeyDown={(event) => {
                        if ((event.metaKey || event.ctrlKey) && event.key === "Enter") submitAnswers();
                      }}
                      placeholder={t("chat.customAnswer")}
                      aria-label={t("chat.customAnswer")}
                      style={{
                        width: "100%",
                        height: 36,
                        marginTop: 9,
                        padding: "0 10px",
                        border: 0,
                        borderRadius: "var(--radius-control)",
                        // The shared :focus-visible ring is this app's only focus
                        // indication; an inline `outline: none` here would erase
                        // the cue for the one field in the question form.
                        background: "var(--bg)",
                        color: "var(--text)",
                        fontFamily: "var(--seed-font-family)",
                        fontSize: "var(--seed-font-size-t4-static)",
                      }}
                    />
                  </section>
                );
              })}
            </div>
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8, padding: "12px 16px" }}>
            <button
              type="button"
              onClick={() => onRespond(request, { cancelled: true })}
              style={{ minHeight: 36, padding: "0 12px", border: 0, borderRadius: "var(--radius-control)", background: "var(--bg-hover)", color: "var(--text-muted)", cursor: "pointer" }}
            >
              {t("chat.cancel")}
            </button>
            <button
              type="button"
              onClick={() => onRespond(request, { value: JSON.stringify({ kind: "chat" }) })}
              style={{ minHeight: 36, padding: "0 12px", border: 0, borderRadius: "var(--radius-control)", background: "var(--bg-hover)", color: "var(--text)", cursor: "pointer" }}
            >
              {t("chat.chatAboutThis")}
            </button>
            <button
              type="button"
              disabled={!canSubmit || delivery?.status === "sending"}
              onClick={submitAnswers}
              style={{
                minHeight: 36,
                padding: "0 14px",
                border: 0,
                borderRadius: "var(--radius-control)",
                background: canSubmit && delivery?.status !== "sending" ? "var(--seed-color-bg-neutral-inverted)" : "var(--seed-color-bg-disabled)",
                color: canSubmit && delivery?.status !== "sending" ? "var(--seed-color-fg-neutral-inverted)" : "var(--seed-color-fg-disabled)",
                cursor: canSubmit && delivery?.status !== "sending" ? "pointer" : "not-allowed",
                fontWeight: 600,
              }}
            >
              {delivery?.status === "sending" ? t("chat.responseSending") : t("chat.submitAnswer")}
            </button>
          </div>
        </div>
      </ResponseSurface>
    );
  }

  if (request.method === "plan_review") {
    return (
      <ResponseSurface
        focusKey={request.id}
        labelledBy={`plan-review-${request.id}`}
        maxBlockSize="min(64dvh, 760px)"
        delivery={delivery}
      >
        <div style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
          <div style={{ padding: "12px 16px" }}>
            <div style={{ color: "var(--text-muted)", fontSize: "var(--seed-font-size-t2-static)", fontWeight: 600 }}>
              {t("chat.planApproval")}
            </div>
            <div id={`plan-review-${request.id}`} style={{ marginTop: 4, color: "var(--text)", fontSize: "var(--seed-font-size-t5-static)", fontWeight: 600 }}>
              {request.title}
            </div>
            <div style={{ marginTop: 5, color: "var(--text-muted)", fontFamily: "var(--font-mono)", fontSize: "var(--seed-font-size-t2-static)", overflowWrap: "anywhere" }}>
              {request.planFilePath}
            </div>
          </div>

          <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: "18px 20px" }}>
            <MarkdownBody>{request.planContent}</MarkdownBody>
          </div>

          <div style={{ padding: "12px 16px" }}>
            <textarea
              value={planFeedback}
              onChange={(event) => setPlanFeedback(event.target.value)}
              placeholder={t("chat.planFeedback")}
              aria-label={t("chat.planFeedback")}
              style={{
                width: "100%",
                minHeight: 64,
                maxHeight: 150,
                padding: "9px 10px",
                border: 0,
                borderRadius: "var(--radius-control)",
                outline: "none",
                resize: "vertical",
                background: "var(--bg)",
                color: "var(--text)",
                fontFamily: "var(--seed-font-family)",
                fontSize: "var(--seed-font-size-t4-static)",
                lineHeight: 1.5,
              }}
            />
            <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8, marginTop: 9 }}>
              <button
                type="button"
                onClick={() => onRespond(request, {
                  value: JSON.stringify({ action: "refine", feedback: planFeedback.trim() }),
                })}
                style={{ minHeight: 36, padding: "0 12px", border: 0, borderRadius: "var(--radius-control)", background: "var(--bg-hover)", color: "var(--text)", cursor: "pointer" }}
              >
                {t("chat.refinePlan")}
              </button>
              <button
                type="button"
                onClick={() => onRespond(request, { value: JSON.stringify({ action: "approve" }) })}
                style={{ minHeight: 36, padding: "0 14px", border: 0, borderRadius: "var(--radius-control)", background: "var(--seed-color-bg-neutral-inverted)", color: "var(--seed-color-fg-neutral-inverted)", cursor: "pointer", fontWeight: 600 }}
              >
                {t("chat.approvePlan")}
              </button>
            </div>
          </div>
        </div>
      </ResponseSurface>
    );
  }

  const titleBreak = request.title.search(/\r?\n\r?\n/);
  const heading = titleBreak < 0 ? request.title : request.title.slice(0, titleBreak);
  const detail = titleBreak < 0 ? "" : request.title.slice(titleBreak);

  return (
    <ResponseSurface
      focusKey={request.id}
      labelledBy={`extension-request-${request.id}`}
      // confirm/select/input/editor all cancel on Escape, and the surface owns
      // that one handler so a focused control no longer decides it.
      onCancel={() => onRespond(request, { cancelled: true })}
      delivery={delivery}
    >
      <div style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
        {/* The title scrolls with the choices: held outside, a long question left them a sliver to scroll in. */}
        <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: "12px 14px 14px" }}>
          <div id={`extension-request-${request.id}`} style={{ color: "var(--text)", fontSize: "var(--seed-font-size-t4-static)", fontWeight: 600, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
            {heading}
            {detail && <span style={{ fontSize: "var(--seed-font-size-t3-static)", fontWeight: 400, lineHeight: 1.5 }}>{detail}</span>}
          </div>
          <div style={{ margin: "3px 0 14px", color: "var(--text-muted)", fontSize: "var(--seed-font-size-t2-static)", fontFamily: "var(--font-mono)" }}>{t("chat.extensionRequest")}</div>
          {request.method === "confirm" && (
            <div style={{ color: "var(--text-muted)", fontSize: "var(--seed-font-size-t3-static)", lineHeight: 1.6, whiteSpace: "pre-wrap" }}>{request.message}</div>
          )}
          {request.method === "select" && (
            <div style={{ display: "grid", gap: 8 }}>
              {request.options.map((option, index) => (
                <button
                  key={option}
                  onClick={() => onRespond(request, { value: option })}
                  style={{
                    width: "100%",
                    minHeight: 40,
                    padding: "9px 10px",
                    borderRadius: "var(--radius-control)",
                    border: 0,
                    background: "var(--bg-hover)",
                    color: "var(--text)",
                    cursor: "pointer",
                    textAlign: "left",
                    fontSize: "var(--seed-font-size-t4-static)",
                  }}
                >
                  {option}
                  {request.optionDetails?.[index]?.description && (
                    <span style={{ display: "block", marginTop: 3, color: "var(--text-muted)", fontSize: "var(--seed-font-size-t3-static)", lineHeight: 1.45 }}>
                      {request.optionDetails[index].description}
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}
          {request.method === "input" && (
            <input
              autoFocus
              value={value}
              placeholder={request.placeholder}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") submitValue();
              }}
              style={{
                width: "100%",
                padding: "9px 10px",
                borderRadius: "var(--radius-control)",
                border: 0,
                background: "var(--bg)",
                color: "var(--text)",
                outline: "none",
                fontSize: "var(--seed-font-size-t4-static)",
              }}
            />
          )}
          {request.method === "editor" && (
            <textarea
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") submitValue();
              }}
              style={{
                width: "100%",
                minHeight: 220,
                padding: 10,
                borderRadius: "var(--radius-control)",
                border: 0,
                background: "var(--bg)",
                color: "var(--text)",
                outline: "none",
                resize: "vertical",
                fontSize: "var(--seed-font-size-t3-static)",
                lineHeight: 1.55,
                fontFamily: "var(--font-mono)",
              }}
            />
          )}
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8, padding: "12px 14px" }}>
          <button
            onClick={() => onRespond(request, { cancelled: true })}
            style={{
              minHeight: 36,
              padding: "0 12px",
              borderRadius: "var(--radius-control)",
              border: 0,
              background: "var(--bg-hover)",
              color: "var(--text-muted)",
              cursor: "pointer",
            }}
          >
            {t("chat.cancel")}
          </button>
          {request.method === "confirm" ? (
            <button
              onClick={submitValue}
              style={{
                minHeight: 36,
                padding: "0 14px",
                borderRadius: "var(--radius-control)",
                border: 0,
                background: "var(--seed-color-bg-neutral-inverted)",
                color: "var(--seed-color-fg-neutral-inverted)",
                cursor: "pointer",
                fontWeight: 600,
              }}
            >
              {t("chat.confirm")}
            </button>
          ) : request.method !== "select" ? (
            <button
              onClick={submitValue}
              style={{
                minHeight: 36,
                padding: "0 14px",
                borderRadius: "var(--radius-control)",
                border: 0,
                background: "var(--seed-color-bg-neutral-inverted)",
                color: "var(--seed-color-fg-neutral-inverted)",
                cursor: "pointer",
                fontWeight: 600,
              }}
            >
              {t("chat.submit")}
            </button>
          ) : null}
        </div>
      </div>
    </ResponseSurface>
  );
}

type ExtensionCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;

function renderAnsiLine(line: string, keyPrefix: string): ReactNode[] {
  return parseAnsiLine(line).map((segment, index) => (
    Object.keys(segment.style).length > 0
      ? <span key={`${keyPrefix}-${index}`} style={segment.style}>{segment.text}</span>
      : segment.text
  ));
}

export function ExtensionCustomPanel({
  request,
  onInput,
}: {
  request: ExtensionCustomRequest;
  onInput: (request: ExtensionCustomRequest, data: string) => void;
}) {
  const { t } = useI18n();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const displayLines = normalizeCustomPanelLines(request.lines);

  useEffect(() => {
    inputRef.current?.focus();
  }, [request.id]);

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 95,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 20,
        background: "var(--seed-color-bg-overlay-muted)",
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest("button")) inputRef.current?.focus();
        }}
        style={{
          position: "relative",
          width: "min(920px, 100%)",
          maxHeight: "min(760px, calc(100vh - 40px))",
          border: 0,
          borderRadius: "var(--radius-surface)",
          background: "var(--bg)",
          boxShadow: "var(--seed-shadow-s3)",
          overflow: "hidden",
          outline: "none",
        }}
      >
        <textarea
          ref={inputRef}
           aria-label={t("chat.extensionInput")}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onKeyDown={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing) return;
            const data = toTerminalKeyData(event);
            if (!data) return;
            event.preventDefault();
            event.stopPropagation();
            onInput(request, data);
          }}
          onInput={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing) return;
            const text = event.currentTarget.value;
            event.currentTarget.value = "";
            if (text) onInput(request, text);
          }}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            const input = event.currentTarget;
            queueMicrotask(() => {
              const text = input.value;
              input.value = "";
              if (text) onInput(request, text);
            });
          }}
          onPaste={(event) => {
            event.preventDefault();
            const text = event.clipboardData.getData("text");
            if (text) onInput(request, asBracketedPaste(text));
          }}
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            padding: 0,
            border: 0,
            opacity: 0,
            pointerEvents: "none",
          }}
        />
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "10px 12px", background: "var(--bg-panel)" }}>
           <div style={{ color: "var(--text)", fontSize: 13, fontWeight: 650 }}>{t("chat.extensionPanel")}</div>
          <button
            onClick={() => onInput(request, "\x03")}
            style={{
              padding: "5px 9px",
              borderRadius: "var(--radius-control)",
              border: 0,
              background: "var(--bg-hover)",
              color: "var(--text-muted)",
              cursor: "pointer",
              fontSize: 12,
            }}
          >
             {t("chat.close")}
          </button>
        </div>
        <pre
          style={{
            margin: 0,
            padding: 14,
            maxHeight: "calc(min(760px, 100vh - 40px) - 48px)",
            overflow: "auto",
            background: "var(--bg-panel)",
            color: "var(--text)",
            fontFamily: "var(--font-mono)",
            fontSize: 13,
            lineHeight: 1.45,
            whiteSpace: "pre",
          }}
        >
          {(displayLines.length ? displayLines : [""]).map((line, index, allLines) => (
            <Fragment key={index}>
              {renderAnsiLine(line, `line-${index}`)}
              {index < allLines.length - 1 ? "\n" : null}
            </Fragment>
          ))}
        </pre>
      </div>
    </div>
  );
}
