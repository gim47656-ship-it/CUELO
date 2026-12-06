"use client";

import { useEffect, useRef, useState } from "react";
import type { SessionInfo } from "@/lib/types";
import { isAgyId } from "@/lib/agy-chat";
import { sendAgentCommand } from "@/lib/agent-client";
import { dispatchSessionRowContextMenu } from "@/lib/session-row-context-menu";
import { skillExpansionToCommand } from "@/lib/slash-display";
import { toggleMutedSession, useMutedSessionIds } from "@/lib/session-marks";
import { useI18n } from "@/hooks/useI18n";
import { useSessionBeside } from "../workspace/session-beside";
import { SessionRowMenu, type SessionRowMenuItem } from "../workspace/SessionRowMenu";
import { WorkbenchIcon } from "../workspace/WorkbenchIcon";

// The one session menu shared by project-tree rows and priority rows: opened by right-click,
// Shift+F10 / the ContextMenu key on a focused row, or the row's ⋯ button.

export interface SessionRowActions {
  isSelected: boolean;
  isFavorite: boolean;
  onOpen: () => void;
  onToggleFavorite?: () => void;
  onRenamed?: () => void;
  onDeleted?: (id: string) => void;
  onArchived?: (id: string) => void;
  onForked?: (newSessionId: string, source: SessionInfo) => void;
}

export function sessionDisplayTitle(session: SessionInfo): string {
  // A stored first message may be an SDK-expanded <skill> block; show the compact command instead.
  const firstMessage = skillExpansionToCommand(session.firstMessage) ?? session.firstMessage;
  return session.name || firstMessage.slice(0, 50) || session.id.slice(0, 12);
}

export function useSessionRowControls(session: SessionInfo, actions: SessionRowActions) {
  const { t } = useI18n();
  const { isSelected, isFavorite, onOpen, onToggleFavorite, onRenamed, onDeleted, onArchived, onForked } = actions;
  const beside = useSessionBeside();
  const isBeside = beside !== null && beside.besideSessionId === session.id;
  // 옆 창에서 열기 is offered for any other saved session while the layout can show two panes.
  const canOfferBeside = beside !== null && !session.transient && !isSelected && !isBeside;
  const muted = useMutedSessionIds().has(session.id);
  const title = sessionDisplayTitle(session);
  const isAgy = isAgyId(session.id);
  // A transient session has no file yet: nothing the menu offers can work on it.
  const hasMenu = !session.transient;

  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const beginRename = () => {
    if (session.transient || isAgy) return;
    setRenameValue(title);
    setRenaming(true);
  };

  const cancelRename = () => setRenaming(false);

  const commitRename = async () => {
    const name = renameValue.trim();
    setRenaming(false);
    // The fallback title (first message / id) is not a stored name, so an untouched rename is a no-op.
    if (renameValue === title || name === (session.name ?? "")) return;
    try {
      await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      onRenamed?.();
    } catch {
      // The list keeps the old name; the next refresh shows the stored one.
    }
  };

  const performDelete = async () => {
    if (session.transient) return;
    setConfirmDelete(false);
    setDeleting(true);
    try {
      await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" });
      onDeleted?.(session.id);
    } catch {
      setDeleting(false);
    }
  };

  const performArchive = async () => {
    if (session.transient) return;
    try {
      await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ archived: true }),
      });
      onArchived?.(session.id);
    } catch {
      // The row stays in the list when archiving fails.
    }
  };

  const performFork = async () => {
    setActionError(null);
    try {
      const result = await sendAgentCommand<{ cancelled?: boolean; newSessionId?: string }>(session.id, { type: "fork" });
      if (result && !result.cancelled && result.newSessionId) onForked?.(result.newSessionId, session);
    } catch (error) {
      setActionError(t("sessionMenu.forkFailed", { error: error instanceof Error ? error.message : String(error) }));
    }
  };

  const openMenuAt = (x: number, y: number) => {
    setActionError(null);
    setMenu({ x, y });
  };
  const closeMenu = () => setMenu(null);

  // A plugin listener that claims the event shows its own menu; CUELO's menu opens only otherwise.
  const openFromContext = (clientX: number, clientY: number, anchor: DOMRect): boolean => {
    const handled = dispatchSessionRowContextMenu({
      id: session.id,
      path: session.path,
      cwd: session.cwd,
      name: session.name,
      clientX,
      clientY,
      refresh: () => { onRenamed?.(); },
    });
    if (!handled && !hasMenu) return false;
    if (handled) return true;
    // A keyboard-opened menu has no pointer position: it opens at the row.
    const atPointer = clientX !== 0 || clientY !== 0;
    openMenuAt(atPointer ? clientX : anchor.left + 24, atPointer ? clientY : anchor.bottom);
    return true;
  };

  const rowEventsEnabled = !confirmDelete && !renaming;

  const handleContextMenu = (event: React.MouseEvent<HTMLElement>) => {
    // A transient session keeps the browser's menu unless a plugin claims the event.
    if (!openFromContext(event.clientX, event.clientY, event.currentTarget.getBoundingClientRect())) return;
    event.preventDefault();
    event.stopPropagation();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    if (!openFromContext(0, 0, event.currentTarget.getBoundingClientRect())) return;
    event.preventDefault();
    event.stopPropagation();
  };

  const openFromButton = (event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (menu) return setMenu(null);
    const rect = event.currentTarget.getBoundingClientRect();
    openMenuAt(rect.right - 4, rect.bottom);
  };

  const items: SessionRowMenuItem[] = menu ? buildSessionMenuItems({
    t,
    isAgy,
    isFavorite,
    muted,
    besideBlockedReason: canOfferBeside && beside ? beside.blockedReason : undefined,
    actions: {
      open: onOpen,
      openBeside: () => beside?.openBeside(session),
      rename: beginRename,
      fork: () => { void performFork(); },
      toggleFavorite: onToggleFavorite,
      archive: () => { void performArchive(); },
      toggleMute: () => toggleMutedSession(session.id),
      remove: ({ shiftKey }) => {
        if (shiftKey) void performDelete();
        else setConfirmDelete(true);
      },
    },
  }) : [];

  return {
    t,
    title,
    isBeside,
    canOfferBeside,
    beside,
    muted,
    hasMenu,
    menu,
    menuItems: items,
    closeMenu,
    renaming,
    renameValue,
    setRenameValue,
    commitRename,
    cancelRename,
    confirmDelete,
    cancelDelete: () => setConfirmDelete(false),
    performDelete,
    deleting,
    actionError,
    rowEventsEnabled,
    handleContextMenu,
    handleKeyDown,
    openFromButton,
  };
}

