"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Maximize2, Volume2, Square } from "lucide-react";
import { READING_LANGUAGES } from "@/lib/translator-context";
import { loadReading, type ReadingPriority, type ShowCardContent } from "./ShowCard";
import { useTranslatorText } from "./i18n";
import type { Speech } from "./useSpeech";
import type { BubbleText, ConversationTurn } from "./conversation-display";
import { VOICE_COPY } from "./voice-copy";

/** A voice line with its Hangul reading underneath once final and on screen. */
function ReadingLine({ line, className, only, priority, renderText, load }: {
  line: BubbleText; className: string; only?: boolean; priority: ReadingPriority; renderText: (text: string) => ReactNode; load: boolean;
}) {
  const [fetched, setFetched] = useState<{ text: string; reading: string } | null>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const language = line.language;
  useEffect(() => {
    if (!load || !line.loadReading || !line.final || !language || !READING_LANGUAGES.includes(language.code) || typeof IntersectionObserver === "undefined") return;
    let current = true;
    const element = textRef.current;
    if (!element) return;
    // A restored history can have 200 segments. A fling past a line must not launch model work.
    let timer: number | undefined;
    const observer = new IntersectionObserver((entries) => {
      window.clearTimeout(timer);
      if (!entries.at(-1)?.isIntersecting) return;
      timer = window.setTimeout(() => {
        observer.disconnect();
        void loadReading(`${language.code}\u0000${line.text}`, line.text, language, priority).then((reading) => {
          if (current && reading) setFetched({ text: line.text, reading });
        });
      }, 400);
    });
    observer.observe(element);
    return () => { current = false; observer.disconnect(); window.clearTimeout(timer); };
  }, [language, line.final, line.loadReading, line.text, load, priority]);
  const reading = line.reading ?? (fetched?.text === line.text ? fetched.reading : undefined);
  return <>
    <span ref={textRef} className={className} data-only={only ? "true" : undefined} lang={language?.tag}>{renderText(line.text)}</span>
    {reading ? <span className="translator-reading" lang="ko">{reading}</span> : null}
  </>;
}

export function ConversationBubble({ turn, latest, visible, speech, onShow, onCorrect, onRetry, translating, renderText, children }: {
  turn: ConversationTurn; latest: boolean; visible: boolean; speech: Speech; onShow: (card: ShowCardContent) => void;
  onCorrect?: () => void; onRetry?: () => void; translating?: boolean;
  renderText: (text: string) => ReactNode; children?: ReactNode;
}) {
  const { tt, locale } = useTranslatorText();
  const voiceCopy = VOICE_COPY[locale === "ko" ? "ko" : "en"];
  const translation = turn.translations.at(-1);
  const content = translation ?? turn.originals.at(-1);
  const language = content?.language ?? content?.fallbackLanguage;
  const card = content && language ? { text: content.text, language, reading: content.reading } : null;
  const speaking = speech.speakingKey === turn.key;
  const failed = speech.failedKey === turn.key;
  const showAction = latest || !!onCorrect;
  const delayed = turn.voiceLines.some(({ segment }) => segment.recognitionDelayed);
  const delayNotice = delayed ? <p className="translator-pending" role="status">{voiceCopy.recognitionDelayed}</p> : null;
  if (delayed && !content?.text.trim()) return delayNotice;
  return <article className="translator-entry" data-side={turn.side} data-latest={latest ? "true" : undefined} data-speaker-start={turn.speakerStart ? "true" : undefined} aria-busy={turn.pending || translating || undefined}>
    {turn.speakerStart ? <span className="translator-speaker">{tt(turn.side === "me" ? "translator.me" : "translator.them")}</span> : null}
    <button type="button" className="translator-bubble" title={onCorrect ? voiceCopy.correctSpeaker : tt("translator.cardTitle")} onClick={() => { if (onCorrect) onCorrect(); else if (card) onShow(card); }}>
      <span className="sr-only">{onCorrect ? voiceCopy.correctSpeaker : tt("translator.cardTitle")}</span>
      {turn.translations.map((line) => <ReadingLine key={line.key} line={line} className="translator-translation" priority="background" renderText={renderText} load={visible} />)}
      {turn.originals.map((line) => <ReadingLine key={line.key} line={line} className="translator-original" only={!turn.translations.length} priority="later" renderText={renderText} load={visible} />)}
    </button>
    {delayNotice}
    {onRetry ? <button type="button" className="translator-voice-retry" onClick={onRetry}>{voiceCopy.translationFailed}</button> : null}
    {translating && !translation ? <p className="translator-pending" role="status">{tt("translator.translationPending")}</p> : null}
    {children}
    {translation && card && (showAction || translation.final) ? <div className="translator-bubble-controls">
      <div className="translator-bubble-actions">
        {showAction ? <button type="button" onClick={() => onShow(card)}><Maximize2 size={18} aria-hidden="true" />{tt("translator.cardTitle")}</button> : null}
        {translation.final || speaking ? <button type="button" disabled={!speech.supported} aria-pressed={speaking} onClick={() => speaking ? speech.cancel() : speech.speak(turn.key, card.text, card.language)}>
          {speaking ? <Square size={16} aria-hidden="true" /> : <Volume2 size={18} aria-hidden="true" />}{tt(speaking ? "translator.speakStop" : "translator.speak")}
        </button> : null}
      </div>
      {speaking ? <p className="translator-volume-hint" role="status">{tt("translator.volumeHint")}</p> : null}
      {failed ? <p className="translator-card-notice" role="status">{tt("translator.speakFailed")}</p> : null}
    </div> : null}
  </article>;
}
