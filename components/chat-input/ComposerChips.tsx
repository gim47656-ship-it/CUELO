import React, { type Dispatch, type RefObject, type SetStateAction } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { agyFace } from "@/lib/agy-chat";
import type { AttachedDocument } from "@/lib/document-attachments";
import type { SubmissionOutcome } from "@/lib/draft-store";
import { MAIN_PRESETS, avatarSrcForSeed, displayAlias, mainPresetSelection, type MainPresetSelection } from "@/lib/hanse-resource-client";
import { computePopupPlacement, preferredPopupHeight } from "@/lib/popup-placement";
import type { ThinkingCeiling } from "@/lib/thinking-ceiling";
import { PRESET_DEFAULT, PRESET_FULL } from "@/lib/tool-presets";
import type { AttachedImage } from "./attachments";
import { MODEL_DROPDOWN_MAX_HEIGHT_PX } from "./ModelPicker";

/* The chips and buttons of the composer's action bar, apart from the model picker. */

const TOOL_PRESETS = ["off", "default", "full"] as const;
const TOOL_PRESET_MAP: Record<"off" | "default" | "full", "none" | "default" | "full"> = { off: "none", default: "default", full: "full" };
const DEFAULT_TOOL_LABEL = PRESET_DEFAULT.join(" · ");
const FULL_TOOL_ADDITIONS = PRESET_FULL.filter((name) => !PRESET_DEFAULT.includes(name)).join(" · ");

const THINKING_LEVELS = ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
/** 「Auto, 최대 X」로 내놓는 상한. 모델이 지원하는 것만 보인다. */
const THINKING_CEILING_CHOICES = ["low", "medium", "high", "xhigh", "max"] as const satisfies readonly ThinkingCeiling[];
const THINKING_LEVEL_DESC_KEYS: Record<typeof THINKING_LEVELS[number], string> = {
  auto: "chat.thinkingAuto", off: "chat.thinkingOff", minimal: "chat.thinkingMinimal", low: "chat.thinkingLow",
  medium: "chat.thinkingMedium", high: "chat.thinkingHigh", xhigh: "chat.thinkingXhigh", max: "chat.thinkingMax",
};

type ChipRect = { top: number; bottom: number; left: number; width: number };
type ThinkingLevel = typeof THINKING_LEVELS[number];
type QueuedSend = (message: string, images?: AttachedImage[], documents?: AttachedDocument[]) => void | Promise<SubmissionOutcome | void>;

