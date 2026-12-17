"use client";

import { useEffect, useState, useCallback, useRef, type ReactNode } from "react";
import type { SessionInfo } from "@/lib/types";
import { prioritySessionProjectName, prioritySessionTitle } from "@/lib/navigator-modes";
import { dispatchSessionRowContextMenu } from "@/lib/session-row-context-menu";
import { skillExpansionToCommand } from "@/lib/slash-display";
import { useI18n } from "@/hooks/useI18n";
import { deleteSession, setSessionArchived } from "./session-actions";
import { SESSION_DRAG_TYPE, useSessionBeside } from "../workspace/session-beside";
import { SessionRowMenu, type SessionRowMenuItem } from "../workspace/SessionRowMenu";
import { WorkbenchIcon } from "../workspace/WorkbenchIcon";

// Session rows: the project tree row (SessionItem, with its fork tree), the priority row and their indicators.

export interface SessionTreeNode {
  session: SessionInfo;
  children: SessionTreeNode[];
}

export function buildSessionTree(sessions: SessionInfo[]): SessionTreeNode[] {
  const byId = new Map<string, SessionTreeNode>();
  for (const s of sessions) {
    byId.set(s.id, { session: s, children: [] });
  }

  // Build a map of parentSessionId chains so we can resolve missing ancestors
  const parentOf = new Map<string, string>();
  for (const s of sessions) {
    if (s.parentSessionId) parentOf.set(s.id, s.parentSessionId);
  }

  // Walk up the parentSessionId chain to find the nearest ancestor that exists in byId
  function resolveAncestor(id: string): string | null {
    let cur = parentOf.get(id);
    const visited = new Set<string>();
    while (cur) {
      if (visited.has(cur)) return null; // cycle guard
      visited.add(cur);
      if (byId.has(cur)) return cur;
      cur = parentOf.get(cur);
    }
    return null;
  }

  const roots: SessionTreeNode[] = [];
  for (const node of byId.values()) {
    const ancestor = resolveAncestor(node.session.id);
    if (ancestor) {
      byId.get(ancestor)!.children.push(node);
    } else {
      roots.push(node);
    }
  }

  // Sort each level by modified desc
  const sort = (nodes: SessionTreeNode[]) => {
    nodes.sort((a, b) => b.session.modified.localeCompare(a.session.modified));
    nodes.forEach((n) => sort(n.children));
  };
  sort(roots);
  return roots;
}

function PinIcon({ filled = false }: { filled?: boolean }) {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 17v5" />
      <path d="M5 17h14" />
      <path d="M6 3h12l-1 8 2 3H5l2-3-1-8z" />
    </svg>
  );
}

