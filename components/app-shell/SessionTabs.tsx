import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import {
  closeSessionTab,
  openSessionTab,
  removeSessionTabs,
  syncSessionTabs,
  updateOpenSessionTabs,
  useOpenSessionTabs,
  type OpenSessionTab,
} from "@/lib/open-session-tabs";
import type { SessionInfo } from "@/lib/types";
import { sessionDisplayTitle } from "../session-sidebar/session-menu";
import type { SessionBesideControls } from "../workspace/session-beside";
import { SessionRowMenu, type SessionRowMenuItem } from "../workspace/SessionRowMenu";
import { WorkbenchIcon } from "../workspace/WorkbenchIcon";
import type { Translate } from "./types";

/**
 * Keeps the open-session tabs in step with the shell: whatever selects a session (list, palette, URL,
 * fork, a new session once it has an id) or lays it beside opens its tab; the session list drops tabs
 * of sessions that are gone. Closing a tab only forgets it; closing the selected one shows its
 * neighbour, or the new-session screen in its project when none is left.
 */
export function useSessionTabs({
  selectedSession,
  besideSession,
  runningIds,
  fullSessions,
  censusComplete,
  selectSession,
  newSession,
}: {
  selectedSession: SessionInfo | null;
  besideSession: SessionInfo | null;
  runningIds: ReadonlySet<string>;
  fullSessions: readonly SessionInfo[];
  censusComplete: boolean;
  selectSession: (session: SessionInfo) => void;
  newSession: (cwd: string) => void;
}) {
  const tabs = useOpenSessionTabs();
  const selectedId = selectedSession?.id ?? null;
  const besideId = besideSession?.id ?? null;
  const keep = useMemo(() => {
    const ids = new Set(runningIds);
    if (selectedId) ids.add(selectedId);
    if (besideId) ids.add(besideId);
    return ids;
  }, [besideId, runningIds, selectedId]);
  const keepRef = useRef(keep);
  useEffect(() => {
    keepRef.current = keep;
  }, [keep]);

  useEffect(() => {
    if (!selectedSession || selectedSession.transient) return;
    updateOpenSessionTabs((current) => openSessionTab(current, selectedSession, Date.now(), keepRef.current));
  }, [selectedSession]);
  useEffect(() => {
    if (!besideSession || besideSession.transient) return;
    updateOpenSessionTabs((current) => (
      current.some((tab) => tab.session.id === besideSession.id)
        ? current
        : openSessionTab(current, besideSession, Date.now(), keepRef.current)
    ));
  }, [besideSession]);
  useEffect(() => {
    updateOpenSessionTabs((current) => syncSessionTabs(current, fullSessions, censusComplete, keepRef.current));
  }, [censusComplete, fullSessions]);

  const forgetSession = useCallback((id: string) => {
    updateOpenSessionTabs((current) => removeSessionTabs(current, new Set([id])));
  }, []);

  const closeTab = useCallback((id: string) => {
    const closing = tabs.find((tab) => tab.session.id === id);
    const { tabs: rest, neighbour } = closeSessionTab(tabs, id);
    updateOpenSessionTabs(() => rest);
    if (!closing || id !== selectedId) return;
    if (neighbour) selectSession(neighbour);
    else newSession(closing.session.cwd);
  }, [newSession, selectSession, selectedId, tabs]);

  return { tabs, closeTab, forgetSession };
}

/**
 * Sessions opened in this browser tab, above the conversation header. A tab only selects or forgets
 * its session: closing never stops or deletes it. The pane being typed in is the selected tab.
 * Arrow keys move between tabs, Enter or Space selects, Delete closes, Shift+F10 opens the tab menu.
 */