export function AttachButton({ hasAttachments, fileInputRef }: {
  hasAttachments: boolean;
  fileInputRef: RefObject<HTMLInputElement | null>;
}) {
  const { t } = useI18n();
  return (
            <button
              type="button"
              className={`composer-icon-button${hasAttachments ? " is-active" : ""}`}
              onClick={() => fileInputRef.current?.click()}
              title={t("chat.attachFile")}
              aria-label={t("chat.attachFile")}
              style={{
                flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center",
                width: 32, height: 32, padding: 0,
                background: "none", border: "none",
                borderRadius: "var(--radius-control)",
                color: hasAttachments ? "var(--accent)" : "var(--text-muted)",
                cursor: "pointer",
                opacity: 1,
                transition: "background 0.12s, color 0.12s",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = "var(--bg-hover)";
                e.currentTarget.style.color = hasAttachments ? "var(--accent)" : "var(--text)";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "none";
                e.currentTarget.style.color = hasAttachments ? "var(--accent)" : "var(--text-muted)";
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <polyline points="21 15 16 10 5 21" />
              </svg>
            </button>
  );
}

/** Main preset chip: applies one roster preset (model, account, thinking auto) to this conversation. */
export function PresetChip({
  presetDropdownRef, presetDropdownPanelRef, presetDropdownOpen, setPresetDropdownOpen, presetDropdownRect, setPresetDropdownRect,
  setModelDropdownOpen, setModelFilter, isMobile, isStreaming, modelSwitching, activePresetAlias,
  onMainPresetChange, onOpenGemini, openingGemini, setOpeningGemini, setAttachmentError, geminiFace,
}: {
  presetDropdownRef: RefObject<HTMLDivElement | null>;
  presetDropdownPanelRef: RefObject<HTMLDivElement | null>;
  presetDropdownOpen: boolean;
  setPresetDropdownOpen: Dispatch<SetStateAction<boolean>>;
  presetDropdownRect: ChipRect | null;
  setPresetDropdownRect: Dispatch<SetStateAction<ChipRect | null>>;
  setModelDropdownOpen: Dispatch<SetStateAction<boolean>>;
  setModelFilter: Dispatch<SetStateAction<string>>;
  isMobile: boolean;
  isStreaming: boolean;
  modelSwitching?: boolean;
  activePresetAlias: string | null;
  onMainPresetChange: (preset: MainPresetSelection) => Promise<boolean>;
  onOpenGemini?: () => Promise<void>;
  openingGemini: boolean;
  setOpeningGemini: Dispatch<SetStateAction<boolean>>;
  setAttachmentError: Dispatch<SetStateAction<string | null>>;
  geminiFace: ReturnType<typeof agyFace>;
}) {
  const { t } = useI18n();
  return (
              <div ref={presetDropdownRef} style={{ position: "relative", flexShrink: isMobile ? 1 : 0, minWidth: 0 }}>
                <button
                  className={`${isMobile ? "composer-icon-button" : "composer-chip"}${presetDropdownOpen ? " is-active" : ""}`}
                  onClick={(e) => {
                    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    setPresetDropdownRect({ top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width });
                    setModelDropdownOpen(false);
                    setModelFilter("");
                    setPresetDropdownOpen((open) => !open);
                  }}
                  disabled={isStreaming || modelSwitching}
                  aria-haspopup="menu"
                  aria-expanded={presetDropdownOpen}
                  onKeyDown={(e) => {
                    if (e.key !== "Escape" || !presetDropdownOpen) return;
                    e.stopPropagation();
                    setPresetDropdownOpen(false);
                  }}
                  style={{
                    display: "flex", alignItems: "center", gap: 6,
                    maxWidth: "100%",
                    padding: "4px 8px",
                    background: presetDropdownOpen ? "var(--bg-hover)" : "none",
                    border: "none",
                    borderRadius: "var(--radius-control)",
                    color: "var(--text-muted)",
                    cursor: isStreaming || modelSwitching ? "not-allowed" : "pointer",
                    fontSize: 12,
                    opacity: isStreaming ? 0.5 : 1,
                    transition: "background 0.12s, color 0.12s",
                  }}
                  onMouseEnter={(e) => {
                    if (isStreaming || modelSwitching) return;
                    e.currentTarget.style.background = "var(--bg-hover)";
                    e.currentTarget.style.color = "var(--text)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = presetDropdownOpen ? "var(--bg-hover)" : "none";
                    e.currentTarget.style.color = "var(--text-muted)";
                  }}
                  title={t("chat.mainPreset")}
                  aria-label={t("chat.mainPreset")}
                >
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden="true">
                    <path d="M12 3l2.2 5.1 5.6.5-4.2 3.7 1.2 5.5L12 15l-4.8 2.8 1.2-5.5L4.2 8.6l5.6-.5z" />
                  </svg>
                  {/* 좁은 폭에서는 라벨을 접는다. 한 줄에 다 넣으면 "M…"까지 줄어 뜻이
                      없어지고, 그 폭은 지금 쓰는 모델 이름이 가져가는 편이 낫다.
                      이름은 title/aria-label에 그대로 남는다. */}
                  {isMobile ? null : (
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                      {t("chat.mainPreset")}
                    </span>
                  )}
                </button>
                {presetDropdownOpen && presetDropdownRect && (() => {
                  const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
                  const { side, maxHeight: maxH } = computePopupPlacement(
                    presetDropdownRect.top,
                    presetDropdownRect.bottom,
                    viewportHeight,
                    preferredPopupHeight(viewportHeight, 0.6, MODEL_DROPDOWN_MAX_HEIGHT_PX),
                    { gap: 6, prefer: "above" },
                  );
                  const sidePos: React.CSSProperties = side === "above"
                    ? { bottom: viewportHeight - presetDropdownRect.top + 6 }
                    : { top: presetDropdownRect.bottom + 6 };
                  const panelPos: React.CSSProperties = isMobile
                    ? { left: 8, right: 8, maxWidth: "calc(100vw - 16px)" }
                    : { left: presetDropdownRect.left, width: "max-content", minWidth: presetDropdownRect.width };
                  return (
                    <div
                      ref={presetDropdownPanelRef}
                      role="menu"
                      aria-label={t("chat.mainPreset")}
                      onKeyDown={(e) => {
                        if (e.key !== "Escape") return;
                        setPresetDropdownOpen(false);
                        presetDropdownRef.current?.querySelector("button")?.focus();
                      }}
                      style={{
                        position: "fixed",
                        ...sidePos,
                        ...panelPos,
                        zIndex: 500, background: "var(--bg-raised)", border: 0,
                        borderRadius: "var(--radius-surface)", boxShadow: "var(--seed-shadow-s2)",
                        overflow: "hidden", maxHeight: maxH, display: "flex", flexDirection: "column",
                      }}
                    >
                      <div style={{ minHeight: 0, overflowY: "auto" }}>
                        {MAIN_PRESETS.map((entry) => {
                          const isActive = entry.alias === activePresetAlias;
                          return (
                            <button
                              key={entry.alias}
                              role="menuitemradio"
                              aria-checked={isActive}
                              onClick={() => {
                                setPresetDropdownOpen(false);
                                // 적용이 성공했는지는 훅이 정한다 — 여기서 미리 기억하거나
                                // 체크하지 않는다.
                                void onMainPresetChange(mainPresetSelection(entry));
                              }}
                              title={`${entry.provider}/${entry.model}`}
                              style={{
                                display: "flex", alignItems: "center", gap: 8,
                                width: "100%", padding: "7px 12px",
                                background: isActive ? "var(--bg-selected)" : "none",
                                border: "none",
                                color: isActive ? "var(--text)" : "var(--text-muted)",
                                cursor: "pointer", fontSize: 12, textAlign: "left",
                                fontWeight: isActive ? 600 : 400,
                                whiteSpace: "nowrap",
                              }}
                              onMouseEnter={(e) => { if (!isActive) e.currentTarget.style.background = "var(--bg-hover)"; }}
                              onMouseLeave={(e) => { if (!isActive) e.currentTarget.style.background = "none"; }}
                            >
                              {isActive
                                ? <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>
                                : <span style={{ width: 10, flexShrink: 0 }} />}
                              <img className="account-avatar" src={avatarSrcForSeed(entry.seed)} width={20} height={20} alt="" aria-hidden="true" draggable={false} />
                              <span>{displayAlias(entry.alias)}</span>
                              <span style={{
                                marginLeft: "auto",
                                paddingLeft: 12,
                                color: "var(--text-dim)",
                                fontSize: 11,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                              }}>
                                {entry.provider}/{entry.model}
                                {entry.oauthPosition !== undefined ? ` · OAuth ${entry.oauthPosition}` : ""}
                              </span>
                            </button>
                          );
                        })}
                        {onOpenGemini && <button type="button" role="menuitemradio" aria-checked={false}
                          disabled={openingGemini || isStreaming} className="flex w-full items-center gap-2 text-left hover:bg-[var(--bg-hover)]"
                          style={{ padding: "7px 12px", fontSize: 12, color: "var(--text-muted)" }}
                          onClick={async () => {
                            setOpeningGemini(true);
                            try { await onOpenGemini(); }
                            catch (error) { setAttachmentError(error instanceof Error ? error.message : String(error)); }
                            finally { setOpeningGemini(false); setPresetDropdownOpen(false); }
                          }}>
                          <span style={{ width: 10 }} /><img src={geminiFace.src} className="account-avatar" width={20} height={20} alt="" />
                          {geminiFace.name}<span style={{ marginLeft: "auto", paddingLeft: 12, fontSize: 11, color: "var(--text-dim)" }}>Gemini</span>
                        </button>}
                      </div>
                    </div>
                  );
                })()}
              </div>
  );
}

/** Reasoning chip: auto, 「auto ≤ X」, off and the levels the model supports. */
export function ThinkingChip({
  thinkingDropdownRef, thinkingDropdownOpen, setThinkingDropdownOpen, thinkingDropdownRect, setThinkingDropdownRect,
  setModelDropdownOpen, setModelFilter, setPresetDropdownOpen, isMobile, isStreaming, modelSwitching,
  thinkingLevel, thinkingCeiling, thinkingLevelMap, availableThinkingLevels, onThinkingLevelChange,
}: {
  thinkingDropdownRef: RefObject<HTMLDivElement | null>;
  thinkingDropdownOpen: boolean;
  setThinkingDropdownOpen: Dispatch<SetStateAction<boolean>>;
  thinkingDropdownRect: ChipRect | null;
  setThinkingDropdownRect: Dispatch<SetStateAction<ChipRect | null>>;
  setModelDropdownOpen: Dispatch<SetStateAction<boolean>>;
  setModelFilter: Dispatch<SetStateAction<string>>;
  setPresetDropdownOpen: Dispatch<SetStateAction<boolean>>;
  isMobile: boolean;
  isStreaming: boolean;
  modelSwitching?: boolean;
  thinkingLevel?: ThinkingLevel;
  thinkingCeiling?: ThinkingCeiling | null;
  thinkingLevelMap?: Record<string, string | null> | null;
  availableThinkingLevels?: string[] | null;
  onThinkingLevelChange: (level: ThinkingLevel, ceiling?: ThinkingCeiling | null) => void;
}) {
  const { t } = useI18n();
  const mappedThinkingLevel = (lvl: string) => {
    const mapped = thinkingLevelMap?.[lvl];
    return mapped != null && mapped !== lvl ? mapped : null;
  };
  // 칩에는 고른 값(auto, auto ≤ X, 구체 level)만 쓴다. Auto가 실제로 정한 강도는 옆의
  // 읽기 전용 표기(currentReasoningText)가 따로 보여 준다.
  const thinkingDisplayLabel = (() => {
    const lvl = thinkingLevel ?? "auto";
    if (lvl === "auto") {
      return thinkingCeiling ? `auto ≤ ${mappedThinkingLevel(thinkingCeiling) ?? thinkingCeiling}` : "auto";
    }
    if (!thinkingLevelMap) return lvl;
    return thinkingLevelMap[lvl] ?? lvl;
  })();
  // 추론 칩 목록: auto, 「auto ≤ X」, off, 그 모델이 지원하는 구체 level 순서.
  const supportsThinkingLevel = (lvl: string) => !availableThinkingLevels || availableThinkingLevels.includes(lvl);
  const thinkingChoices = [
    { level: "auto" as const, ceiling: null },
    ...THINKING_CEILING_CHOICES.filter(supportsThinkingLevel).map((ceiling) => ({ level: "auto" as const, ceiling })),
    ...THINKING_LEVELS.filter((lvl) => lvl !== "auto" && supportsThinkingLevel(lvl)).map((level) => ({ level, ceiling: null })),
  ];
  return (
              <div ref={thinkingDropdownRef} style={{ position: "relative", flexShrink: 0, minWidth: 0 }}>
                <button
                  type="button"
                  className={`${isMobile ? "composer-icon-button" : "composer-chip"}${thinkingDropdownOpen ? " is-active" : ""}`}
                  onClick={(e) => {
                    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                    setThinkingDropdownRect({ top: rect.top, bottom: rect.bottom, left: rect.left, width: rect.width });
                    setModelDropdownOpen(false);
                    setModelFilter("");
                    setPresetDropdownOpen(false);
                    setThinkingDropdownOpen((open) => !open);
                  }}
                  disabled={isStreaming || modelSwitching}
                  aria-haspopup="menu"
                  aria-expanded={thinkingDropdownOpen}
                  onKeyDown={(e) => {
                    if (e.key !== "Escape" || !thinkingDropdownOpen) return;
                    e.stopPropagation();
                    setThinkingDropdownOpen(false);
                  }}
                  title={t("chat.changeReasoning", { level: thinkingDisplayLabel })}
                  aria-label={t("chat.changeReasoning", { level: thinkingDisplayLabel })}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                    padding: isMobile ? 0 : "8px 12px",
                    height: 32,
                    background: thinkingDropdownOpen ? "var(--bg-hover)" : "none",
                    border: "none",
                    borderRadius: "var(--radius-control)",
                    color: "var(--text-muted)",
                    cursor: isStreaming || modelSwitching ? "not-allowed" : "pointer",
                    fontSize: 12,
                    opacity: isStreaming ? 0.5 : 1,
                    transition: "background 0.12s, color 0.12s",
                  }}
                  onMouseEnter={(e) => {
                    if (isStreaming || modelSwitching) return;
                    e.currentTarget.style.background = "var(--bg-hover)";
                    e.currentTarget.style.color = "var(--text)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = thinkingDropdownOpen ? "var(--bg-hover)" : "none";
                    e.currentTarget.style.color = "var(--text-muted)";
                  }}
                >
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden="true">
                    <path d="M9.5 2A5.5 5.5 0 0 0 4 7.5c0 1.7.78 3.21 2 4.21V14a1 1 0 0 0 1 1h5a1 1 0 0 0 1-1v-2.29c1.22-1 2-2.51 2-4.21A5.5 5.5 0 0 0 9.5 2z" />
                    <line x1="7" y1="18" x2="12" y2="18" />
                    <line x1="8" y1="21" x2="11" y2="21" />
                  </svg>
                  {isMobile ? null : <span style={{ whiteSpace: "nowrap" }}>{thinkingDisplayLabel}</span>}
                </button>
                {thinkingDropdownOpen && thinkingDropdownRect && (() => {
                  const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
                  const { side, maxHeight: maxH } = computePopupPlacement(
                    thinkingDropdownRect.top,
                    thinkingDropdownRect.bottom,
                    viewportHeight,
                    preferredPopupHeight(viewportHeight, 0.6, MODEL_DROPDOWN_MAX_HEIGHT_PX),
                    { gap: 6, prefer: "above" },
                  );
                  const sidePos: React.CSSProperties = side === "above"
                    ? { bottom: viewportHeight - thinkingDropdownRect.top + 6 }
                    : { top: thinkingDropdownRect.bottom + 6 };
                  const panelPos: React.CSSProperties = isMobile
                    ? { left: 8, right: 8, maxWidth: "calc(100vw - 16px)" }
                    : { left: thinkingDropdownRect.left, width: "max-content", minWidth: Math.max(180, thinkingDropdownRect.width) };
                  return (
                    <div
                      role="menu"
                      aria-label={t("chat.changeReasoningLabel")}
                      onKeyDown={(e) => {
                        if (e.key !== "Escape") return;
                        setThinkingDropdownOpen(false);
                        thinkingDropdownRef.current?.querySelector("button")?.focus();
                      }}
                      style={{
                        position: "fixed",
                        ...sidePos,
                        ...panelPos,
                        zIndex: 500, background: "var(--bg-raised)", border: 0,
                        borderRadius: "var(--radius-surface)", boxShadow: "var(--seed-shadow-s2)",
                        overflowY: "auto", maxHeight: maxH,
                      }}
                    >
                      {thinkingChoices.map(({ level: lvl, ceiling }) => {
                        const isActive = (thinkingLevel ?? "auto") === lvl && (lvl !== "auto" || (thinkingCeiling ?? null) === ceiling);
                        const shownLevel = ceiling ?? lvl;
                        const mapped = lvl === "auto" && ceiling === null ? null : mappedThinkingLevel(shownLevel);
                        const displayLabel = ceiling ? `auto ≤ ${mapped ?? ceiling}` : (mapped ?? lvl);
                        const desc = ceiling
                          ? t("chat.thinkingAutoCapped", { level: mapped ?? ceiling })
                          : t(THINKING_LEVEL_DESC_KEYS[lvl]);
                        return (
                          <button
                            key={ceiling ? `auto-${ceiling}` : lvl}
                            type="button"
                            role="menuitemradio"
                            aria-checked={isActive}
                            onClick={() => { setThinkingDropdownOpen(false); onThinkingLevelChange(lvl, ceiling); }}
                            style={{
                              display: "flex", alignItems: "center", gap: 8,
                              width: "100%", padding: "7px 12px",
                              background: isActive ? "var(--bg-selected)" : "none",
                              border: "none",
                              color: isActive ? "var(--text)" : "var(--text-muted)",
                              cursor: "pointer", fontSize: 12, textAlign: "left",
                              fontWeight: isActive ? 600 : 400,
                              whiteSpace: "nowrap",
                            }}
                            onMouseEnter={(e) => { if (!isActive) e.currentTarget.style.background = "var(--bg-hover)"; }}
                            onMouseLeave={(e) => { if (!isActive) e.currentTarget.style.background = "none"; }}
                          >
                            {isActive
                              ? <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>
                              : <span style={{ width: 10, flexShrink: 0 }} />}
                            <span style={{ flex: 1 }}>
                              {displayLabel}
                              {mapped !== null && <span style={{ fontSize: 10, color: "var(--text-dim)", fontFamily: "var(--font-mono)", marginLeft: 5 }}>({shownLevel})</span>}
                            </span>
                            <span style={{ fontSize: 11, color: "var(--text-dim)", marginLeft: 8 }}>{desc}</span>
                          </button>
                        );
                      })}
                    </div>
                  );
                })()}
              </div>
  );
}

