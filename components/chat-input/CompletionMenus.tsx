import React from "react";
import { useI18n } from "@/hooks/useI18n";
import { POPUP_GAP_PX, type PopupSide } from "@/lib/popup-placement";
import { FolderIcon, getFileIcon } from "../FileIcons";
import { SavedPromptMenu } from "../SavedPromptMenu";
import { SLASH_SOURCE_GROUP_LABEL_KEYS, getSlashDescription, isDormantSkillCommand } from "./slash-commands";
import type { Completion } from "./useCompletion";

/** Offset a composer popup from the input on the side placement chose. */
function popupOffset(side: PopupSide): React.CSSProperties {
  return side === "above"
    ? { bottom: `calc(100% + ${POPUP_GAP_PX}px)` }
    : { top: `calc(100% + ${POPUP_GAP_PX}px)` };
}

/** The popups above the composer field: input history, saved prompts, slash commands and @ files. */
export function CompletionMenus({ completion, inputHistory, value, cwd, sessionTitle, slashCommandsLoading }: {
  completion: Completion;
  inputHistory: string[];
  value: string;
  cwd?: string | null;
  sessionTitle?: string | null;
  slashCommandsLoading?: boolean;
}) {
  const { t } = useI18n();
  const {
    historyMenuOpen, historyMenuRef, historyPlacement, historyActiveIndex, setHistoryActiveIndex, historyItemRefs, applyHistoryInput,
    savedPromptNotice, savedPromptOpen, setSavedPromptOpen, savedPromptToken, savedPromptMenuRef, savedPromptPlacement, replaceSavedPrompt,
    slashMenuOpen, slashQuery, slashPlacement, slashCommandCountLabel, filteredSlashCommands, groupedSlashCommands,
    slashActiveIndex, setSlashActiveIndex, skillDormancy, slashItemRefs, applySlashCommand,
    atMenuOpen, atQuery, fileIndexLoading, fileIndex, atMatches, serverResultInUse, needsServerSearch, atPlacement,
    atActiveIndex, setAtActiveIndex, atItemRefs, applyAtCompletion,
  } = completion;
  return (
    <>
          {historyMenuOpen && inputHistory.length > 0 && (
            <div
              ref={historyMenuRef}
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                ...popupOffset(historyPlacement.side),
                zIndex: 120,
                background: "var(--bg-raised)",
                border: 0,
                borderRadius: "var(--radius-surface)",
                boxShadow: "var(--seed-shadow-s3)",
                overflow: "hidden",
                maxHeight: historyPlacement.maxHeight,
              }}
            >
              <div
                title={t("chat.inputHistory")}
                style={{
                  height: 30,
                  padding: "0 10px",
                  background: "var(--bg-subtle)",
                  display: "flex",
                  alignItems: "center",
                  color: "var(--text-dim)",
                }}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M3 12a9 9 0 1 0 3-6.7" />
                  <path d="M3 4v5h5" />
                  <path d="M12 7v5l3 2" />
                </svg>
              </div>
              <div style={{ maxHeight: Math.max(0, historyPlacement.maxHeight - 31), overflowY: "auto", padding: 4 }}>
                {inputHistory.map((item, index) => {
                  const active = index === historyActiveIndex;
                  return (
                    <button
                      key={`${index}:${item}`}
                      ref={(node) => {
                        historyItemRefs.current[index] = node;
                      }}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyHistoryInput(item);
                      }}
                      onMouseEnter={() => setHistoryActiveIndex(index)}
                      style={{
                        width: "100%",
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 8,
                        padding: "7px 8px",
                        border: "none",
                        borderRadius: "var(--radius-control)",
                        background: active ? "var(--bg-selected)" : "none",
                        color: "var(--text)",
                        cursor: "pointer",
                        textAlign: "left",
                        fontSize: 12.5,
                        lineHeight: 1.45,
                      }}
                    >
                      <span style={{ flexShrink: 0, fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-dim)", paddingTop: 1 }}>
                        {index + 1}
                      </span>
                      <span style={{ minWidth: 0, display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 2, overflow: "hidden", overflowWrap: "anywhere" }}>
                        {item}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {savedPromptNotice && <div role="status" style={{ fontSize: 12, color: "var(--text-dim)", padding: "4px 8px" }}>{t("savedPrompts.saved")}</div>}
          {savedPromptOpen && savedPromptToken && (
            <SavedPromptMenu ref={savedPromptMenuRef} value={value} token={savedPromptToken} cwd={cwd} sessionTitle={sessionTitle}
              style={popupOffset(savedPromptPlacement.side)} maxHeight={savedPromptPlacement.maxHeight}
              onReplace={replaceSavedPrompt} onClose={() => setSavedPromptOpen(false)} />
          )}
          {slashMenuOpen && slashQuery !== null && (
            <div
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                ...popupOffset(slashPlacement.side),
                zIndex: 120,
                background: "var(--bg-raised)",
                border: 0,
                borderRadius: "var(--radius-surface)",
                boxShadow: "var(--seed-shadow-s3)",
                overflow: "hidden",
                maxHeight: slashPlacement.maxHeight,
              }}
            >
              <div
                style={{
                  padding: "8px 10px",
                  background: "var(--bg-subtle)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  fontSize: 11,
                  color: "var(--text-dim)",
                }}
              >
                 <span>{slashCommandsLoading ? t("chat.loadingCommands") : t("chat.slashCommands", { label: slashCommandCountLabel })}</span>
                 <span style={{ fontFamily: "var(--font-mono)" }}>{t("chat.tabEnter")}</span>
              </div>
              <div style={{ maxHeight: Math.max(0, slashPlacement.maxHeight - 34), overflowY: "auto", padding: 10 }}>
                {!slashCommandsLoading && filteredSlashCommands.length === 0 ? (
                  <div style={{ padding: "2px 2px 4px", fontSize: 12, color: "var(--text-dim)" }}>
                     {t("chat.noCommands")}
                  </div>
                ) : (
                  groupedSlashCommands.map((group) => (
                    <section key={group.source} style={{ marginBottom: 12 }}>
                      <div
                        style={{
                          position: "sticky",
                          top: -10,
                          zIndex: 1,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "4px 0 6px",
                          background: "var(--bg)",
                          color: "var(--text-dim)",
                          fontSize: 10,
                          fontWeight: 600,
                          textTransform: "uppercase",
                        }}
                      >
                           <span>{t(SLASH_SOURCE_GROUP_LABEL_KEYS[group.source])}</span>
                        <span style={{ fontFamily: "var(--font-mono)", fontWeight: 500 }}>{group.items.length}</span>
                      </div>
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                          gap: 8,
                        }}
                      >
                        {group.items.map(({ command, index }) => {
                          const active = index === slashActiveIndex;
                          const dormant = isDormantSkillCommand(command, skillDormancy);
                          return (
                            <button
                              key={`${command.source}:${command.name}`}
                              ref={(node) => {
                                slashItemRefs.current[index] = node;
                              }}
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                applySlashCommand(command);
                              }}
                              onMouseEnter={() => setSlashActiveIndex(index)}
                              style={{
                                width: "100%",
                                minWidth: 0,
                                minHeight: 58,
                                display: "flex",
                                flexDirection: "column",
                                gap: 4,
                                justifyContent: "center",
                                padding: "9px 10px",
                                border: 0,
                                borderRadius: "var(--radius-control)",
                                background: active ? "var(--bg-selected)" : "var(--bg-subtle)",
                                color: "var(--text)",
                                cursor: "pointer",
                                textAlign: "left",
                              }}
                            >
                              <span style={{
                                fontSize: 13,
                                fontFamily: "var(--font-mono)",
                                overflowWrap: "anywhere",
                                wordBreak: "break-word",
                                color: dormant ? "var(--text-dim)" : undefined,
                              }}>
                                /{command.name}
                                {dormant && (
                                  <span style={{
                                    marginLeft: 6,
                                    padding: "0 4px",
                                    background: "var(--bg-hover)",
                                    borderRadius: "var(--radius-control)",
                                    fontSize: 9,
                                    color: "var(--text-dim)",
                                    whiteSpace: "nowrap",
                                  }}>
                                    {t("chat.dormant")}
                                  </span>
                                )}
                              </span>
                              {getSlashDescription(command, t) && (
                                <span style={{
                                  display: "-webkit-box",
                                  WebkitBoxOrient: "vertical",
                                  WebkitLineClamp: 2,
                                  overflow: "hidden",
                                  fontSize: 11,
                                  lineHeight: 1.35,
                                  color: "var(--text-dim)",
                                }}>
                                   {getSlashDescription(command, t)}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  ))
                )}
              </div>
            </div>
          )}
          {atMenuOpen && atQuery !== null && (() => {
            const indexLoading = fileIndexLoading && (!fileIndex || fileIndex.cwd !== cwd);
             const matchCountLabel = atMatches.length === 1 ? t("chat.match") : t("chat.matches", { count: atMatches.length });
            // With a truncated index, local results are provisional — the
            // debounced server search over the full listing replaces them.
            const truncatedHint = fileIndex?.truncated && !serverResultInUse
               ? (atQuery.query ? t("chat.searchingAll") : t("chat.indexTruncated"))
              : "";
            return (
              <div
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  ...popupOffset(atPlacement.side),
                  zIndex: 120,
                  background: "var(--bg-raised)",
                  border: 0,
                  borderRadius: "var(--radius-surface)",
                  boxShadow: "var(--seed-shadow-s3)",
                  overflow: "hidden",
                  maxHeight: atPlacement.maxHeight,
                }}
              >
                <div
                  style={{
                    padding: "8px 10px",
                    background: "var(--bg-subtle)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    fontSize: 11,
                    color: "var(--text-dim)",
                  }}
                >
                  <span>
                    {indexLoading
                       ? t("chat.loadingFiles")
                       : t("chat.files", { label: matchCountLabel, hint: truncatedHint })}
                  </span>
                   <span style={{ fontFamily: "var(--font-mono)" }}>{t("chat.tabEnter")}</span>
                </div>
                <div style={{ maxHeight: Math.max(0, atPlacement.maxHeight - 34), overflowY: "auto", padding: 4 }}>
                  {!indexLoading && atMatches.length === 0 ? (
                    <div style={{ padding: "6px 8px", fontSize: 12, color: "var(--text-dim)" }}>
                       {needsServerSearch && !serverResultInUse ? t("chat.searching") : t("chat.noMatchingFiles")}
                    </div>
                  ) : (
                    atMatches.map((entry, index) => {
                      const active = index === atActiveIndex;
                      const name = entry.path.split("/").pop() ?? entry.path;
                      const dirPrefix = entry.path.slice(0, entry.path.length - name.length);
                      return (
                        <button
                          key={`${entry.isDir ? "d" : "f"}:${entry.path}`}
                          ref={(node) => {
                            atItemRefs.current[index] = node;
                          }}
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            applyAtCompletion(entry);
                          }}
                          onMouseEnter={() => setAtActiveIndex(index)}
                          style={{
                            width: "100%",
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            padding: "6px 8px",
                            border: "none",
                            borderRadius: "var(--radius-control)",
                            background: active ? "var(--bg-selected)" : "none",
                            color: "var(--text)",
                            cursor: "pointer",
                            textAlign: "left",
                            fontSize: 12.5,
                            fontFamily: "var(--font-mono)",
                          }}
                        >
                          <span style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>
                            {entry.isDir ? <FolderIcon size={14} /> : getFileIcon(name, 14)}
                          </span>
                          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {dirPrefix && <span style={{ color: "var(--text-dim)" }}>{dirPrefix}</span>}
                            {name}
                            {entry.isDir && <span style={{ color: "var(--text-dim)" }}>/</span>}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })()}
    </>
  );
}