export function SessionTabs({
  tabs,
  selectedId,
  besideId,
  runningIds,
  waitingIds,
  unreadIds,
  beside,
  translate,
  onSelect,
  onClose,
  onNew,
}: {
  tabs: readonly OpenSessionTab[];
  selectedId: string | null;
  besideId: string | null;
  runningIds: ReadonlySet<string>;
  waitingIds: ReadonlySet<string>;
  unreadIds: ReadonlySet<string>;
  /** The sidebar's 옆 창 rule: null while the layout cannot show two panes. */
  beside: SessionBesideControls | null;
  translate: Translate;
  onSelect: (session: SessionInfo) => void;
  onClose: (id: string) => void;
  onNew: (() => void) | null;
}) {
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const [menu, setMenu] = useState<{ session: SessionInfo; x: number; y: number } | null>(null);
  const menuAnchorRef = useRef<HTMLButtonElement | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const focusIndex = Math.max(0, tabs.findIndex((tab) => tab.session.id === selectedId));

  const openMenu = (session: SessionInfo, anchor: HTMLButtonElement, x?: number, y?: number) => {
    const rect = anchor.getBoundingClientRect();
    menuAnchorRef.current = tabRefs.current.get(session.id) ?? anchor;
    setMenu({ session, x: x ?? rect.left, y: y ?? rect.bottom });
  };

  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number, session: SessionInfo) => {
    const move = (to: number) => {
      event.preventDefault();
      const target = tabs[(to + tabs.length) % tabs.length];
      if (target) tabRefs.current.get(target.session.id)?.focus();
    };
    if (event.key === "ArrowRight") move(index + 1);
    else if (event.key === "ArrowLeft") move(index - 1);
    else if (event.key === "Home") move(0);
    else if (event.key === "End") move(tabs.length - 1);
    else if (event.key === "Delete") {
      event.preventDefault();
      const neighbour = tabs[index + 1] ?? tabs[index - 1];
      onClose(session.id);
      if (neighbour) window.requestAnimationFrame(() => tabRefs.current.get(neighbour.session.id)?.focus());
    } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      openMenu(session, event.currentTarget);
    }
  };

  const menuItems: SessionRowMenuItem[] = menu ? [
    ...(beside && !menu.session.transient && menu.session.id !== selectedId && menu.session.id !== beside.besideSessionId
      ? [{
        id: "beside",
        label: translate("sessionMenu.openBeside"),
        disabledReason: beside.blockedReason,
        onSelect: () => beside.openBeside(menu.session),
      }]
      : []),
    { id: "close", label: translate("sessionTabs.close"), onSelect: () => onClose(menu.session.id) },
  ] : [];

  // One open session needs no switcher.
  if (tabs.length < 2) return null;

  return (
    <div className="session-tabs">
      <div className="session-tabs-list" role="tablist" aria-label={translate("sessionTabs.label")}>
        {tabs.map(({ session }, index) => {
          const title = sessionDisplayTitle(session);
          const selected = session.id === selectedId;
          return (
            <div
              key={session.id}
              role="presentation"
              className="session-tab"
              data-selected={selected ? "true" : undefined}
              data-beside={session.id === besideId ? "true" : undefined}
            >
              <button
                ref={(node) => {
                  if (node) tabRefs.current.set(session.id, node);
                  else tabRefs.current.delete(session.id);
                }}
                type="button"
                role="tab"
                className="session-tab-select"
                aria-selected={selected}
                aria-keyshortcuts="Delete Shift+F10"
                tabIndex={index === focusIndex ? 0 : -1}
                title={title}
                onClick={() => onSelect(session)}
                onAuxClick={(event: MouseEvent<HTMLButtonElement>) => {
                  if (event.button !== 1) return;
                  event.preventDefault();
                  onClose(session.id);
                }}
                onMouseDown={(event) => { if (event.button === 1) event.preventDefault(); }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  openMenu(session, event.currentTarget, event.clientX, event.clientY);
                }}
                onKeyDown={(event) => onTabKeyDown(event, index, session)}
              >
                <span className="session-tab-title">{title}</span>
                <SessionTabIndicator
                  translate={translate}
                  waiting={waitingIds.has(session.id)}
                  running={runningIds.has(session.id)}
                  unread={unreadIds.has(session.id)}
                />
              </button>
              {/* Pointer shortcut for Delete on the tab; the keyboard path is the tab itself. */}
              <button
                type="button"
                className="session-tab-close"
                tabIndex={-1}
                aria-hidden="true"
                title={translate("sessionTabs.close")}
                onClick={() => onClose(session.id)}
              >
                <WorkbenchIcon name="x" />
              </button>
            </div>
          );
        })}
      </div>
      {onNew ? (
        <button type="button" className="session-tabs-new" title={translate("sessionTabs.new")} aria-label={translate("sessionTabs.new")} onClick={onNew}>
          {/* Lucide "plus" (same set as WorkbenchIcon). */}
          <svg className="workbench-icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M5 12h14" /><path d="M12 5v14" />
          </svg>
        </button>
      ) : null}
      {menu && (
        <SessionRowMenu
          label={translate("sessionTabs.menu")}
          x={menu.x}
          y={menu.y}
          items={menuItems}
          onClose={closeMenu}
          anchorRef={menuAnchorRef}
        />
      )}
    </div>
  );
}

/** The sidebar row's marks: waiting for an answer, running, or new activity since last seen. */
function SessionTabIndicator({ translate, waiting, running, unread }: { translate: Translate; waiting: boolean; running: boolean; unread: boolean }) {
  if (waiting) {
    return (
      <span className="session-tab-mark" role="img" aria-label={translate("sidebar.waitingForAnswer")} title={translate("sidebar.waitingForAnswerHint")}>
        <span className="workbench-lamp" data-kind="input" aria-hidden="true" />
      </span>
    );
  }
  if (running) {
    return (
      <span className="session-tab-mark session-running-indicator" role="img" aria-label={translate("sidebar.agentRunning")} title={translate("sidebar.agentRunning")}>
        <span className="workbench-lamp" aria-hidden="true" />
      </span>
    );
  }
  if (unread) {
    return <span className="session-tab-mark session-tab-unread" role="img" aria-label={translate("sidebar.newSessionActivity")} title={translate("sidebar.newActivity")} />;
  }
  return null;
}
