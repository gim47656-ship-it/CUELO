import React, { useState, type RefObject } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { ModelRoleAssignment } from "@/lib/api-types";
import { FREQUENT_MODEL_MIN_PICKS, rankFrequentModels, readModelPicks, type ModelPickCounts } from "@/lib/model-picks";
import { rememberPick, selectableRoles, type ModelOption } from "./session-options";
import { computePopupPlacement, preferredPopupHeight } from "@/lib/popup-placement";

/** Whether the picker's role list is unfolded; kept per browser like the pick counts. */
const ROLES_EXPANDED_STORAGE_KEY = "omp-web:model-roles-expanded";

const MODEL_FILTER_THRESHOLD = 8;
export const MODEL_DROPDOWN_MAX_HEIGHT_PX = 460;
export function filterModelOptions(options: ModelOption[], query: string): ModelOption[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  if (!normalizedQuery) return options;

  return options.filter((option) => (
    `${option.name} ${option.modelId}`
      .toLocaleLowerCase()
      .includes(normalizedQuery)
  ));
}

/** The model picker's open state, filter and per-browser memory (pick counts, folded role list). */
export function useModelPickerState() {
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const [modelDropdownRect, setModelDropdownRect] = useState<{ top: number; bottom: number; left: number; width: number } | null>(null);
  const [modelFilter, setModelFilter] = useState("");
  // How often this browser picked each model; read when the picker opens.
  const [modelPicks, setModelPicks] = useState<ModelPickCounts>({});
  // Role rows stay folded until this browser opens them once; the choice is remembered locally.
  const [rolesExpanded, setRolesExpanded] = useState(false);
  // Both are read each time the picker opens (the dropdown is never open during SSR, so this stays client-only).
  const [pickedWhileOpen, setPickedWhileOpen] = useState(false);
  if (pickedWhileOpen !== modelDropdownOpen) {
    setPickedWhileOpen(modelDropdownOpen);
    if (modelDropdownOpen) {
      setModelPicks(readModelPicks());
      try { setRolesExpanded(window.localStorage.getItem(ROLES_EXPANDED_STORAGE_KEY) === "1"); } catch { /* default folded */ }
    }
  }
  const toggleRolesExpanded = () => {
    setRolesExpanded((prev) => {
      const next = !prev;
      try { window.localStorage.setItem(ROLES_EXPANDED_STORAGE_KEY, next ? "1" : "0"); } catch { /* stays for this view */ }
      return next;
    });
  };
  return {
    modelDropdownOpen, setModelDropdownOpen, modelDropdownRect, setModelDropdownRect,
    modelFilter, setModelFilter, modelPicks, setModelPicks, rolesExpanded, toggleRolesExpanded,
  };
}

/** A one-shot request from the active chat, never shared with the beside pane. */
export const ModelPickerRequest = React.createContext<(() => boolean) | null>(null);