export function FastChip({ fastMode, fastModeBusy, isStreaming, modelSwitching, onFastModeToggle }: {
  fastMode: { enabled: boolean; active: boolean } | null;
  fastModeBusy: boolean;
  isStreaming: boolean;
  modelSwitching?: boolean;
  onFastModeToggle: () => void;
}) {
  const { t } = useI18n();
              // 번개 하나로 네 상태를 구분한다: 적용 중(채움), 요청됐지만 이 모델·계정엔 안 실림(테두리만·흐림),
              // 꺼짐, 모름(실행 중이 아닌 세션 — 꺼짐으로 단정하지 않는다). 상태는 서버 응답으로만 바뀐다.
              const fastLabel = fastModeBusy
                ? t("chat.fastModeBusy")
                : fastMode === null
                  ? t("chat.fastModeUnknown")
                  : fastMode.active
                    ? t("chat.fastModeActive")
                    : fastMode.enabled
                      ? t("chat.fastModeInactive")
                      : t("chat.fastModeOff");
              const fastDisabled = fastModeBusy || isStreaming || modelSwitching;
              const lit = fastMode?.enabled === true;
              return (
                <button
                  type="button"
                  className={`composer-icon-button${fastMode?.active ? " is-active" : ""}`}
                  onClick={onFastModeToggle}
                  disabled={fastDisabled}
                  aria-pressed={fastMode === null ? undefined : fastMode.enabled}
                  aria-busy={fastModeBusy || undefined}
                  title={fastLabel}
                  aria-label={fastLabel}
                  style={{ flexShrink: 0, opacity: isStreaming ? 0.5 : 1 }}
                >
                  <svg
                    width="12"
                    height="12"
                    viewBox="0 0 24 24"
                    fill={fastMode?.active ? "var(--accent)" : "none"}
                    stroke={lit ? "var(--accent)" : "currentColor"}
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeDasharray={fastMode === null ? "3 2" : undefined}
                    style={{ opacity: lit && !fastMode?.active ? 0.6 : 1 }}
                    aria-hidden="true"
                  >
                    <path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z" />
                  </svg>
                </button>
              );
}