/**
 * The session menu's items in their fixed order and groups: 열기, 옆 창에서 열기 | 이름 바꾸기, 여기서 분기 |
 * 즐겨찾기, 보관, 알림 | 삭제. `besideBlockedReason` undefined hides 옆 창에서 열기 (the layout cannot show two
 * panes, or the session is already on screen); null or a reason shows it, inert with a reason.
 * Gemini (agy) sessions have no file to rename, fork, archive or delete.
 */
export function buildSessionMenuItems({
  t,
  isAgy,
  isFavorite,
  muted,
  besideBlockedReason,
  actions,
}: {
  t: (key: string, params?: Record<string, string | number>) => string;
  isAgy: boolean;
  isFavorite: boolean;
  muted: boolean;
  besideBlockedReason: string | null | undefined;
  actions: {
    open: () => void;
    openBeside: () => void;
    rename: () => void;
    fork: () => void;
    toggleFavorite?: () => void;
    archive: () => void;
    toggleMute: () => void;
    remove: (modifiers: { shiftKey: boolean }) => void;
  };
}): SessionRowMenuItem[] {
  const groups: SessionRowMenuItem[][] = [
    [
      { id: "open", label: t("sessionMenu.open"), onSelect: actions.open },
      ...(besideBlockedReason !== undefined
        ? [{ id: "beside", label: t("sessionMenu.openBeside"), disabledReason: besideBlockedReason, onSelect: actions.openBeside }]
        : []),
    ],
    isAgy ? [] : [
      { id: "rename", label: t("sessionMenu.rename"), onSelect: actions.rename },
      { id: "fork", label: t("sessionMenu.fork"), onSelect: actions.fork },
    ],
    [
      ...(actions.toggleFavorite
        ? [{ id: "favorite", label: isFavorite ? t("sessionMenu.unfavorite") : t("sessionMenu.favorite"), onSelect: actions.toggleFavorite }]
        : []),
      ...(isAgy ? [] : [{ id: "archive", label: t("sessionMenu.archive"), onSelect: actions.archive }]),
      { id: "mute", label: muted ? t("sessionMenu.unmute") : t("sessionMenu.mute"), onSelect: actions.toggleMute },
    ],
    isAgy ? [] : [
      { id: "delete", label: t("sessionMenu.delete"), hint: t("sessionMenu.deleteHint"), danger: true, onSelect: actions.remove },
    ],
  ];
  return groups
    .filter((group) => group.length > 0)
    .flatMap((group, index) => group.map((item, position) => (index > 0 && position === 0 ? { ...item, separatorBefore: true } : item)));
}

