"use client";

import { useId, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { useI18n } from "@/hooks/useI18n";
import { firstAskFormQuestion } from "@/lib/ask-form/answers";
import type { AskFormRequest } from "../AskForm";
import { InboxQuestion } from "./ExtensionDialog";

interface Props {
  questions: readonly AskFormRequest[];
  onRespond: (request: AskFormRequest, response: { value: string } | { cancelled: true }) => Promise<void>;
  mobile: boolean;
  keyboardOpen: boolean;
}

/** Keep the same keyed forms mounted when folding, changing questions or rotating the phone. */
export function QuestionInbox({ questions, onRespond, mobile, keyboardOpen }: Props) {
  const { t } = useI18n();
  const id = useId();
  const panel = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState({ id: questions[0]?.id, index: 0 });
  const found = questions.findIndex((question) => question.id === selected.id);
  const index = found >= 0 ? found : Math.min(selected.index, questions.length - 1);
  const current = questions[index];
  // Removing a question on another device should not change the one being edited.
  if (current && (selected.id !== current.id || index !== selected.index)) setSelected({ id: current.id, index });
  const choose = (position: number) => {
    const question = questions[position];
    if (question) setSelected({ id: question.id, index: position });
  };

  useLayoutEffect(() => {
    const dialog = panel.current;
    if (!open || !dialog) return;
    if (mobile) dialog.showModal();
    else dialog.open = true; // Inline on desktop; do not take focus away from the conversation.
    return () => dialog.close();
  }, [open, mobile]);

  useLayoutEffect(() => {
    const dialog = panel.current;
    if (!dialog || !mobile || !open) return;
    const observer = new ResizeObserver(() => {
      const input = document.activeElement;
      if (input instanceof HTMLElement && dialog.contains(input) && input.matches("input, textarea, select")) {
        input.scrollIntoView({ block: "nearest" });
      }
    });
    observer.observe(dialog);
    return () => observer.disconnect();
  }, [mobile, open]);

  // Only the handle owns a vertical drag. A swipe on the form scrolls its body as usual.
  const drag = useRef<{ pointer: number; start: number; top: number; height: number } | null>(null);
  const moved = useRef(false);
  const startDrag = (event: PointerEvent<HTMLButtonElement>) => {
    const dialog = panel.current;
    if (!dialog || event.button !== 0 || !event.isPrimary) return;
    const bounds = dialog.getBoundingClientRect();
    drag.current = { pointer: event.pointerId, start: event.clientY, top: bounds.top, height: bounds.bottom };
    moved.current = false;
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const moveDrag = (event: PointerEvent<HTMLButtonElement>) => {
    const start = drag.current;
    if (!start || start.pointer !== event.pointerId) return;
    const distance = event.clientY - start.start;
    if (!moved.current && Math.abs(distance) < 5) return;
    moved.current = true;
    const top = Math.max(0, Math.min(start.height - 260, start.top + distance));
    panel.current?.style.setProperty("--question-offset", String(top / start.height));
  };
  const toggleSize = () => {
    const dialog = panel.current;
    if (dialog) dialog.style.setProperty("--question-offset", dialog.getBoundingClientRect().top < 48 ? "0.4" : "0");
  };
  const label = t("chat.inboxQuestions", { count: questions.length });
  return (
    <div className="question-inbox">
      <button type="button" className="question-inbox-trigger" aria-expanded={open} aria-controls={id}
        aria-haspopup={mobile ? "dialog" : undefined} onClick={() => setOpen(!open)}>
        <span aria-hidden="true">{open ? "▾" : "▸"}</span> {label}
      </button>
      <dialog id={id} ref={panel} className="question-inbox-panel" data-phone={mobile || undefined}
        data-dismissible-layer="" data-capture-keys={mobile || undefined}
        data-keyboard={keyboardOpen || undefined} aria-label={label} onCancel={(event) => { event.preventDefault(); setOpen(false); }}>
        {mobile && <header className="question-inbox-head">
          <button type="button" className="question-inbox-handle" aria-label={t("chat.inboxResize")}
            onPointerDown={startDrag} onPointerMove={moveDrag} onLostPointerCapture={() => { drag.current = null; }}
            onClick={(event) => { if (!moved.current || !event.detail) toggleSize(); }}>
            <span aria-hidden="true" />{label}
          </button>
          <button type="button" onClick={() => setOpen(false)}>{t("chat.inboxFold")}</button>
          {questions.length > 1 && <div className="question-inbox-navigation">
            <button type="button" disabled={index === 0} aria-label={t("chat.inboxPrevious")} onClick={() => choose(index - 1)}>‹</button>
            <select aria-label={t("chat.inboxChoose")} value={index} onChange={(event) => choose(Number(event.target.value))}>
              {questions.map((question, position) => (
                <option key={question.id} value={position}>{position + 1}/{questions.length} — {firstAskFormQuestion(question.form)}</option>
              ))}
            </select>
            <button type="button" disabled={index === questions.length - 1} aria-label={t("chat.inboxNext")} onClick={() => choose(index + 1)}>›</button>
          </div>}
        </header>}
        <p className="question-inbox-hint">{t("chat.inboxLifetime")}</p>
        {questions.map((request, position) => (
          <div className="question-inbox-item" key={request.id} hidden={mobile && position !== index}>
            <InboxQuestion request={request} onRespond={onRespond} />
          </div>
        ))}
      </dialog>
    </div>
  );
}