/**
 * Super-mode toggle: the user's own opt-in for the next ordinary request only. Local to this composer,
 * never saved; sending that request clears it. It grants no permission.
 */
export function SuperModeChip({ superMode, onToggle }: { superMode: boolean; onToggle: () => void }) {
  const { t } = useI18n();
  const label = superMode ? t("chat.superModeOn") : t("chat.superModeOff");
  return (
    <button
      type="button"
      className={`composer-chip${superMode ? " is-active" : ""}`}
      onClick={onToggle}
      aria-pressed={superMode}
      title={label}
      style={{
        display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
        flexShrink: 0,
        padding: "8px 10px",
        height: 32,
        cursor: "pointer",
        fontSize: 12,
        fontWeight: superMode ? 600 : 400,
      }}
    >
      <svg
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill={superMode ? "var(--accent)" : "none"}
        stroke={superMode ? "var(--accent)" : "currentColor"}
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />
      </svg>
      <span style={{ whiteSpace: "nowrap" }}>{t("chat.superMode")}</span>
    </button>
  );
}

/** Steer and follow-up buttons that queue the typed message while a run is busy. */
export function StreamActions({ onSteer, onFollowUp, sendQueued, canQueueStreamingMessage, isExtractingDocument }: {
  onSteer?: QueuedSend;
  onFollowUp?: QueuedSend;
  sendQueued: (mode: "steer" | "followup") => Promise<void>;
  canQueueStreamingMessage: boolean;
  isExtractingDocument: boolean;
}) {
  const { t } = useI18n();
  return (
    <>
              {onSteer && (
                <button
                  className="composer-stream-action is-warning"
                  onClick={() => sendQueued("steer")}
                  disabled={!canQueueStreamingMessage}
                  title={isExtractingDocument
                    ? t("chat.attachExtractingWait")
                    : t("chat.steerTitle")}
                  style={{
                    display: "flex", alignItems: "center", gap: 5,
                    padding: "7px 12px",
                    background: canQueueStreamingMessage ? "var(--warning-soft)" : "var(--bg-hover)",
                    border: 0,
                    borderRadius: "var(--radius-control)",
                    color: canQueueStreamingMessage ? "var(--warning)" : "var(--text-dim)",
                    cursor: canQueueStreamingMessage ? "pointer" : "not-allowed",
                    fontSize: 13, fontWeight: 600, letterSpacing: "-0.01em",
                    transition: "background 0.12s",
                  }}
                >
                  <svg width="12" height="12" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M5 1 L9 5 L5 9" /><line x1="1" y1="5" x2="9" y2="5" />
                  </svg>
                  {t("chat.steer")}
                </button>
              )}
              {onFollowUp && (
                <button
                  className="composer-stream-action is-followup"
                  onClick={() => sendQueued("followup")}
                  disabled={!canQueueStreamingMessage}
                  title={isExtractingDocument
                    ? t("chat.attachExtractingWait")
                    : t("chat.followUpTitle")}
                  style={{
                    display: "flex", alignItems: "center", gap: 5,
                    padding: "7px 12px",
                    background: canQueueStreamingMessage ? "var(--bg-selected)" : "var(--bg-hover)",
                    border: 0,
                    borderRadius: "var(--radius-control)",
                    color: canQueueStreamingMessage ? "var(--text)" : "var(--text-dim)",
                    cursor: canQueueStreamingMessage ? "pointer" : "not-allowed",
                    fontSize: 13, fontWeight: 600, letterSpacing: "-0.01em",
                    transition: "background 0.12s",
                  }}
                >
                  <svg width="12" height="12" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="5" y1="1" x2="5" y2="6" /><polyline points="2.5 3.5 5 1 7.5 3.5" />
                    <line x1="2" y1="9" x2="8" y2="9" />
                  </svg>
                  {t("chat.followUp")}
                </button>
              )}
    </>
  );
}