export type SessionRowControls = ReturnType<typeof useSessionRowControls>;

/**
 * The row's single ⋯ control and the menu it anchors (the menu also opens from right-click and the
 * keyboard); CSS shows the control on hover, focus, an open menu, and always on touch.
 */
export function SessionMenuButton({ controls }: { controls: SessionRowControls }) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  if (!controls.hasMenu) return null;
  const { t, menu } = controls;
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="session-row-menu-button"
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        aria-label={t("sessionMenu.label")}
        title={t("sessionMenu.label")}
        onClick={controls.openFromButton}
      >
        <WorkbenchIcon name="ellipsis" size={16} />
      </button>
      {menu && (
        <SessionRowMenu label={t("sessionMenu.label")} x={menu.x} y={menu.y} items={controls.menuItems} onClose={controls.closeMenu} anchorRef={buttonRef} />
      )}
    </>
  );
}

/** A crossed-out bell shown on rows whose notifications are muted. */
export function MutedSessionGlyph({ label }: { label: string }) {
  return (
    <span className="session-muted-glyph" role="img" aria-label={label} title={label}>
      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M13.7 21a2 2 0 0 1-3.4 0" />
        <path d="M18.6 13A17.9 17.9 0 0 1 18 8" />
        <path d="M6.3 6.3A5.9 5.9 0 0 0 6 8c0 7-3 9-3 9h14" />
        <path d="M18 8a6 6 0 0 0-9.3-5" />
        <path d="M2 2l20 20" />
      </svg>
    </span>
  );
}

export function SessionRenameInput({ controls }: { controls: SessionRowControls }) {
  const inputRef = useRef<HTMLInputElement>(null);
  // Select the whole name once the input is mounted.
  useEffect(() => {
    const id = requestAnimationFrame(() => inputRef.current?.select());
    return () => cancelAnimationFrame(id);
  }, []);
  return (
    <input
      ref={inputRef}
      value={controls.renameValue}
      aria-label={controls.t("sessionMenu.rename")}
      onChange={(event) => controls.setRenameValue(event.target.value)}
      onBlur={() => { void controls.commitRename(); }}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === "Enter") void controls.commitRename();
        if (event.key === "Escape") controls.cancelRename();
      }}
      autoFocus
      style={{
        flex: 1,
        minWidth: 0,
        fontSize: 12,
        padding: "5px 8px",
        border: 0,
        borderRadius: "var(--radius-control)",
        outline: "none",
        background: "var(--bg)",
        color: "var(--text)",
        height: 30,
      }}
    />
  );
}

/** Same-height delete confirmation: the question and two flat buttons. */
export function SessionDeleteConfirm({ controls }: { controls: SessionRowControls }) {
  const { t, title } = controls;
  return (
    <>
      <div style={{ flex: 1, minWidth: 0, fontSize: 12, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {t("sidebar.deleteSession", { title: title.slice(0, 22) + (title.length > 22 ? "…" : "") })}
      </div>
      <div style={{ display: "flex", gap: 5, flexShrink: 0 }}>
        <button
          type="button"
          autoFocus
          onClick={(event) => { event.stopPropagation(); void controls.performDelete(); }}
          style={{
            display: "flex", alignItems: "center", justifyContent: "center", gap: 4,
            height: 30, padding: "0 11px",
            background: "var(--danger)", border: "none",
            borderRadius: "var(--radius-control)", color: "var(--bg)",
            cursor: "pointer", fontSize: 12, fontWeight: 600,
            whiteSpace: "nowrap",
          }}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="3 6 5 6 21 6" />
            <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
            <path d="M10 11v6M14 11v6" />
            <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
          </svg>
          {t("sidebar.delete")}
        </button>
        <button
          type="button"
          onClick={(event) => { event.stopPropagation(); controls.cancelDelete(); }}
          style={{
            display: "flex", alignItems: "center", justifyContent: "center",
            height: 30, padding: "0 11px",
            background: "var(--bg-hover)", border: 0,
            borderRadius: "var(--radius-control)", color: "var(--text-muted)",
            cursor: "pointer", fontSize: 12, fontWeight: 500,
            whiteSpace: "nowrap",
          }}
        >
          {t("sidebar.cancel")}
        </button>
      </div>
    </>
  );
}

/** A failed menu action (a fork the agent refused), shown under the row until the menu opens again. */
export function SessionRowError({ controls }: { controls: SessionRowControls }) {
  if (!controls.actionError) return null;
  return (
    <div role="alert" style={{ padding: "2px 8px 6px", color: "var(--danger)", fontSize: 11 }}>
      {controls.actionError}
    </div>
  );
}
