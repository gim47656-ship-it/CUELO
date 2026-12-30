"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { copyText } from "@/lib/clipboard";
import { CopySelection } from "./studio/CopySelection";

type Attempt = { source: string | undefined; copied?: string; manual?: string };

/** Only the latest attempt for the visible source can show feedback. */
export function useTextCopy(source: string | undefined, duration = 1500) {
  const { locale } = useI18n();
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  if (attempt && attempt.source !== source) setAttempt(null);

  useEffect(() => {
    if (!attempt?.copied) return;
    const timer = setTimeout(() => setAttempt(current => current === attempt ? null : current), duration);
    return () => clearTimeout(timer);
  }, [attempt, duration]);

  const copy = (text: string, field = "text") => {
    const pending = { source };
    setAttempt(pending);
    const finish = (result: Attempt) => setAttempt(current => current === pending ? result : current);
    void copyText(text).then(
      () => finish({ source, copied: field }),
      () => finish({ source, manual: text }),
    );
  };
  const selection = attempt?.manual !== undefined
    ? <CopySelection text={attempt.manual} ko={locale === "ko"} close={() => setAttempt(null)} />
    : null;
  return { copy, copied: attempt?.copied, selection };
}
