"use client";

import { useRef, useState, type PointerEvent, type ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { AskFormBlock, AskFormCard } from "@/lib/ask-form/types";

const SWIPE_DISTANCE = 52;

/** A finished touch drag's verdict: far enough and mostly sideways answers (right = yes, left = no); anything else answers nothing. */
export function swipeVerdict(x: number, y: number): boolean | undefined {
  return Math.abs(x) >= SWIPE_DISTANCE && Math.abs(x) > Math.abs(y) ? x > 0 : undefined;
}

export function AskFormDeck({ cards, verdicts, disabled, onVerdict, renderBlock }: {
  cards: AskFormCard[];
  verdicts: readonly (boolean | undefined)[];
  disabled: boolean;
  onVerdict: (index: number, verdict: boolean | undefined) => void;
  renderBlock: (block: AskFormBlock, index: number) => ReactNode;
}) {
  const { t } = useI18n();
  const [index, setIndex] = useState(0);
  const progressRef = useRef<HTMLParagraphElement>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const card = cards[index];
  const choice = verdicts[index];

  const goTo = (next: number) => {
    progressRef.current?.focus();
    setIndex(next);
  };

  const answer = (value: boolean | undefined) => {
    if (disabled || !card) return;
    onVerdict(index, value);
    goTo(index + 1);
  };

  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || !event.isPrimary || event.pointerType !== "touch" || !(event.target instanceof Element) ||
        event.target.closest("button, a, [tabindex]")) return;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const moveDrag = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (start?.id !== event.pointerId) return;
    const x = event.clientX - start.x;
    const y = event.clientY - start.y;
    const offset = Math.abs(x) > Math.max(10, Math.abs(y)) ? x : 0;
    event.currentTarget.style.setProperty("--ask-deck-drag", `${offset}px`);
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (start?.id !== event.pointerId) return;
    drag.current = null;
    event.currentTarget.style.removeProperty("--ask-deck-drag");
    if (event.type !== "pointerup") return;
    const verdict = swipeVerdict(event.clientX - start.x, event.clientY - start.y);
    if (verdict !== undefined) answer(verdict);
  };

  return (
    <div className="ask-form-deck">
      <p ref={progressRef} role="status" tabIndex={-1} className="ask-form-deck-progress">
        {card ? t("chat.askDeckProgress", { current: index + 1, total: cards.length }) : t("chat.askDeckDone")}
      </p>
      {card && (
        <>
          <p className="ask-form-deck-hint">{t("chat.askDeckHint")}</p>
          <div className="ask-form-deck-card-viewport">
            <div
              key={card.name}
              className="ask-form-deck-card"
              onPointerDown={startDrag}
              onPointerMove={moveDrag}
              onPointerUp={endDrag}
              onPointerCancel={endDrag}
              onLostPointerCapture={endDrag}
            >
              {card.blocks.map(renderBlock)}
            </div>
          </div>
          <div className="ask-form-deck-actions">
            <button type="button" disabled={disabled} aria-pressed={choice === false} onClick={() => answer(false)}>
              <span aria-hidden="true">← </span>{card.no}
            </button>
            <button type="button" disabled={disabled} aria-pressed={choice === true} onClick={() => answer(true)}>
              {card.yes}<span aria-hidden="true"> →</span>
            </button>
            <button type="button" disabled={disabled} data-skip="" onClick={() => answer(undefined)}>{t("chat.askDeckSkip")}</button>
          </div>
        </>
      )}
      {index > 0 && (
        <button type="button" disabled={disabled} className="ask-form-deck-previous" onClick={() => goTo(index - 1)}>
          {t("chat.askDeckPrevious")}
        </button>
      )}
    </div>
  );
}
