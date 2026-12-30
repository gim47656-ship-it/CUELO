"use client";

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { requestPreview } from "@/lib/request-preview";
import type { TranscriptSearchHit, TranscriptSearchResult } from "@/lib/transcript-search";
import { WorkbenchIcon } from "@/components/workspace/WorkbenchIcon";
import type { SessionInfo } from "@/lib/types";
import { palette_target } from "@/lib/native/navigation.rules";

type SearchResponse = TranscriptSearchResult & { query: string; sessions: Record<string, SessionInfo> };
export type OpenTranscriptHit = (session: SessionInfo, hit: TranscriptSearchHit, query: string) => void;

interface Props {
  onPick: OpenTranscriptHit;
  onDismiss?: () => void;
  t: (key: string, params?: Record<string, string | number>) => string;
}

const SEARCH_DEBOUNCE_MS = 250;
// The server ignores shorter queries (`TRANSCRIPT_SEARCH_MIN_QUERY`); that module reads files, so it is not imported here.
const TRANSCRIPT_SEARCH_MIN_QUERY = 2;

function sessionTitle(session: SessionInfo | undefined): string {
  if (!session) return "";
  return session.name?.trim() || requestPreview(session.firstMessage ?? "").trim() || session.id;
}

function fallbackTarget(key: number, position: number, count: number, composing: boolean) {
  if (position < 0 && composing) return 0;
  if (key === 3) return position < 0 && count ? -1 : 0;
  if (key === 2 && position < 0) return 0;
  return count ? Math.max(1, Math.min(count, position + (key === 1 ? 2 : 0))) : -2;
}

/** Studio opens the same search on its own; the workspace keeps its commands below it. */
export function PaletteTranscriptSearch({ onPick, onDismiss, t }: Props) {
  const [query, setQuery] = useState("");
  const [retry, setRetry] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  type SearchState = { kind: "idle" } | { kind: "loading" } | { kind: "error" } | { kind: "done"; data: SearchResponse };
  // 결과는 어떤 검색어의 것인지 함께 보관한다. 검색어가 바뀐 직후에는 이전 결과 대신 불러오는 중으로 읽는다.
  const [settled, setSettled] = useState<{ query: string; state: SearchState } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const trimmed = query.trim();

  const state: SearchState = trimmed.length < TRANSCRIPT_SEARCH_MIN_QUERY
    ? { kind: "idle" }
    : settled !== null && settled.query === trimmed ? settled.state : { kind: "loading" };

  useEffect(() => {
    if (trimmed.length < TRANSCRIPT_SEARCH_MIN_QUERY) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetch(`/api/sessions/search?q=${encodeURIComponent(trimmed)}`, { signal: controller.signal, cache: "no-store" })
        .then(async (response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const data = await response.json() as SearchResponse;
          if (data?.query !== trimmed || !Array.isArray(data.hits) || !data.sessions
            || data.hits.some(hit => !hit || typeof hit.sessionId !== "string" || typeof hit.entryId !== "string" || typeof hit.snippet !== "string"
              || data.sessions[hit.sessionId]?.id !== hit.sessionId)) throw new Error("Invalid transcript search response");
          if (!controller.signal.aborted) setSettled({ query: trimmed, state: { kind: "done", data } });
        })
        .catch(() => {
          if (!controller.signal.aborted) setSettled({ query: trimmed, state: { kind: "error" } });
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
      setSettled(null);
    };
  }, [trimmed, retry]);

  const data = state.kind === "done" ? state.data : null;
  const onSearchKeyDown = (event: KeyboardEvent, position: number) => {
    const key = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? 2 : event.key === "Enter" ? 3 : 0;
    if (!key) return;
    const count = data?.hits.length ?? 0;
    const composing = event.nativeEvent.isComposing;
    const target = palette_target(key, position, count, Number(composing))
      ?? fallbackTarget(key, position, count, composing);
    if (!target) return;
    event.preventDefault();
    if (target > 0) {
      listRef.current?.querySelectorAll<HTMLButtonElement>("button")[target - 1]?.focus();
    } else if (target === -1 && data) {
      const hit = data.hits[0];
      const session = data.sessions[hit.sessionId];
      if (session) onPick(session, hit, data.query);
    }
  };

  const truncationNote = data?.truncated
    ? t(`palette.searchTruncated.${data.truncated}`, { scanned: data.scannedSessions, total: data.totalSessions })
    : null;

  const search = (
    <div className="palette-search">
      <div className="palette-search-field">
        <WorkbenchIcon name="search" />
        <input
          ref={inputRef}
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => onSearchKeyDown(event, -1)}
          placeholder={t("palette.searchPlaceholder")}
          aria-label={t("palette.searchPlaceholder")}
          autoComplete="off"
          spellCheck={false}
        />
        {onDismiss
          ? <button type="button" className="palette-search-close" onClick={onDismiss}>{t("chat.close")}</button>
          : <kbd aria-hidden="true">Ctrl K</kbd>}
      </div>
      {onDismiss && state.kind === "idle" && <p className="palette-search-status">{t("palette.searchHint")}</p>}
      {trimmed.length >= TRANSCRIPT_SEARCH_MIN_QUERY && (
        <div className="palette-search-results" role="region" aria-label={t("palette.searchResults")} aria-busy={state.kind === "loading"}>
          <p className="palette-search-status" aria-live="polite">
            {state.kind === "loading" && t("palette.searching")}
            {state.kind === "error" && t("palette.searchFailed")}
            {data && (data.failedSessions > 0 && data.failedSessions === data.scannedSessions
              ? t("palette.searchFailed")
              : data.hits.length === 0 ? t("palette.searchEmpty") : t("palette.searchHits", { count: data.hits.length }))}
            {data && data.failedSessions > 0 ? ` · ${t("palette.searchUnreadable", { count: data.failedSessions })}` : ""}
            {truncationNote ? ` · ${truncationNote}` : ""}
            {data && data.compactedHits > 0 ? ` · ${t("palette.searchCompacted", { count: data.compactedHits })}` : ""}
          </p>
          {(state.kind === "error" || (data && data.failedSessions > 0)) && (
            <button type="button" className="palette-search-retry" onClick={() => {
              inputRef.current?.focus();
              setRetry(value => value + 1);
            }}>{t("files.retry")}</button>
          )}
          {data && data.hits.length > 0 && (
            <div ref={listRef} className="palette-search-list">
              {data.hits.map((hit, position) => {
                const session = data.sessions[hit.sessionId];
                const matchEnd = hit.matchStart + data.query.length;
                return (
                  <button
                    key={`${hit.sessionId}:${hit.entryId}`}
                    type="button"
                    onClick={() => onPick(session, hit, data.query)}
                    onKeyDown={(event) => onSearchKeyDown(event, position)}
                  >
                    <span className="palette-search-title">
                      <span>{sessionTitle(session)}</span>
                      <small>{hit.role === "user" ? t("palette.searchRoleUser") : t("palette.searchRoleAssistant")}</small>
                    </span>
                    <span className="palette-search-snippet">
                      {hit.snippet.slice(0, hit.matchStart)}
                      <mark>{hit.snippet.slice(hit.matchStart, matchEnd)}</mark>
                      {hit.snippet.slice(matchEnd)}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
  if (!onDismiss) return search;
  return (
    <dialog ref={dialogRef} className="workspace-command-palette" aria-label={t("palette.searchPlaceholder")}
      data-capture-keys="" onCancel={onDismiss}
      onPointerDown={event => { if (event.target === event.currentTarget) onDismiss(); }}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        event.preventDefault();
        onDismiss();
      }}>
      {search}
    </dialog>
  );
}