export function PrioritySessionRow({
  session,
  selected,
  running,
  waiting,
  unread,
  pinned,
  onSelect,
  onTogglePin,
}: {
  session: SessionInfo;
  selected: boolean;
  running: boolean;
  waiting: boolean;
  unread: boolean;
  pinned: boolean;
  onSelect: (session: SessionInfo) => void;
  onTogglePin: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  const title = prioritySessionTitle(session);
  const project = prioritySessionProjectName(session.cwd);

  return (
    <div
      className={`priority-session-row${selected ? " is-selected" : ""}${running ? " is-running" : ""}${unread ? " is-unread" : ""}`}
      style={{
        display: "flex",
        alignItems: "stretch",
        borderRadius: "var(--radius-control)",
        background: selected ? "var(--bg-selected)" : "transparent",
      }}
    >
      <button
        type="button"
        aria-current={selected ? "page" : undefined}
        onClick={() => onSelect(session)}
        title={`${title}\n${session.cwd}\n${new Date(session.modified).toLocaleString()}`}
        style={{
          minWidth: 0,
          flex: 1,
          display: "block",
          padding: "7px 8px",
          border: "none",
          background: "transparent",
          color: "var(--text)",
          cursor: "pointer",
          textAlign: "left",
        }}
      >
        <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <span
            style={{
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              color: "var(--text)",
              fontSize: 12.5,
              fontWeight: 500,
              lineHeight: 1.4,
            }}
          >
            {title}
          </span>
          {waiting && <WaitingSessionIndicator />}
          {running && !waiting && <RunningSessionIndicator />}
          {!running && unread && <UnreadSessionIndicator />}
        </span>
        <span
          style={{
            display: "block",
            marginTop: 2,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            color: "var(--text-dim)",
            fontSize: 10,
            fontFamily: "var(--font-mono)",
          }}
        >
          {project}
        </span>
      </button>
      <button
        type="button"
        aria-pressed={pinned}
        aria-label={pinned ? t("sidebar.unpin") : t("sidebar.pin")}
        title={pinned ? t("sidebar.unpin") : t("sidebar.pin")}
        onClick={() => onTogglePin(session.id)}
        style={{
          width: 30,
          border: "none",
          background: "transparent",
          color: pinned ? "var(--accent)" : "var(--text-dim)",
          cursor: "pointer",
          flexShrink: 0,
        }}
      >
        <PinIcon filled={pinned} />
      </button>
    </div>
  );
}


export function SessionTreeItem({
  node,
  selectedSessionId,
  runningSessionIds,
  unreadSessionIds,
  pinnedSessionIds,
  onSelectSession,
  onRenamed,
  onSessionDeleted,
  onTogglePinnedSession,
  onSessionArchived,
  depth,
}: {
  node: SessionTreeNode;
  selectedSessionId: string | null;
  runningSessionIds: Set<string>;
  unreadSessionIds: Set<string>;
  pinnedSessionIds: Set<string>;
  onSelectSession: (s: SessionInfo) => void;
  onTogglePinnedSession: (sessionId: string) => void;
  onRenamed?: () => void;
  onSessionDeleted?: (id: string) => void;
  onSessionArchived?: (id: string) => void;
  depth: number;
}) {
  const [collapsed, setCollapsed] = useState(false);
  const hasChildren = node.children.length > 0;

  return (
    <div>
      <div style={{ position: "relative" }}>
        {/* Indent line for child sessions */}
        {depth > 0 && (
          <div style={{
            position: "absolute",
            left: depth * 10 + 6,
            top: 0, bottom: 0,
            width: 1,
            background: "var(--border)",
            pointerEvents: "none",
          }} />
        )}
        <SessionItem
          session={node.session}
          isSelected={node.session.id === selectedSessionId}
          isRunning={runningSessionIds.has(node.session.id)}
          isUnread={unreadSessionIds.has(node.session.id)}
          isPinned={pinnedSessionIds.has(node.session.id)}
          onClick={() => onSelectSession(node.session)}
          onTogglePin={() => onTogglePinnedSession(node.session.id)}
          onRenamed={onRenamed}
          onDeleted={(id) => onSessionDeleted?.(id)}
          onArchived={(id) => onSessionArchived?.(id)}
          depth={depth}
          hasChildren={hasChildren}
          collapsed={collapsed}
          onToggleCollapse={() => setCollapsed((v) => !v)}
        />
      </div>
      {hasChildren && !collapsed && (
        <div>
          {node.children.map((child) => (
            <SessionTreeItem
              key={child.session.id}
              node={child}
              selectedSessionId={selectedSessionId}
              runningSessionIds={runningSessionIds}
              unreadSessionIds={unreadSessionIds}
              pinnedSessionIds={pinnedSessionIds}
              onSelectSession={onSelectSession}
              onTogglePinnedSession={onTogglePinnedSession}
              onRenamed={onRenamed}
              onSessionDeleted={onSessionDeleted}
              onSessionArchived={onSessionArchived}
              depth={depth + 1}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** 사람 답(ask·승인)을 기다리며 멈춘 세션. 속이 빈 램프와 글자로 알려, 실행 중(채운 램프)과 색 없이도 구분된다. */
function WaitingSessionIndicator() {
  const { t } = useI18n();
  return (
    <span className="session-waiting-indicator" title={t("sidebar.waitingForAnswerHint")}>
      <span className="workbench-lamp" data-kind="input" aria-hidden="true" />
      {t("sidebar.waitingForAnswer")}
    </span>
  );
}

/** The brand lamp: a live process is here. A solid square, never animated. */
function RunningSessionIndicator() {
  const { t } = useI18n();
  return (
    <span
      className="session-running-indicator"
      title={t("sidebar.agentRunning")}
      aria-label={t("sidebar.agentRunning")}
      role="img"
    >
      <span className="workbench-lamp" aria-hidden="true" />
    </span>
  );
}

function UnreadSessionIndicator() {
  const { t } = useI18n();
  return (
    <span
      title={t("sidebar.newActivity")}
      aria-label={t("sidebar.newSessionActivity")}
      style={{
        width: 14,
        height: 14,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        color: "var(--text)",
      }}
    >
      <span style={{ width: 6, height: 6, borderRadius: 3, background: "currentColor" }} />
    </span>
  );
}

/**
 * Compact per-project activity badges for the workspace selector dropdown items:
 * the brand lamp + running count and an unread dot + count. Renders nothing
 * when the project has no activity. They match the per-session indicators so
 * the two stay visually consistent.
 */
export function showProjectActivity(
  activity: { running: number; unread: number } | undefined,
  t: (key: string) => string,
): ReactNode {
  if (!activity || (activity.running === 0 && activity.unread === 0)) return null;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0, marginLeft: 6 }}>
      {activity.running > 0 && (
        <span
          title={t("sidebar.agentRunning")}
          aria-label={`${t("sidebar.agentRunning")} (${activity.running})`}
          style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--text-muted)", fontSize: 11, fontFamily: "var(--font-mono)" }}
        >
          <span className="workbench-lamp" aria-hidden="true" />
          {activity.running}
        </span>
      )}
      {activity.unread > 0 && (
        <span
          title={t("sidebar.newSessionActivity")}
          aria-label={`${t("sidebar.newSessionActivity")} (${activity.unread})`}
          style={{ display: "inline-flex", alignItems: "center", gap: 3, color: "var(--text-muted)", fontSize: 11, fontFamily: "var(--font-mono)" }}
        >
          <span style={{ width: 6, height: 6, borderRadius: 3, background: "var(--text)", display: "inline-block" }} />
          {activity.unread}
        </span>
      )}
    </span>
  );
}

export function SessionItem({
  session,
  isSelected,
  isRunning,
  isUnread,
  isPinned,
  onClick,
  onTogglePin,
  onRenamed,
  onDeleted,
  onArchived,
  depth = 0,
  hasChildren = false,
  collapsed = false,
  onToggleCollapse,
}: {
  session: SessionInfo;
  isSelected: boolean;
  isRunning?: boolean;
  isUnread?: boolean;
  isPinned?: boolean;
  onClick: () => void;
  onTogglePin?: () => void;
  onRenamed?: () => void;
  onDeleted?: (id: string) => void;
  onArchived?: (id: string) => void;
  depth?: number;
  hasChildren?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}) {
  const { t } = useI18n();
  const [hovered, setHovered] = useState(false);
  const beside = useSessionBeside();
  const isBeside = beside !== null && beside.besideSessionId === session.id;
  // 옆에 열기 is offered for any other saved session while the layout can show two panes.
  const canOfferBeside = beside !== null && !session.transient && !isSelected && !isBeside;
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Select the whole name once the rename input is mounted (startRename's
  // immediate setTimeout can fire before the input exists).
  useEffect(() => {
    if (renaming) {
      const id = requestAnimationFrame(() => inputRef.current?.select());
      return () => cancelAnimationFrame(id);
    }
  }, [renaming]);

  // A stored first message may be an SDK-expanded <skill> block; collapse it
  // back to the compact /skill:name args command the user typed before using
  // it as the auto-name fallback, mirroring MessageView's rendering.
  const displayFirstMessage = skillExpansionToCommand(session.firstMessage) ?? session.firstMessage;
  const title = session.name || displayFirstMessage.slice(0, 50) || session.id.slice(0, 12);

  const beginRename = useCallback(() => {
    // Transient sessions have no file yet, so renaming would fail.
    if (session.transient) return;
    setRenameValue(session.name || displayFirstMessage.slice(0, 50) || session.id.slice(0, 12));
    setRenaming(true);
  }, [session.name, session.transient, displayFirstMessage, session.id]);

  const startRename = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    beginRename();
  }, [beginRename]);

  const commitRename = useCallback(async () => {
    const name = renameValue.trim();
    setRenaming(false);
    // No-op when unchanged: the fallback title (first message / id) isn't a
    // real stored name, so don't persist it as one. (The rename input seeds
    // from the same collapsed displayFirstMessage, so an untouched rename of
    // a skill-invoked session stays a no-op instead of persisting raw XML.)
    if (renameValue === title || name === (session.name ?? "")) return;
    try {
      await fetch(`/api/sessions/${encodeURIComponent(session.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      onRenamed?.();
    } catch {
      // ignore
    }
  }, [renameValue, session.id, session.name, onRenamed, title]);

  const performDelete = useCallback(async () => {
    if (session.transient) return;
    setConfirmDelete(false);
    setDeleting(true);
    const result = await deleteSession(session.id);
    if (!result.ok) {
      setDeleting(false);
      setActionError(result.error);
      return;
    }
    onDeleted?.(session.id);
  }, [session.id, session.transient, onDeleted]);

  const performArchive = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (session.transient) return;
    const result = await setSessionArchived(session.id, true);
    if (!result.ok) {
      setActionError(result.error);
      return;
    }
    onArchived?.(session.id);
  }, [session.id, session.transient, onArchived]);

  const handleDeleteClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    if (e.shiftKey) {
      void performDelete();
    } else {
      setConfirmDelete(true);
    }
  }, [performDelete]);

  const handleDeleteConfirm = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    void performDelete();
  }, [performDelete]);

  const handleDeleteCancel = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    setConfirmDelete(false);
  }, []);

  const [rowMenu, setRowMenu] = useState<{ x: number; y: number } | null>(null);
  const closeRowMenu = useCallback(() => setRowMenu(null), []);

  // A plugin listener that claims the event shows its own menu; CUELO's menu opens only otherwise.
  const handleContextMenu = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    const handled = dispatchSessionRowContextMenu({
      id: session.id,
      path: session.path,
      cwd: session.cwd,
      name: session.name,
      clientX: e.clientX,
      clientY: e.clientY,
      refresh: () => { onRenamed?.(); },
    });
    // A transient session has nothing these actions can work on, so it keeps the browser's menu.
    if (!handled && session.transient) return;
    e.preventDefault();
    e.stopPropagation();
    if (handled) return;
    // A keyboard-opened menu has no pointer position: it opens at the row.
    const rect = e.currentTarget.getBoundingClientRect();
    const atPointer = e.clientX !== 0 || e.clientY !== 0;
    setRowMenu({ x: atPointer ? e.clientX : rect.left + 24, y: atPointer ? e.clientY : rect.bottom });
  }, [onRenamed, session.cwd, session.id, session.name, session.path, session.transient]);

  const rowMenuItems: SessionRowMenuItem[] = [];
  if (rowMenu) {
    if (canOfferBeside && beside) {
      rowMenuItems.push({ id: "beside", label: t("sidebar.openBeside"), disabledReason: beside.blockedReason, onSelect: () => beside.openBeside(session) });
    }
    rowMenuItems.push({ id: "rename", label: t("sidebar.rename"), onSelect: beginRename });
    if (onTogglePin) {
      rowMenuItems.push({ id: "pin", label: isPinned ? t("sidebar.unpin") : t("sidebar.pin"), onSelect: onTogglePin });
    }
  }

  // Only the id travels: the drop resolves it against the session list.
  const handleDragStart = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.dataTransfer.setData(SESSION_DRAG_TYPE, session.id);
    e.dataTransfer.effectAllowed = "copy";
  }, [session.id]);

  // Fixed height keeps hover and confirmation states from reflowing the list.
  const ITEM_HEIGHT = 40;

  return (
    <div
      className={`navigator-session-row${isSelected ? " is-selected" : ""}${isBeside ? " is-beside" : ""}${isRunning ? " is-running" : ""}${isUnread ? " is-unread" : ""}${confirmDelete ? " is-confirming" : ""}`}
      onClick={confirmDelete || renaming ? undefined : onClick}
      onContextMenu={confirmDelete || renaming ? undefined : handleContextMenu}
      draggable={canOfferBeside && !confirmDelete && !renaming}
      onDragStart={canOfferBeside && !confirmDelete && !renaming ? handleDragStart : undefined}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => { setHovered(false); }}
      style={{
        height: ITEM_HEIGHT,
        display: "flex",
        alignItems: "center",
        paddingLeft: depth > 0 ? depth * 10 + 8 : 8,
        paddingRight: 4,
        cursor: confirmDelete || renaming ? "default" : "pointer",
        background: isSelected ? "var(--bg-selected)" : hovered || isBeside ? "var(--bg-hover)" : "transparent",
        transition: "background 0.1s",
        opacity: deleting ? 0.5 : 1,
        gap: 4,
        overflow: "hidden",
      }}
    >
      {confirmDelete ? (
        /* ── Delete confirmation: same height, two flat buttons ── */
        <>
          <div style={{ flex: 1, minWidth: 0, fontSize: 12, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {t("sidebar.deleteSession", { title: title.slice(0, 22) + (title.length > 22 ? "…" : "") })}
          </div>
          <div style={{ display: "flex", gap: 5, flexShrink: 0 }}>
            <button
              onClick={handleDeleteConfirm}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center", gap: 4,
                height: 30, padding: "0 11px",
                background: "var(--danger)", border: "none",
                borderRadius: "var(--radius-control)", color: "var(--bg)",
                cursor: "pointer", fontSize: 12, fontWeight: 600,
                whiteSpace: "nowrap",
              }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="3 6 5 6 21 6" />
                <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                <path d="M10 11v6M14 11v6" />
                <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
              </svg>
              {t("sidebar.delete")}
            </button>
            <button
              onClick={handleDeleteCancel}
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
      ) : actionError !== null ? (
        /* ── Failed delete/archive: the row stays, the reason is shown until dismissed ── */
        <>
          <div role="alert" style={{ flex: 1, minWidth: 0, fontSize: 12, color: "var(--danger)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {t("sidebar.actionFailed", { error: actionError })}
          </div>
          <button
            onClick={(e) => { e.stopPropagation(); setActionError(null); }}
            style={{
              height: 30, padding: "0 11px", flexShrink: 0,
              background: "var(--bg-hover)", border: 0,
              borderRadius: "var(--radius-control)", color: "var(--text-muted)",
              cursor: "pointer", fontSize: 12, fontWeight: 500, whiteSpace: "nowrap",
            }}
          >
            {t("sidebar.dismiss")}
          </button>
        </>
      ) : renaming ? (
        /* ── Rename: input fills the same row ── */
        <input
          ref={inputRef}
          value={renameValue}
          onChange={(e) => setRenameValue(e.target.value)}
          onBlur={commitRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitRename();
            if (e.key === "Escape") setRenaming(false);
          }}
          autoFocus
          style={{
            flex: 1,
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
      ) : (
        /* ── Normal view ── */
        <>
          {/* Fork indicator for child sessions */}
          {depth > 0 && (
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="var(--text-dim)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <line x1="6" y1="3" x2="6" y2="15" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <path d="M18 9a9 9 0 0 1-9 9" />
            </svg>
          )}
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onClick(); }}
            aria-current={isSelected ? "page" : undefined}
            title={title}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              flex: 1,
              minWidth: 0,
              color: "var(--text)",
              fontSize: 12.5,
              fontWeight: isSelected ? 500 : 400,
              lineHeight: 1.35,
              padding: 0,
              border: "none",
              background: "transparent",
              fontFamily: "inherit",
              textAlign: "left",
              cursor: "pointer",
            }}
          >
            <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {title}
            </span>
            {isRunning && <RunningSessionIndicator />}
            {!isRunning && isUnread && <UnreadSessionIndicator />}
            {session.worktreeBranch && (
              <span title={t("sidebar.worktreePath", { path: session.cwd })} style={{ display: "flex", color: "var(--accent)", flexShrink: 0 }}>
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <line x1="6" y1="3" x2="6" y2="15" />
                  <circle cx="18" cy="6" r="3" />
                  <circle cx="6" cy="18" r="3" />
                  <path d="M18 9a9 9 0 0 1-9 9" />
                </svg>
              </span>
            )}
          </button>

          {/* Collapse toggle — always visible when has children */}
          {hasChildren && (
            <button
              onClick={(e) => { e.stopPropagation(); onToggleCollapse?.(); }}
              title={collapsed ? t("sidebar.expandForks") : t("sidebar.collapseForks")}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                width: 20, height: 20, padding: 0, flexShrink: 0,
                background: "none", border: "none",
                color: "var(--text-dim)", cursor: "pointer",
                transform: collapsed ? "rotate(-90deg)" : "none",
                transition: "transform 0.15s",
              }}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="2 3.5 5 6.5 8 3.5" />
              </svg>
            </button>
          )}

          {isBeside && (
            <span style={{ flexShrink: 0, fontSize: 11, color: "var(--text-dim)", whiteSpace: "nowrap" }}>
              {t("sidebar.besidePane")}
            </span>
          )}

          {/* Pin stays visible while active; rename/delete remain hover actions. */}
          {!session.transient && (
            <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
              {canOfferBeside && beside && (
                <button
                  type="button"
                  className="navigator-session-action"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (!beside.blockedReason) beside.openBeside(session);
                  }}
                  title={beside.blockedReason ?? t("sidebar.openBeside")}
                  aria-label={t("sidebar.openBeside")}
                  aria-disabled={beside.blockedReason ? true : undefined}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center",
                    width: 26, height: 26, padding: 0,
                    background: "transparent", border: "none",
                    borderRadius: "var(--radius-control)", color: "var(--text-muted)",
                    cursor: beside.blockedReason ? "not-allowed" : "pointer", flexShrink: 0,
                    opacity: hovered ? (beside.blockedReason ? 0.45 : 1) : 0,
                    pointerEvents: hovered ? "auto" : "none",
                    transition: "opacity 0.12s, background 0.12s, color 0.12s",
                  }}
                  onFocus={() => setHovered(true)}
                >
                  <WorkbenchIcon name="columns-2" size={13} />
                </button>
              )}
              <button
                className="navigator-session-action"
                onClick={(e) => {
                  e.stopPropagation();
                  onTogglePin?.();
                }}
                title={isPinned ? t("sidebar.unpin") : t("sidebar.pin")}
                aria-label={isPinned ? t("sidebar.unpin") : t("sidebar.pin")}
                aria-pressed={isPinned}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center",
                  width: 26, height: 26, padding: 0,
                  background: isPinned ? "var(--bg-selected)" : "transparent",
                  border: "none",
                  borderRadius: "var(--radius-control)",
                  color: isPinned ? "var(--accent)" : "var(--text-muted)",
                  cursor: "pointer", flexShrink: 0,
                  opacity: hovered || isPinned ? 1 : 0,
                  pointerEvents: hovered || isPinned ? "auto" : "none",
                  transition: "opacity 0.12s, background 0.12s, color 0.12s",
                }}
                onFocus={() => setHovered(true)}
              >
                <PinIcon filled={isPinned} />
              </button>
              <button
                className="navigator-session-action"
                onClick={startRename}
                title={t("sidebar.rename")}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center",
                  width: 26, height: 26, padding: 0,
                  background: "transparent", border: "none",
                  borderRadius: "var(--radius-control)", color: "var(--text-muted)",
                  cursor: "pointer", flexShrink: 0,
                  opacity: hovered ? 1 : 0,
                  pointerEvents: hovered ? "auto" : "none",
                  transition: "opacity 0.12s, background 0.12s, color 0.12s, border-color 0.12s",
                }}
                onFocus={() => setHovered(true)}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "var(--bg-selected)";
                  e.currentTarget.style.color = "var(--accent)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "transparent";
                  e.currentTarget.style.color = "var(--text-muted)";
                }}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z" />
                </svg>
              </button>
              <button
                className="navigator-session-action"
                onClick={performArchive}
                title={t("sidebar.archive")}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center",
                  width: 26, height: 26, padding: 0,
                  background: "transparent", border: "none",
                  borderRadius: "var(--radius-control)", color: "var(--text-muted)",
                  cursor: "pointer", flexShrink: 0,
                  transition: "background 0.12s, color 0.12s, border-color 0.12s",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "var(--bg-selected)";
                  e.currentTarget.style.color = "var(--accent)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "transparent";
                  e.currentTarget.style.color = "var(--text-muted)";
                }}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="4" width="18" height="4" rx="1" />
                  <path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8" />
                  <path d="M10 12h4" />
                </svg>
              </button>
              <button
                className="navigator-session-action"
                onClick={handleDeleteClick}
                title={t("sidebar.deleteWithShiftClick")}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center",
                  width: 26, height: 26, padding: 0,
                  background: "transparent", border: "none",
                  borderRadius: "var(--radius-control)", color: "var(--text-muted)",
                  cursor: "pointer", flexShrink: 0,
                  opacity: hovered ? 1 : 0,
                  pointerEvents: hovered ? "auto" : "none",
                  transition: "opacity 0.12s, background 0.12s, color 0.12s, border-color 0.12s",
                }}
                onFocus={() => setHovered(true)}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "var(--danger-soft)";
                  e.currentTarget.style.color = "var(--danger)";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "transparent";
                  e.currentTarget.style.color = "var(--text-muted)";
                }}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="3 6 5 6 21 6" />
                  <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                  <path d="M10 11v6M14 11v6" />
                  <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" />
                </svg>
              </button>
            </div>
          )}
        </>
      )}
      {rowMenu && (
        <SessionRowMenu label={t("sidebar.rowMenu")} x={rowMenu.x} y={rowMenu.y} items={rowMenuItems} onClose={closeRowMenu} />
      )}
    </div>
  );
}
