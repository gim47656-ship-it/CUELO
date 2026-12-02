"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { readAloud } from "./read-aloud";
import type { TranslatorLanguage } from "@/lib/translator-languages";

export interface Speech {
  supported: boolean;
  speakingKey: string | null;
  failedKey: string | null;
  speak: (key: string, text: string, language: TranslatorLanguage) => void;
  cancel: () => void;
}

/** `natural`: read with the server's ElevenLabs voice first (falls back to the native voice). */
export function useSpeech(natural = false): Speech {
  const naturalRef = useRef(natural);
  naturalRef.current = natural;
  const [supported, setSupported] = useState(false);
  const active = useRef<AbortController | null>(null);
  const context = useRef<AudioContext | null>(null);
  const [speakingKey, setSpeakingKey] = useState<string | null>(null);
  const [failedKey, setFailedKey] = useState<string | null>(null);

  useEffect(() => {
    // Prime native voice discovery; readAloud checks the live list at each request.
    window.speechSynthesis?.getVoices();
    setSupported(!!window.speechSynthesis || typeof AudioContext === "function");
    return () => {
      active.current?.abort();
      void context.current?.close().catch(() => {});
      context.current = null;
    };
  }, []);

  const cancel = useCallback(() => {
    active.current?.abort();
    active.current = null;
    setSpeakingKey(null);
    setFailedKey(null);
  }, []);

  const speak = useCallback((key: string, text: string, language: TranslatorLanguage) => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setFailedKey(null);
    setSpeakingKey(key);
    // Unlock fallback audio on the tap, not from a later asynchronous native error.
    if (typeof AudioContext === "function") {
      try { context.current ??= new AudioContext(); void context.current.resume().catch(() => {}); }
      catch { /* A working native voice does not require WebAudio. */ }
    }
    void readAloud(text, language, controller.signal, () => context.current ??= new AudioContext(), undefined, naturalRef.current).catch(() => {
      if (!controller.signal.aborted) setFailedKey(key);
    }).finally(() => { if (!controller.signal.aborted) setSpeakingKey(null); });
  }, []);

  return { supported, speakingKey, failedKey, speak, cancel };
}