export function ToolPresetChip({ toolDropdownRef, toolDropdownOpen, setToolDropdownOpen, isStreaming, toolPreset, onToolPresetChange }: {
  toolDropdownRef: RefObject<HTMLDivElement | null>;
  toolDropdownOpen: boolean;
  setToolDropdownOpen: Dispatch<SetStateAction<boolean>>;
  isStreaming: boolean;
  toolPreset?: "none" | "default" | "full";
  onToolPresetChange: (preset: "none" | "default" | "full") => void;
}) {
  const { t } = useI18n();
  const toolPresetLabel = Object.entries(TOOL_PRESET_MAP).find(([, v]) => v === (toolPreset ?? "default"))?.[0] ?? "default";
  return (
              <div ref={toolDropdownRef} style={{ position: "relative" }}>
                <button
                  className={`composer-chip${toolDropdownOpen ? " is-active" : ""}`}
                  onClick={() => !isStreaming && setToolDropdownOpen((v) => !v)}
                  disabled={isStreaming}
                   title={t("chat.changeToolPreset") + `: ${toolPresetLabel}`}
                   aria-label={t("chat.changeToolPreset")}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                    padding: "8px 12px",
                    height: 32,
                    background: toolDropdownOpen ? "var(--bg-hover)" : "none",
                    border: "none",
                    borderRadius: "var(--radius-control)",
                    color: "var(--text-muted)",
                    cursor: isStreaming ? "not-allowed" : "pointer",
                    fontSize: 12,
                    opacity: isStreaming ? 0.5 : 1,
                    transition: "background 0.12s, color 0.12s",
                  }}
                  onMouseEnter={(e) => {
                    if (isStreaming) return;
                    e.currentTarget.style.background = "var(--bg-hover)";
                    e.currentTarget.style.color = "var(--text)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = toolDropdownOpen ? "var(--bg-hover)" : "none";
                    e.currentTarget.style.color = "var(--text-muted)";
                  }}
                >
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
                  </svg>
                  <span style={{ whiteSpace: "nowrap" }}>{toolPresetLabel}</span>
                </button>
                {toolDropdownOpen && (
                  <div style={{
                    position: "absolute", bottom: "calc(100% + 6px)", right: 0,
                    zIndex: 100, background: "var(--bg-raised)", border: 0,
                    borderRadius: "var(--radius-surface)", boxShadow: "var(--seed-shadow-s2)",
                    overflow: "hidden", minWidth: 120,
                  }}>
                    {TOOL_PRESETS.map((lvl) => {
                      const preset = TOOL_PRESET_MAP[lvl];
                      const isActive = (toolPreset ?? "default") === preset;
                      const desc = lvl === "off"
                        ? t("chat.noTools")
                        : lvl === "default"
                          ? t("chat.builtInTools", { tools: DEFAULT_TOOL_LABEL })
                          : t("chat.allBuiltInTools", {
                            tools: `${DEFAULT_TOOL_LABEL} + ${FULL_TOOL_ADDITIONS}`,
                          });
                      return (
                        <button
                          key={lvl}
                          onClick={() => { setToolDropdownOpen(false); if (!isActive) onToolPresetChange(preset); }}
                          style={{
                            display: "flex", alignItems: "center", gap: 8,
                            width: "100%", padding: "7px 12px",
                            background: isActive ? "var(--bg-selected)" : "none",
                            border: "none",
                            color: isActive ? "var(--text)" : "var(--text-muted)",
                            cursor: "pointer", fontSize: 12, textAlign: "left",
                            fontWeight: isActive ? 600 : 400,
                            whiteSpace: "nowrap",
                          }}
                          onMouseEnter={(e) => { if (!isActive) e.currentTarget.style.background = "var(--bg-hover)"; }}
                          onMouseLeave={(e) => { if (!isActive) e.currentTarget.style.background = "none"; }}
                        >
                          {isActive
                            ? <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>
                            : <span style={{ width: 10, flexShrink: 0 }} />}
                          <span style={{ flex: 1 }}>{lvl}</span>
                          <span style={{ fontSize: 11, color: "var(--text-dim)", marginLeft: 8 }}>{desc}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
  );
}

export function CompactChip({ isCompacting, isStreaming, onCompact, onAbortCompaction }: {
  isCompacting?: boolean;
  isStreaming: boolean;
  onCompact: () => void;
  onAbortCompaction?: () => void;
}) {
  const { t } = useI18n();
  return (
              <div>
                <button
                  className={`composer-chip${isCompacting ? " is-active is-danger" : ""}`}
                  onClick={isCompacting ? onAbortCompaction : onCompact}
                  disabled={isStreaming && !isCompacting}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                    padding: "8px 12px",
                    height: 32,
                    background: isCompacting ? "var(--danger-soft)" : "none",
                    border: "none",
                    borderRadius: "var(--radius-control)",
                    color: isCompacting ? "var(--danger)" : "var(--text-muted)",
                    cursor: (isStreaming && !isCompacting) ? "not-allowed" : "pointer",
                    fontSize: 12, opacity: (isStreaming && !isCompacting) ? 0.5 : 1,
                    transition: "background 0.12s, color 0.12s",
                  }}
                  onMouseEnter={(e) => {
                    if (isStreaming && !isCompacting) return;
                    e.currentTarget.style.background = isCompacting ? "var(--danger-soft)" : "var(--bg-hover)";
                    e.currentTarget.style.color = isCompacting ? "var(--danger)" : "var(--text)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = isCompacting ? "var(--danger-soft)" : "none";
                    e.currentTarget.style.color = isCompacting ? "var(--danger)" : "var(--text-muted)";
                  }}
                   title={isCompacting ? t("chat.stopCompaction") : t("chat.compactContext")}
                   aria-label={isCompacting ? t("chat.stopCompaction") : t("chat.compactContext")}
                >
                  {isCompacting ? (
                    <><svg width="10" height="10" viewBox="0 0 10 10" fill="none"><rect x="2" y="2" width="6" height="6" rx="1" fill="currentColor" /></svg><span style={{ whiteSpace: "nowrap" }}>{t("chat.compacting")}</span></>
                  ) : (
                    <><svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="4 14 10 14 10 20" /><polyline points="20 10 14 10 14 4" />
                      <line x1="10" y1="14" x2="3" y2="21" /><line x1="21" y1="3" x2="14" y2="10" />
                    </svg><span style={{ whiteSpace: "nowrap" }}>{t("chat.compact")}</span></>
                  )}
                </button>
              </div>
  );
}

export function StopButton({ isMobile, onAbort }: { isMobile: boolean; onAbort: () => void }) {
  const { t } = useI18n();
  return (
              <button
                className="composer-chip is-danger is-active"
                onClick={onAbort}
                title={t("chat.stopAgent")}
                aria-label={isMobile ? t("chat.stopAgent") : undefined}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
                  minWidth: isMobile ? 44 : undefined,
                  padding: isMobile ? 0 : "8px 14px",
                  height: 32,
                  background: "var(--danger-soft)",
                  border: 0,
                  borderRadius: "var(--radius-control)",
                  color: "var(--danger)",
                  cursor: "pointer",
                  fontSize: 12, fontWeight: 600,
                  whiteSpace: "nowrap", letterSpacing: "-0.01em",
                  transition: "background 0.12s",
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = "var(--danger-soft)"; }}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                  <rect x="1.5" y="1.5" width="7" height="7" rx="1.5" fill="currentColor" />
                </svg>
                {isMobile ? null : t("chat.stop")}
              </button>
  );
}