/** The model chip and its dropdown: frequent picks, omp roles and every model grouped by provider. */
export function ModelPicker({
  picker, dropdownRef, modelDropdownPanelRef, isMobile, isStreaming, modelSwitching, model, isAutoModelSelection,
  modelOptions, presetProvider, currentName, modelRoles, onModelChange, onRoleModelChange,
}: {
  picker: ReturnType<typeof useModelPickerState>;
  dropdownRef: RefObject<HTMLDivElement | null>;
  modelDropdownPanelRef: RefObject<HTMLDivElement | null>;
  isMobile: boolean;
  isStreaming: boolean;
  modelSwitching?: boolean;
  model?: { provider: string; modelId: string } | null;
  isAutoModelSelection?: boolean;
  modelOptions: ModelOption[];
  presetProvider: string | null;
  currentName: string | null;
  modelRoles?: ModelRoleAssignment[];
  onModelChange?: (provider: string, modelId: string) => void;
  onRoleModelChange?: (role: string) => void;
}) {
  const { t } = useI18n();
  const {
    modelDropdownOpen, setModelDropdownOpen, modelDropdownRect, setModelDropdownRect,
    modelFilter, setModelFilter, modelPicks, setModelPicks, rolesExpanded, toggleRolesExpanded,
  } = picker;
  const pickerOptions = presetProvider ? modelOptions.filter((opt) => opt.provider === presetProvider) : modelOptions;
  const filteredModelOptions = filterModelOptions(pickerOptions, modelFilter);
  const showModelFilter = pickerOptions.length > MODEL_FILTER_THRESHOLD;
  const takeRequest = React.useContext(ModelPickerRequest);
  const trigger = React.useRef<HTMLButtonElement>(null);
  const placeDropdown = React.useCallback((button: HTMLButtonElement) => {
    const { top, bottom, left, width } = button.getBoundingClientRect();
    setModelDropdownRect({ top, bottom, left, width });
  }, [setModelDropdownRect]);
  React.useLayoutEffect(() => {
    if (!trigger.current || !takeRequest?.()) return;
    if (trigger.current.disabled) return;
    placeDropdown(trigger.current);
    setModelDropdownOpen(true);
  }, [placeDropdown, takeRequest, setModelDropdownOpen]);

  // Group options by provider, preserving insertion order
  const modelsByProvider: { provider: string; options: ModelOption[] }[] = [];
  for (const opt of filteredModelOptions) {
    const group = modelsByProvider.find((g) => g.provider === opt.provider);
    if (group) group.options.push(opt);
    else modelsByProvider.push({ provider: opt.provider, options: [opt] });
  }

  // omp's roles, in omp's own order, minus the ones it hides from its selector
  // and the ones with nothing configured to switch to. A preset scopes the chip to
  // one provider, so the roles (which may point anywhere) are left out then.
  const roleRows = selectableRoles(modelRoles, presetProvider);
  const activeRole = model
    ? roleRows.find((role) => role.resolved?.provider === model.provider && role.resolved?.modelId === model.modelId)
    : undefined;
  // Most-picked models first; the search keeps its plain filtered list.
  const frequentModels = modelFilter.trim() ? [] : rankFrequentModels(modelPicks, pickerOptions);
  const renderModelOption = (opt: ModelOption, section: string, count?: number) => {
    const isActive = opt.modelId === model?.modelId && opt.provider === model?.provider;
    return (
      <button
        key={`${section}:${opt.provider}:${opt.modelId}`}
        onClick={() => {
          setModelDropdownOpen(false);
          setModelFilter("");
          if (!isActive || isAutoModelSelection) {
            setModelPicks(rememberPick(opt));
            onModelChange?.(opt.provider, opt.modelId);
          }
        }}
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
        {opt.name}
        {count !== undefined && count >= FREQUENT_MODEL_MIN_PICKS && (
          <span style={{ marginLeft: "auto", paddingLeft: 12, color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 10.5 }}>
            {t("chat.modelPickCount", { count })}
          </span>
        )}
      </button>
    );
  };
  return (
                <div ref={dropdownRef} style={{ position: "relative", flex: isMobile ? "1 1 0%" : undefined, width: isMobile ? 0 : undefined, minWidth: isMobile ? 44 : 0 }}>
                  <button
                    ref={trigger}
                    className={`composer-chip${modelDropdownOpen ? " is-active" : ""}`}
                    onClick={(e) => {
                      placeDropdown(e.currentTarget);
                      setModelDropdownOpen((open) => {
                        if (open) setModelFilter("");
                        return !open;
                      });
                    }}
                    disabled={isStreaming || modelSwitching}
                    aria-busy={modelSwitching || undefined}
                    style={{
                      display: "flex", alignItems: "center", gap: 6,
                      justifyContent: isMobile ? "flex-start" : undefined,
                      padding: isMobile ? "8px 10px" : "8px 12px",
                      height: 32,
                      width: isMobile ? "100%" : undefined,
                      maxWidth: isMobile ? "100%" : 220,
                      overflow: "hidden",
                      background: modelDropdownOpen ? "var(--bg-hover)" : "none",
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
                      e.currentTarget.style.background = modelDropdownOpen ? "var(--bg-hover)" : "none";
                      e.currentTarget.style.color = "var(--text-muted)";
                    }}
                    title={t(modelSwitching ? "chat.switchingModel" : modelOptions.length > 0 ? "chat.changeModel" : "chat.noAvailableModels")}
                  >
                    {modelSwitching ? (
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" style={{ animation: "spin 0.8s linear infinite", flexShrink: 0 }} aria-hidden="true">
                        <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                      </svg>
                    ) : (
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <rect x="4" y="4" width="16" height="16" rx="2" />
                        <rect x="9" y="9" width="6" height="6" />
                        <line x1="9" y1="1" x2="9" y2="4" /><line x1="15" y1="1" x2="15" y2="4" />
                        <line x1="9" y1="20" x2="9" y2="23" /><line x1="15" y1="20" x2="15" y2="23" />
                        <line x1="20" y1="9" x2="23" y2="9" /><line x1="20" y1="14" x2="23" y2="14" />
                        <line x1="1" y1="9" x2="4" y2="9" /><line x1="1" y1="14" x2="4" y2="14" />
                      </svg>
                    )}
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                      {currentName ?? t(modelOptions.length > 0 ? "chat.selectModel" : "chat.noModels")}
                    </span>
                  </button>
                  {modelDropdownOpen && modelDropdownRect && (() => {
                    const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
                    // Opening upwards is the norm, but the composer is centred
                    // in a fresh session: fall back to below when the space
                    // above cannot hold the list.
                    const { side, maxHeight: maxH } = computePopupPlacement(
                      modelDropdownRect.top,
                      modelDropdownRect.bottom,
                      viewportHeight,
                      preferredPopupHeight(viewportHeight, 0.6, MODEL_DROPDOWN_MAX_HEIGHT_PX),
                      { gap: 6, prefer: "above" },
                    );
                    const sidePos: React.CSSProperties = side === "above"
                      ? { bottom: viewportHeight - modelDropdownRect.top + 6 }
                      : { top: modelDropdownRect.bottom + 6 };
                    // On mobile, pin to a small left margin and cap width to the
                    // viewport so long model names never push the panel off-screen.
                    const panelPos: React.CSSProperties = isMobile
                      ? { left: 8, right: 8, maxWidth: "calc(100vw - 16px)" }
                      : { left: modelDropdownRect.left, width: "max-content", minWidth: modelDropdownRect.width };
                    return (
                      <div ref={modelDropdownPanelRef} style={{
                      position: "fixed",
                      ...sidePos,
                      ...panelPos,
                      zIndex: 500, background: "var(--bg-raised)", border: 0,
                      borderRadius: "var(--radius-surface)", boxShadow: "var(--seed-shadow-s2)",
                      overflow: "hidden", maxHeight: maxH, display: "flex", flexDirection: "column",
                      }}>
                      {showModelFilter && (
                        <div style={{ padding: "6px 8px", flexShrink: 0 }}>
                          <input
                            value={modelFilter}
                            onChange={(e) => setModelFilter(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Escape") {
                                setModelFilter("");
                                setModelDropdownOpen(false);
                              }
                            }}
                            placeholder={t("chat.filterModels")}
                            aria-label={t("chat.filterModels")}
                            autoFocus
                            autoComplete="off"
                            spellCheck={false}
                            style={{
                              width: "100%",
                              minWidth: isMobile ? 0 : 220,
                              fontSize: 11,
                              fontFamily: "var(--font-mono)",
                              padding: "5px 8px",
                              border: 0,
                              borderRadius: "var(--radius-control)",
                              outline: "none",
                              background: "var(--bg)",
                              color: "var(--text)",
                              boxSizing: "border-box",
                            }}
                          />
                        </div>
                      )}
                      <div style={{ minHeight: 0, overflowY: "auto" }}>
                        {/* The models this browser picks most, first, with how often. */}
                        {frequentModels.length > 0 && (
                          <div>
                            <div style={{
                              padding: "6px 12px 4px",
                              fontSize: 10, fontWeight: 600, color: "var(--text-dim)",
                              textTransform: "uppercase", letterSpacing: "0.07em",
                            }}>
                              {t("chat.frequentModels")}
                            </div>
                            {frequentModels.map(({ option, count }) => renderModelOption(option, "frequent", count))}
                          </div>
                        )}
                        {/* omp assigns a model per scope of work. The role list folds behind a
                            header that still names the active role; picking a role records it so
                            the transcript matches `/model`. */}
                        {roleRows.length > 0 && !modelFilter.trim() && onRoleModelChange && (
                          <div style={{ marginTop: frequentModels.length > 0 ? 6 : 0 }}>
                            <button
                              type="button"
                              className="model-role-disclosure"
                              aria-expanded={rolesExpanded}
                              aria-controls="model-role-rows"
                              onClick={toggleRolesExpanded}
                              style={{
                                display: "flex", alignItems: "center", gap: 6,
                                width: "100%", minHeight: 32, padding: "6px 12px 4px",
                                background: "none", border: "none", cursor: "pointer", textAlign: "left",
                                fontSize: 10, fontWeight: 600, color: "var(--text-dim)",
                                letterSpacing: "0.07em", whiteSpace: "nowrap",
                              }}
                            >
                              <svg width="8" height="8" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0, transform: rolesExpanded ? "rotate(90deg)" : "none", transition: "transform 120ms" }}><polyline points="3 1.5 7 5 3 8.5" /></svg>
                              <span style={{ textTransform: "uppercase" }}>{t("chat.modelRoles")}</span>
                              <span style={{ fontFamily: "var(--font-mono)" }}>{roleRows.length}</span>
                              {activeRole && (
                                <span style={{ marginLeft: "auto", overflow: "hidden", textOverflow: "ellipsis", color: "var(--text-muted)", letterSpacing: 0 }}>
                                  <span style={{ fontFamily: "var(--font-mono)", color: "var(--accent)", marginRight: 6 }}>{activeRole.tag ?? activeRole.role.toUpperCase()}</span>
                                  {activeRole.name}
                                </span>
                              )}
                            </button>
                            <div id="model-role-rows" hidden={!rolesExpanded}>
                            {roleRows.map((role) => {
                              const isActive = activeRole?.role === role.role;
                              const resolvedName = role.resolved?.name ?? role.resolved?.modelId ?? "";
                              return (
                                <button
                                  key={role.role}
                                  onClick={() => {
                                    setModelDropdownOpen(false);
                                    setModelFilter("");
                                    onRoleModelChange(role.role);
                                  }}
                                  title={role.selector ?? resolvedName}
                                  style={{
                                    display: "flex", alignItems: "center", gap: 8,
                                    width: "100%", padding: "7px 12px",
                                    background: isActive ? "var(--bg-selected)" : "none",
                                    border: "none",
                                    color: isActive ? "var(--text)" : "var(--text-muted)",
                                    cursor: "pointer", fontSize: 12, textAlign: "left",
                                    whiteSpace: "nowrap",
                                  }}
                                  onMouseEnter={(e) => { if (!isActive) e.currentTarget.style.background = "var(--bg-hover)"; }}
                                  onMouseLeave={(e) => { if (!isActive) e.currentTarget.style.background = "none"; }}
                                >
                                  {isActive
                                    ? <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>
                                    : <span style={{ width: 10, flexShrink: 0 }} />}
                                  <span style={{
                                    flexShrink: 0,
                                    minWidth: 58,
                                    padding: "1px 6px",
                                    borderRadius: "var(--radius-control)",
                                    border: 0,
                                    background: "var(--bg-hover)",
                                    color: isActive ? "var(--accent)" : "var(--text-dim)",
                                    fontFamily: "var(--font-mono)",
                                    fontSize: 9.5,
                                    fontWeight: 700,
                                    letterSpacing: "0.06em",
                                    textAlign: "center",
                                  }}>
                                    {role.tag ?? role.role.toUpperCase()}
                                  </span>
                                  <span style={{ fontWeight: isActive ? 600 : 500 }}>{role.name}</span>
                                  <span style={{
                                    marginLeft: "auto",
                                    paddingLeft: 12,
                                    color: "var(--text-dim)",
                                    fontSize: 11,
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                  }}>
                                    {resolvedName}
                                    {role.resolved?.thinkingLevel ? ` · ${role.resolved.thinkingLevel}` : ""}
                                  </span>
                                </button>
                              );
                            })}
                            </div>
                            <div style={{
                              padding: "6px 12px 4px",
                              fontSize: 11, fontWeight: 600, color: "var(--text-muted)",
                              marginTop: 4,
                            }}>
                              {t("chat.allModels")}
                            </div>
                          </div>
                        )}
                        {modelsByProvider.length === 0 ? (
                          <div style={{ padding: "8px 12px", color: "var(--text-dim)", fontSize: 12, whiteSpace: "nowrap" }}>
                            {modelFilter.trim() ? t("chat.noMatchingModels") : t("chat.noAvailableModels")}
                          </div>
                        ) : modelsByProvider.map((group, gi) => (
                          <div key={group.provider}>
                            {(modelsByProvider.length > 1) && (
                              <div style={{
                                padding: "6px 12px 4px",
                                fontSize: 10, fontWeight: 600, color: "var(--text-dim)",
                                textTransform: "uppercase", letterSpacing: "0.07em",
                                marginTop: gi > 0 ? 6 : 0,
                              }}>
                                {group.provider}
                              </div>
                            )}
                            {group.options.map((opt) => renderModelOption(opt, "all"))}
                          </div>
                        ))}
                      </div>
                    </div>
                    );
                  })()}
                </div>
  );
}
