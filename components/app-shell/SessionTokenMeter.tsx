"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { SessionTokenReading } from "@/lib/api-types";
import styles from "./SessionTokenMeter.module.css";

type Mark = Pick<SessionTokenReading, "after" | "at">;

function savedMark(key: string): Mark | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? "null");
    return typeof value?.after === "string" && Number.isFinite(value.at) ? value : null;
  } catch {
    return null;
  }
}

// Mounted only while this session's info panel is open. No polling or background reads.
export function SessionTokenMeter({ sessionId, replies }: { sessionId: string; replies: number }) {
  const { t, locale } = useI18n();
  const key = `cuelo:token-mark:${sessionId}`;
  const [mark, setMark] = useState(() => savedMark(key));
  const [reading, setReading] = useState<SessionTokenReading | null>(null);
  const [status, setStatus] = useState<"ready" | "pending" | "failed" | "lost">("ready");
  const [unsaved, setUnsaved] = useState(false);
  const action = useRef<HTMLButtonElement>(null);
  const request = useRef<AbortController | null>(null);
  const observedReplies = useRef<number | null>(null);

  const measure = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setStatus("pending");
    observedReplies.current = replies;
    try {
      const query = mark ? `?after=${encodeURIComponent(mark.after)}` : "";
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/usage${query}`, {
        signal: controller.signal, cache: "no-store",
      });
      if (controller.signal.aborted) return;
      if (response.status === 409) {
        setReading(null);
        setStatus("lost");
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const sample: SessionTokenReading = await response.json();
      if (controller.signal.aborted) return;
      if (!mark) {
        const start = { after: sample.after, at: sample.at };
        setMark(start);
        try {
          sessionStorage.setItem(key, JSON.stringify(start));
        } catch {
          setUnsaved(true);
        }
      }
      setReading(sample);
      setStatus("ready");
    } catch {
      if (!controller.signal.aborted) setStatus("failed");
    }
  }, [key, mark, replies, sessionId]);

  useEffect(() => {
    if (mark && observedReplies.current !== replies) void measure();
  }, [mark, measure, replies]);
  useEffect(() => () => {
    request.current?.abort();
    observedReplies.current = null;
  }, []);

  function clear() {
    request.current?.abort();
    try {
      sessionStorage.removeItem(key);
    } catch {
      if (!unsaved) {
        setStatus("failed");
        return;
      }
    }
    setUnsaved(false);
    setMark(null);
    setReading(null);
    setStatus("ready");
    requestAnimationFrame(() => action.current?.focus());
  }

  const time = (at: number) => new Date(at).toLocaleString(locale, {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  return (
    <section className={styles.meter} aria-label={t("session.meterTitle")}>
      <div className={styles.actions}>
        {mark && <strong>{t("session.meterTitle")}</strong>}
        {status !== "lost" && (
          <button ref={action} type="button" onClick={status === "pending" ? undefined : measure} aria-disabled={status === "pending"}>
            {t(mark ? "i18n.refresh" : "session.meterStart")}
          </button>
        )}
        {mark && <button type="button" onClick={clear}>{t("session.meterClear")}</button>}
      </div>
      {mark && reading && (
        <>
          <div>{time(mark.at)} – {time(reading.at)}</div>
          <dl className={styles.counts}>
            {(["input", "output", "cacheRead", "cacheWrite", "total"] as const).map(field => (
              <div key={field}>
                <dt>{t(`session.${field}`)}</dt>
                <dd>{reading.missing && !reading.counted ? "—" : reading[field].toLocaleString(locale)}</dd>
              </div>
            ))}
          </dl>
          <div>{t("session.meterScope", { count: reading.counted.toLocaleString(locale) })}</div>
          {reading.missing > 0 && <div className={styles.notice}>{t("session.meterMissing", { count: reading.missing })}</div>}
        </>
      )}
      <div role="status" className={styles.notice}>
        {status === "failed" && t("session.meterFailed")}
        {status === "lost" && t("session.meterLost")}
        {unsaved && t("session.meterUnsaved")}
      </div>
    </section>
  );
}
