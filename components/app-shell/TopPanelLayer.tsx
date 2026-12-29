"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { BranchNavigator } from "../BranchNavigator";
import { WorkbenchIcon } from "../workspace/WorkbenchIcon";
import { copyText } from "@/lib/clipboard";
import { cacheHitPercent } from "@/lib/composer-usage";
import { formatTokenCount } from "@/lib/context-usage";
import type { Locale } from "@/lib/i18n/types";
import type { SessionStatsInfo } from "@/lib/omp-types";
import type { SessionInfo } from "@/lib/types";
import type { BranchState } from "./session-navigation";
import type { Translate } from "./types";
import { SessionTokenMeter } from "./SessionTokenMeter";

type SessionCopyField = "file" | "id";

/** The panel under the header (분기, 시스템 프롬프트, 세션 정보), one at a time, portaled to <body>. */
export function TopPanelLayer({
  activeTopPanel,
  topPanelPos,
  topPanelRef,
  closeTopPanel,
  translate,
  locale,
  branchState,
  selectedSession,
  handleBranchLeafChange,
  systemPrompt,
  sessionStats,
  contextUsage,
}: {
  activeTopPanel: "branches" | "system" | "session" | null;
  topPanelPos: { top: number; left: number; width: number } | null;
  topPanelRef: RefObject<HTMLDivElement | null>;
  closeTopPanel: () => void;
  translate: Translate;
  locale: Locale;
  branchState: BranchState;
  selectedSession: SessionInfo | null;
  handleBranchLeafChange: (leafId: string | null) => void;
  systemPrompt: string | null;
  sessionStats: SessionStatsInfo | null;
  contextUsage: { percent: number | null; contextWindow: number; tokens: number | null } | null;
}) {
  const [copiedSessionField, setCopiedSessionField] = useState<SessionCopyField | null>(null);
  const sessionCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleCopySessionField = useCallback((field: SessionCopyField, value: string) => {
    void copyText(value).then(() => {
      if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
      setCopiedSessionField(field);
      sessionCopyTimerRef.current = setTimeout(() => setCopiedSessionField(null), 1400);
    });
  }, []);
  useEffect(() => {
    return () => {
      if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
    };
  }, []);

  // The panel is portaled to the end of <body> and opening it from the header menu leaves focus on the
  // menu button, so keyboard users had to Tab through the whole page to reach it. Move focus into it.
  const topPanelOpen = Boolean(activeTopPanel && topPanelPos);
  useEffect(() => {
    if (!topPanelOpen) return;
    const frame = requestAnimationFrame(() => {
      const layer = topPanelRef.current;
      if (!layer || layer.contains(document.activeElement)) return;
      layer.querySelector<HTMLElement>("button:not([disabled]), [href], input, [tabindex]:not([tabindex='-1'])")?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [activeTopPanel, topPanelOpen, topPanelRef]);

  return (
    <>
      {activeTopPanel && topPanelPos && createPortal(
        <div
          ref={topPanelRef}
          className="workspace-top-layer"
          role="dialog"
          aria-label={translate(activeTopPanel === "branches" ? "i18n.branches" : activeTopPanel === "system" ? "system.label" : "session.title")}
          style={{
            top: topPanelPos.top,
            left: topPanelPos.left,
            width: topPanelPos.width,
            maxHeight: `calc(100dvh - ${topPanelPos.top}px - 8px)`,
          }}
        >
          <button
            type="button"
            className="workspace-top-layer-close"
            aria-label={translate("chat.close")}
            title={translate("chat.close")}
            onClick={closeTopPanel}
          >
            <WorkbenchIcon name="x" />
          </button>
          {activeTopPanel === "branches" && (
            <div className="workspace-top-panel">
              <BranchNavigator
                tree={branchState.sessionId === (selectedSession?.id ?? null) ? branchState.tree : []}
                activeLeafId={branchState.sessionId === (selectedSession?.id ?? null) ? branchState.leafId : null}
                onLeafChange={handleBranchLeafChange}
                hasSession={Boolean(selectedSession)}
              />
            </div>
          )}
          {activeTopPanel === "system" && (
            <div className="workspace-top-panel">
              {systemPrompt ? (
                <div style={{
                  color: "var(--text-muted)",
                  fontSize: 12,
                  lineHeight: 1.6,
                  whiteSpace: "pre-wrap",
                  overflowWrap: "anywhere",
                  fontFamily: "var(--font-mono)",
                }}>
                  {systemPrompt}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                   {translate(systemPrompt === "" ? "system.empty" : "system.load")}
                </div>
              )}
            </div>
          )}
          {activeTopPanel === "session" && (
            <div className="workspace-top-panel session-info-popover">
              {sessionStats ? (() => {
                const formatDuration = (ms: number) => {
                  if (ms <= 0) return "0s";
                  const totalSec = Math.floor(ms / 1000);
                  const h = Math.floor(totalSec / 3600);
                  const m = Math.floor((totalSec % 3600) / 60);
                  const s = totalSec % 60;
                  if (h > 0) return `${h}h ${m}m`;
                  if (m > 0) return `${m}m ${s}s`;
                  return `${s}s`;
                };
                const totalActiveMs = sessionStats.totalActiveMs ?? 0;
                const sessionRows = [
                   ...(sessionStats.sessionName ? [{ label: translate("session.name"), value: sessionStats.sessionName, copyField: null }] : []),
                   { label: translate("session.file"), value: sessionStats.sessionFile ?? translate("session.inMemory"), copyField: "file" as const },
                   { label: translate("session.id"), value: sessionStats.sessionId, copyField: "id" as const },
                   ...(totalActiveMs > 0 ? [{ label: translate("session.totalActive"), value: formatDuration(totalActiveMs), copyField: null }] : []),
                ];
                const messageRows = [
                   [translate("session.user"), sessionStats.userMessages.toLocaleString(locale)],
                   [translate("session.assistant"), sessionStats.assistantMessages.toLocaleString(locale)],
                   [translate("session.toolCalls"), sessionStats.toolCalls.toLocaleString(locale)],
                   [translate("session.toolResults"), sessionStats.toolResults.toLocaleString(locale)],
                   [translate("session.total"), sessionStats.totalMessages.toLocaleString(locale)],
                ];
                const tokenRows = [
                   [translate("session.input"), sessionStats.tokens.input.toLocaleString(locale)],
                   [translate("session.output"), sessionStats.tokens.output.toLocaleString(locale)],
                   ...(sessionStats.tokens.cacheRead > 0 ? [[translate("session.cacheRead"), sessionStats.tokens.cacheRead.toLocaleString(locale)]] : []),
                   ...(sessionStats.tokens.cacheWrite > 0 ? [[translate("session.cacheWrite"), sessionStats.tokens.cacheWrite.toLocaleString(locale)]] : []),
                   [translate("session.total"), sessionStats.tokens.total.toLocaleString(locale)],
                ];
                const ctx = contextUsage ?? sessionStats.contextUsage;
                const cacheHitRate = cacheHitPercent(sessionStats.tokens);
                const extraTokenRows = [
                   ...(sessionStats.cost > 0 ? [[translate("session.cost"), `$${sessionStats.cost.toFixed(4)}`]] : []),
                   ...(ctx?.contextWindow ? [[translate("session.context"), `${ctx.tokens !== null ? formatTokenCount(ctx.tokens) : "?"} / ${formatTokenCount(ctx.contextWindow)}${ctx.percent !== null ? ` · ${ctx.percent.toFixed(1)}%` : ""}`]] : []),
                   ...(cacheHitRate !== null ? [[translate("session.cacheHitRate"), `${cacheHitRate.toFixed(1)}%`]] : []),
                ];
                const section = (
                  title: string,
                  sectionRows: string[][],
                  valueAlign: "left" | "right" = "left",
                  compact = false,
                ) => (
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text)", marginBottom: 6 }}>{title}</div>
                      <div style={{
                        display: "grid",
                        gridTemplateColumns: compact ? "max-content max-content" : "auto minmax(0, 1fr)",
                        columnGap: compact ? 14 : 12,
                        rowGap: 4,
                        justifyContent: compact ? "start" : undefined,
                      }}>
                        {sectionRows.map(([label, value]) => (
                          <div key={`${title}:${label}`} style={{ display: "contents" }}>
                            <div style={{ color: "var(--text-dim)", whiteSpace: "nowrap" }}>{label}</div>
                            <div style={{
                              color: "var(--text-muted)",
                              minWidth: 0,
                              overflowWrap: compact ? "normal" : "anywhere",
                              textAlign: valueAlign,
                              whiteSpace: valueAlign === "right" ? "nowrap" : "normal",
                            }}>{value}</div>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                const copyButton = (field: SessionCopyField, value: string) => {
                  const copied = copiedSessionField === field;
                  return (
                    <button
                      type="button"
                       title={copied ? translate("session.copied") : translate(field === "file" ? "session.copyFile" : "session.copyId")}
                      onClick={() => handleCopySessionField(field, value)}
                      style={{
                        alignSelf: "start",
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        width: 22,
                        height: 22,
                        marginTop: -2,
                        color: copied ? "var(--accent)" : "var(--text-dim)",
                        background: "transparent",
                        border: 0,
                        borderRadius: "var(--radius-control)",
                        cursor: "pointer",
                        flex: "0 0 auto",
                        transition: "color 0.12s, background 0.12s",
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.color = "var(--accent)";
                        e.currentTarget.style.background = "var(--bg-hover)";
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.color = copied ? "var(--accent)" : "var(--text-dim)";
                        e.currentTarget.style.background = "transparent";
                      }}
                    >
                      {copied ? (
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                      ) : (
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                        </svg>
                      )}
                    </button>
                  );
                };
                const sessionInfoSection = (
                  <div style={{ minWidth: 0 }}>
                     <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text)", marginBottom: 6 }}>{translate("session.infoSection")}</div>
                    <div style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr) auto", columnGap: 12, rowGap: 8, alignItems: "start" }}>
                      {sessionRows.map((row) => (
                        <div key={`session-info:${row.label}`} style={{ display: "contents" }}>
                          <div style={{ color: "var(--text-dim)", whiteSpace: "nowrap" }}>{row.label}</div>
                          <div style={{
                            color: "var(--text-muted)",
                            minWidth: 0,
                            overflowWrap: "anywhere",
                            wordBreak: "break-word",
                            whiteSpace: "normal",
                          }}>{row.value}</div>
                          <div>{row.copyField ? copyButton(row.copyField, row.value) : null}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                );

                return (
                  <div className="session-info-grid">
                    {sessionInfoSection}
                     {section(translate("session.messages"), messageRows)}
                     {section(translate("session.tokens"), [...tokenRows, ...extraTokenRows], "right", true)}
                  </div>
                );
              })() : (
                <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
                   {translate("session.load")}
                </div>
              )}
              {selectedSession && selectedSession.id === sessionStats?.sessionId && (
                <SessionTokenMeter key={selectedSession.id} sessionId={selectedSession.id} replies={sessionStats.assistantMessages} />
              )}
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}
