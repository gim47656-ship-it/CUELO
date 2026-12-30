"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { SessionTokenReading } from "@/lib/api-types";
import styles from "./SessionTokenMeter.module.css";

type Mark = Pick<SessionTokenReading, "after" | "at">;
type Measurement = Mark & { last?: SessionTokenReading };

function savedMark(key: string): Measurement | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (typeof value?.after !== "string" || !validTime(value.at)) return null;
    const mark = { after: value.after, at: value.at };
    return validReading(value.last, mark) ? { ...mark, last: value.last } : mark;
  } catch {
    return null;
  }
}

function persist(key: string, { after, at, last }: Measurement): boolean {
  try {
    // Only interval fields belong in this tab, not extra fields from an API response.
    const fields = ["after", "at", "last", "counted", "missing", "input", "output", "cacheRead", "cacheWrite", "total"];
    sessionStorage.setItem(key, JSON.stringify({ after, at, last }, fields));
    return true;
  } catch {
    // A full tab can still have room for the starting point.
    try {
      sessionStorage.setItem(key, JSON.stringify({ after, at }));
      return true;
    } catch {
      return false;
    }
  }
}

function validTime(value: number) {
  return Number.isSafeInteger(value) && value >= 0 && Number.isFinite(new Date(value).getTime());
}

function validReading(sample: SessionTokenReading, mark: Mark | null) {
  return typeof sample?.after === "string" && validTime(sample.at)
    && (mark ? sample.after === mark.after && sample.at >= mark.at : sample.counted === 0 && sample.missing === 0)
    && [sample.counted, sample.missing, sample.input, sample.output, sample.cacheRead, sample.cacheWrite, sample.total]
      .every(value => Number.isSafeInteger(value) && value >= 0)
    && sample.total === sample.input + sample.output + sample.cacheRead + sample.cacheWrite
    && (sample.counted > 0) === (sample.total > 0);
}

// Mounted only while this session's info panel is open. No polling or background reads.
export function SessionTokenMeter({ sessionId, replies }: { sessionId: string; replies: number }) {
  const { t, locale } = useI18n();
  const key = `cuelo:token-mark:${sessionId}`;
  const [mark, setMark] = useState(() => savedMark(key));
  const [status, setStatus] = useState<"ready" | "pending" | "failed" | "lost">(mark ? "pending" : "ready");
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
      if (mark && [401, 403, 404, 409].includes(response.status)) {
        // A missing or inaccessible session cannot validate its previous totals.
        const start = { after: mark.after, at: mark.at };
        setMark(start);
        if (persist(key, start)) setUnsaved(false);
        setStatus(response.status === 409 ? "lost" : "failed");
        return;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const sample: SessionTokenReading = await response.json();
      if (controller.signal.aborted) return;
      if (!validReading(sample, mark)) throw new Error("Invalid session token reading");
      const next = { after: sample.after, at: mark?.at ?? sample.at, last: sample };
      setMark(next);
      if (persist(key, next)) setUnsaved(false);
      else if (!mark) setUnsaved(true);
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
    setStatus("ready");
    requestAnimationFrame(() => action.current?.focus());
  }

  const time = (at: number) => new Date(at).toLocaleString(locale, {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  });
  const lost = status === "lost";
  const reading = mark?.last;
  const totals = reading && { ...reading, inputOutput: reading.input + reading.output, withCache: reading.total };
  return (
    <section className={styles.meter} aria-label={t("session.meterTitle")}>
      <div className={styles.actions}>
        {mark && <strong>{t("session.meterTitle")}</strong>}
        <button ref={action} type="button" onClick={status === "pending" ? undefined : lost ? clear : measure} aria-disabled={status === "pending"}>
          {t(lost ? "session.meterClear" : mark ? "i18n.refresh" : "session.meterStart")}
        </button>
        {mark && !lost && <button type="button" onClick={clear}>{t("session.meterClear")}</button>}
      </div>
      {mark && totals && (
        <>
          <div>{time(mark.at)} – {time(totals.at)}</div>
          <dl className={styles.counts}>
            {(["input", "output", "inputOutput", "cacheRead", "cacheWrite", "withCache"] as const).map(field => (
              <div key={field}>
                <dt>{t(`session.${field}`)}</dt>
                <dd>{totals.missing && !totals.counted ? "—" : totals[field].toLocaleString(locale)}</dd>
              </div>
            ))}
          </dl>
          <div>{t("session.meterScope", { count: totals.counted.toLocaleString(locale) })}</div>
          {totals.missing > 0 && <div className={styles.notice}>{t("session.meterMissing", { count: totals.missing.toLocaleString(locale) })}</div>}
        </>
      )}
      <div role="status" className={styles.notice}>
        {status === "pending" && <span className={styles.pending}>{t("i18n.loading")}</span>}
        {status === "failed" && t(reading ? "session.meterStale" : "session.meterFailed")}
        {lost && t("session.meterLost")}
        {unsaved && t("session.meterUnsaved")}
      </div>
    </section>
  );
}
