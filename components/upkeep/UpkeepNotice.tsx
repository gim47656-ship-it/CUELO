"use client";

import { useEffect } from "react";
import { UPKEEP_TEXT as T } from "./text";

/** 보수 화면을 닫은 뒤 작업 화면 아래쪽에 잠깐 뜨는 안내. 몇 초 뒤 스스로 사라진다. */
export function UpkeepNotice({ message, onDismiss }: { message: string | null; onDismiss: () => void }) {
  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(onDismiss, 8000);
    return () => window.clearTimeout(timer);
  }, [message, onDismiss]);
  if (!message) return null;
  return (
    <div className="upkeep-notice" role="status">
      <p>{message}</p>
      <button type="button" onClick={onDismiss} aria-label={T.dismiss} title={T.dismiss}>✕</button>
    </div>
  );
}
