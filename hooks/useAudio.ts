"use client";

import { useState, useRef, useCallback, useEffect } from "react";

function playTone(ctx: AudioContext) {
  const now = ctx.currentTime;
  const freqs = [523.25, 659.25];
  freqs.forEach((freq, i) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.type = "sine";
    osc.frequency.value = freq;
    const t = now + i * 0.18;
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(0.18, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, t + 0.45);
    osc.start(t);
    osc.stop(t + 0.45);
  });
}

/** The two-note attention tone: a turn ended, or a dialog waits for the user. */
export function useAudio() {
  const [enabled, setEnabled] = useState<boolean>(() => {
    if (typeof window === "undefined") return true;
    try {
      const stored = localStorage.getItem("omp-sound-enabled");
      return stored === null || stored === "true";
    } catch {
      return true;
    }
  });

  const enabledRef = useRef(enabled);
  useEffect(() => { enabledRef.current = enabled; }, [enabled]);

  // Reuse a single AudioContext so it can be resumed if the browser
  // autoplay policy suspends it (contexts created outside user gestures
  // start in "suspended" state and produce no sound).
  const ctxRef = useRef<AudioContext | null>(null);
  const requestRef = useRef(0);
  const getCtx = useCallback((): AudioContext | null => {
    if (ctxRef.current && ctxRef.current.state !== "closed") return ctxRef.current;
    try {
      ctxRef.current = new AudioContext();
    } catch {
      return null;
    }
    return ctxRef.current;
  }, []);

  const unlockAudio = useCallback((force = false) => {
    if (!force && !enabledRef.current) return;
    const ctx = getCtx();
    if (!ctx || ctx.state !== "suspended") return;
    ctx.resume().catch(() => {});
  }, [getCtx]);

  // 브라우저는 사용자 조작 전 소리를 막는다. 업데이트 뒤 자동 새로고침된 탭은 입력창을 건드리기 전까지
  // 잠겨 있어 알림음이 조용히 사라졌다. 화면 어디든 첫 클릭·키 입력에서 푼다.
  useEffect(() => {
    const unlock = () => unlockAudio();
    const options = { capture: true, passive: true } as const;
    window.addEventListener("pointerdown", unlock, options);
    window.addEventListener("keydown", unlock, options);
    return () => {
      window.removeEventListener("pointerdown", unlock, options);
      window.removeEventListener("keydown", unlock, options);
    };
  }, [unlockAudio]);

  const toggle = useCallback(() => {
    const next = !enabledRef.current;
    if (next) unlockAudio(true);
    enabledRef.current = next;
    try {
      localStorage.setItem("omp-sound-enabled", String(next));
    } catch {
      // 설정을 저장할 수 없어도 현재 탭에서는 음소거를 유지한다.
    }
    setEnabled(next);
  }, [unlockAudio]);

  /** Returns a cancel for a tone still held by a locked context, for when its reason is gone before the first gesture. */
  const playAttention = useCallback((): (() => void) | undefined => {
    if (!enabledRef.current) return;
    const ctx = getCtx();
    if (!ctx) return;
    // A locked context holds every resume() until the first gesture; only the latest request may sound then.
    const request = ++requestRef.current;
    const play = () => {
      if (request !== requestRef.current || !enabledRef.current) return;
      try {
        playTone(ctx);
      } catch {
        // AudioContext not available
      }
    };
    if (ctx.state !== "suspended") {
      play();
      return;
    }
    ctx.resume().then(play).catch(() => {});
    return () => { if (request === requestRef.current) requestRef.current += 1; };
  }, [getCtx]);

  return { soundEnabled: enabled, onSoundToggle: toggle, playAttention, unlockAudio };
}
