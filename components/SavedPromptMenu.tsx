"use client";

import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { ActionButton } from "@seed-design/react";
import { useI18n } from "@/hooks/useI18n";
import { useWorkspaceRead } from "@/hooks/useWorkspaceRead";
import type { SavedPrompt, SavedPromptToken } from "@/lib/saved-prompts";
import { deletePrompt, loadPrompts, matchingPrompts, promptBody, promptVariables, savePrompt } from "./chat-input/completion-data";

export interface SavedPromptMenuHandle {
  handleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean;
}

interface Props {
  value: string;
  token: SavedPromptToken;
  cwd?: string | null;
  sessionTitle?: string | null;
  style: CSSProperties;
  maxHeight: number;
  onReplace: (expected: string, next: string, cursor: number, saved?: boolean) => void;
  onClose: () => void;
}

export const SavedPromptMenu = forwardRef<SavedPromptMenuHandle, Props>(function SavedPromptMenu({
  value, token, cwd, sessionTitle, style, maxHeight, onReplace, onClose,
}, ref) {
  const { t } = useI18n();
  const { data: prompts, loading, error: loadError, retry } = useWorkspaceRead(loadPrompts, true, null);
  const ready = !loading && !loadError && prompts !== null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const rowRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const query = token.query.toLowerCase();
  const matches = ready ? matchingPrompts(prompts, query) : [];
  const outside = value.slice(0, token.start) + value.slice(token.end);
  const canSave = ready && Boolean(outside.trim());
  const rowCount = matches.length + (canSave ? 1 : 0);

  useEffect(() => {
    // Saving must always be an explicit selection, never the fallback for Enter.
    setActiveIndex(matches.length > 0 ? 0 : -1);
    setConfirmId(null);
  }, [query, prompts, matches.length, canSave]);

  useEffect(() => {
    rowRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const insert = (prompt: SavedPrompt) => {
    const body = promptBody(prompt, promptVariables(cwd, sessionTitle));
    onReplace(value, value.slice(0, token.start) + body + value.slice(token.end), token.start + body.length);
  };

  const save = async () => {
    if (busy || !canSave) return;
    setBusy(true);
    setError(null);
    try {
      await savePrompt(outside);
      // Commit the successful mutation before refreshing the list: a GET error
      // must not leave the token in place and invite a duplicate POST.
      onReplace(value, outside, token.start, true);
      retry();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setBusy(false); }
  };

  const remove = async (id: string) => {
    if (busy) return;
    if (confirmId !== id) { setConfirmId(id); return; }
    setBusy(true);
    setError(null);
    try {
      await deletePrompt(id);
      setConfirmId(null);
      retry();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { setBusy(false); }
  };

  useImperativeHandle(ref, () => ({
    handleKeyDown(event) {
      if (event.key === "Escape") { onClose(); event.preventDefault(); return true; }
      if ((event.key === "ArrowDown" || event.key === "ArrowUp") && rowCount > 0) {
        event.preventDefault();
        setActiveIndex((index) => event.key === "ArrowDown"
          ? Math.min(rowCount - 1, index + 1) : (index < 0 ? rowCount - 1 : Math.max(0, index - 1)));
        return true;
      }
      if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
        if (!ready || busy) {
          event.preventDefault();
          if (loadError) retry();
          return true;
        }
        if (activeIndex >= 0 && activeIndex < rowCount) {
          event.preventDefault();
          if (matches[activeIndex]) insert(matches[activeIndex]);
          else void save();
          return true;
        }
        // No match: preserve ordinary send/follow-up, including pasted //code.
        if (event.key === "Enter") onClose();
      }
      return false;
    },
  }));

  const rowStyle = (active: boolean): CSSProperties => ({
    width: "100%", minWidth: 0, minHeight: 44, borderRadius: "var(--radius-control)",
    padding: "8px", background: active ? "var(--bg-selected)" : "none", color: "var(--text)",
    textAlign: "left", cursor: "pointer", fontSize: 12,
  });

  return (
    <div id="saved-prompt-menu" role="region" aria-label={t("savedPrompts.title")} data-saved-prompt-menu=""
      onMouseDown={(event) => event.preventDefault()}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}
      style={{ position: "absolute", left: 0, right: 0, zIndex: 120, background: "var(--bg)",
        borderRadius: "var(--radius-surface)", boxShadow: "var(--shadow-float)",
        display: "flex", flexDirection: "column", overflow: "hidden", maxHeight, ...style }}>
      <div style={{ padding: "8px 10px", fontSize: 11, color: "var(--text-dim)", flexShrink: 0 }}>
        {loading ? t("savedPrompts.loading") : t("savedPrompts.title")}
      </div>
      <div style={{ overflowY: "auto", minHeight: 0, padding: 4 }}>
        {loadError && (
          <div role="alert" style={{ padding: "4px 8px", display: "flex", alignItems: "center", gap: 8, justifyContent: "space-between", fontSize: 12 }}>
            <span>{t("savedPrompts.loadFailed")}</span>
            <ActionButton type="button" size="small" variant="neutralWeak" onClick={retry}>{t("files.retry")}</ActionButton>
          </div>
        )}
        {ready && matches.length === 0 && (
          <div style={{ padding: 8, fontSize: 12, color: "var(--text-dim)" }}>{t(prompts.length ? "chat.searchNoResults" : "savedPrompts.empty")}</div>
        )}
        {matches.map((prompt, index) => (
          <div key={prompt.id} style={{ display: "flex", gap: 4, alignItems: "center" }}>
            <button type="button" ref={(node) => { rowRefs.current[index] = node; }} disabled={busy}
              data-saved-prompt-id={prompt.id} onClick={() => insert(prompt)} onMouseEnter={() => setActiveIndex(index)}
              style={rowStyle(index === activeIndex)}>
              <span style={{ display: "block", overflowWrap: "anywhere" }}>{prompt.title}</span>
              <span style={{ display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)", fontSize: 11 }}>
                {prompt.body.replace(/\s+/g, " ")}
              </span>
            </button>
            <button type="button" disabled={busy} data-delete-prompt={prompt.id} aria-label={`${t("savedPrompts.delete")}: ${prompt.title}`}
              onClick={() => void remove(prompt.id)} style={{ ...rowStyle(false), width: "auto", flexShrink: 0, color: "var(--danger, var(--text))" }}>
              {t(confirmId === prompt.id ? "savedPrompts.confirmDelete" : "savedPrompts.delete")}
            </button>
            {confirmId === prompt.id && <button type="button" onClick={() => setConfirmId(null)} style={{ ...rowStyle(false), width: "auto", flexShrink: 0 }}>{t("savedPrompts.cancel")}</button>}
          </div>
        ))}
        {canSave && <button type="button" data-save-current-prompt="" disabled={busy}
          ref={(node) => { rowRefs.current[matches.length] = node; }} onClick={() => void save()}
          onMouseEnter={() => setActiveIndex(matches.length)} style={rowStyle(activeIndex === matches.length)}>
          {t("savedPrompts.save")}
        </button>}
      </div>
      {error && <div role="alert" style={{ padding: "6px 10px", fontSize: 12, color: "var(--danger, var(--text))", overflowWrap: "anywhere" }}>{t("savedPrompts.error", { error })}</div>}
      {ready && <div style={{ padding: "6px 10px", fontSize: 10, color: "var(--text-dim)", overflowWrap: "anywhere", overflowY: "auto", flexShrink: 0, maxHeight: "40%" }}>
        {t("savedPrompts.hint")}
      </div>}
    </div>
  );
});
