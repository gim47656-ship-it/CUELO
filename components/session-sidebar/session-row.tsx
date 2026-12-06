"use client";

import { useState, useCallback, type ReactNode } from "react";
import type { SessionInfo } from "@/lib/types";
import { prioritySessionProjectName, prioritySessionTitle } from "@/lib/navigator-modes";
import { useI18n } from "@/hooks/useI18n";
import { SESSION_DRAG_TYPE } from "../workspace/session-beside";
import {
  MutedSessionGlyph,
  SessionDeleteConfirm,
  SessionMenuButton,
  SessionRenameInput,
  SessionRowError,
  useSessionRowControls,
  type SessionRowActions,
} from "./session-menu";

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

/** Menu callbacks a list hands to its rows; the row adds its own selection and open action. */
export type SessionListActions = Omit<SessionRowActions, "isSelected" | "isFavorite" | "onOpen" | "onToggleFavorite">;

export function PrioritySessionRow({
  session,
  selected,
  running,
  waiting,
  unread,
  pinned,
  onSelect,
  onTogglePin,
  actions,
}: {
  session: SessionInfo;
  selected: boolean;
  running: boolean;
  waiting: boolean;
  unread: boolean;
  pinned: boolean;
  onSelect: (session: SessionInfo) => void;
  onTogglePin: (sessionId: string) => void;
  actions: SessionListActions;
}) {
  const title = prioritySessionTitle(session);
  const project = prioritySessionProjectName(session.cwd);
  const controls = useSessionRowControls(session, {
    ...actions,
    isSelected: selected,
    isFavorite: pinned,
    onOpen: () => onSelect(session),
    onToggleFavorite: () => onTogglePin(session.id),
  });

  return (
    <>
      <div
        className={`priority-session-row${selected ? " is-selected" : ""}${running ? " is-running" : ""}${unread ? " is-unread" : ""}${controls.confirmDelete ? " is-confirming" : ""}`}
        onContextMenu={controls.rowEventsEnabled ? controls.handleContextMenu : undefined}
        onKeyDown={controls.rowEventsEnabled ? controls.handleKeyDown : undefined}
        style={{
          display: "flex",
          alignItems: controls.rowEventsEnabled ? "stretch" : "center",
          gap: 4,
          minHeight: 40,
          padding: controls.rowEventsEnabled ? undefined : "0 4px 0 8px",
          borderRadius: "var(--radius-control)",
          background: selected ? "var(--bg-selected)" : "transparent",
          opacity: controls.deleting ? 0.5 : 1,
        }}
      >
        {controls.confirmDelete ? (
          <SessionDeleteConfirm controls={controls} />
        ) : controls.renaming ? (
          <SessionRenameInput controls={controls} />
        ) : (
          <>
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
                {controls.muted && <MutedSessionGlyph label={controls.t("sessionMenu.muted")} />}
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
            <SessionMenuButton controls={controls} />
          </>
        )}
      </div>
      <SessionRowError controls={controls} />
    </>
  );
}


export function SessionTreeItem({
  node,
  selectedSessionId,
  runningSessionIds,
  unreadSessionIds,
  pinnedSessionIds,
  onSelectSession,
  onTogglePinnedSession,
  actions,
  depth,
}: {
  node: SessionTreeNode;
  selectedSessionId: string | null;
  runningSessionIds: ReadonlySet<string>;
  unreadSessionIds: ReadonlySet<string>;
  pinnedSessionIds: ReadonlySet<string>;
  onSelectSession: (s: SessionInfo) => void;
  onTogglePinnedSession: (sessionId: string) => void;
  actions: SessionListActions;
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
          actions={actions}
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
              actions={actions}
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
  isPinned = false,
  onClick,
  onTogglePin,
  actions,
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
  actions: SessionListActions;
  depth?: number;
  hasChildren?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}) {
  const controls = useSessionRowControls(session, {
    ...actions,
    isSelected,
    isFavorite: isPinned,
    onOpen: onClick,
    onToggleFavorite: onTogglePin,
  });
  const { t, title, isBeside, canOfferBeside, confirmDelete, renaming, rowEventsEnabled } = controls;

  // Only the id travels: the drop resolves it against the session list.
  const handleDragStart = useCallback((e: React.DragEvent<HTMLDivElement>) => {
    e.dataTransfer.setData(SESSION_DRAG_TYPE, session.id);
    e.dataTransfer.effectAllowed = "copy";
  }, [session.id]);

  // Fixed height keeps hover and confirmation states from reflowing the list.
  const ITEM_HEIGHT = 40;
  const draggable = canOfferBeside && rowEventsEnabled;

  return (
    <>
      <div
        className={`navigator-session-row${isSelected ? " is-selected" : ""}${isBeside ? " is-beside" : ""}${isRunning ? " is-running" : ""}${isUnread ? " is-unread" : ""}${confirmDelete ? " is-confirming" : ""}`}
        onClick={rowEventsEnabled ? onClick : undefined}
        onContextMenu={rowEventsEnabled ? controls.handleContextMenu : undefined}
        onKeyDown={rowEventsEnabled ? controls.handleKeyDown : undefined}
        draggable={draggable}
        onDragStart={draggable ? handleDragStart : undefined}
        style={{
          height: ITEM_HEIGHT,
          display: "flex",
          alignItems: "center",
          paddingLeft: depth > 0 ? depth * 10 + 8 : 8,
          paddingRight: 4,
          cursor: rowEventsEnabled ? "pointer" : "default",
          background: isSelected ? "var(--bg-selected)" : isBeside ? "var(--bg-hover)" : "transparent",
          transition: "background 0.1s",
          opacity: controls.deleting ? 0.5 : 1,
          gap: 4,
          overflow: "hidden",
        }}
      >
        {confirmDelete ? (
          <SessionDeleteConfirm controls={controls} />
        ) : renaming ? (
          <SessionRenameInput controls={controls} />
        ) : (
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
              {controls.muted && <MutedSessionGlyph label={t("sessionMenu.muted")} />}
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
                type="button"
                onClick={(e) => { e.stopPropagation(); onToggleCollapse?.(); }}
                title={collapsed ? t("sidebar.expandForks") : t("sidebar.collapseForks")}
                aria-label={collapsed ? t("sidebar.expandForks") : t("sidebar.collapseForks")}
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

            <SessionMenuButton controls={controls} />
          </>
        )}
      </div>
      <SessionRowError controls={controls} />
    </>
  );
}
