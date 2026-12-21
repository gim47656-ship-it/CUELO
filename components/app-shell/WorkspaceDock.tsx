"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { DOCK_SHORTCUTS, type DockActions } from "@/hooks/useKeyboardShortcuts";
import type { SessionInfo } from "@/lib/types";
import type { OpenFileHandler } from "@/lib/file-links";
import { ProcessLogPanel } from "../workspace/ProcessLogPanel";
import { useProcessLog, type ProcessLogStore } from "../chat-window/process-log-store";
import { WorkbenchIcon } from "../workspace/WorkbenchIcon";
import type { Translate } from "./types";

/** Only committed selections count. Resolve the previous id against the current list, never a saved transcript. */
export function usePreviousSession(selected: SessionInfo | null, sessions: readonly SessionInfo[]) {
  const id = selected?.id ?? null;
  const [history, setHistory] = useState({ current: id, previous: null as string | null });
  if (history.current !== id) setHistory({ current: id, previous: history.current });
  if (!selected || !history.previous) return;
  const project = selected.projectRoot ?? selected.cwd;
  return sessions.find((row) => row.id === history.previous && (row.projectRoot ?? row.cwd) === project);
}

export function WorkspaceDock({ actions, previous, changesOpen, logOpen, logStore, sessionId, logTitle, onOpenFile, translate }: {
  actions: DockActions;
  previous?: SessionInfo;
  changesOpen: boolean;
  logOpen: boolean;
  logStore: ProcessLogStore;
  sessionId: string | null;
  logTitle: string;
  onOpenFile: OpenFileHandler;
  translate: Translate;
}) {
  const log = useProcessLog(logStore, sessionId);
  const panel = useRef<HTMLDivElement>(null);
  const hasOutput = Boolean(log?.groups.length);
  // Start at the latest command, but leave the reader alone when more output arrives.
  useLayoutEffect(() => {
    const body = panel.current?.querySelector<HTMLElement>(".process-log-body");
    if (body && hasOutput) body.scrollTop = body.scrollHeight;
  }, [logOpen, log?.sessionId, hasOutput]);

  const labels = {
    previous: translate("workspace.previousSession"),
    changes: translate("workspace.changedFiles"),
    log: logTitle,
    composer: translate("workspace.focusInput"),
  };
  const icons = { previous: "repeat", changes: "file-text", log: logOpen ? "chevron-down" : "chevron-up", composer: "message-square" } as const;
  return (
    <div className="workspace-dock">
      <div className="workspace-dock-actions">
        {DOCK_SHORTCUTS.map(({ action, key }) => {
          const shortcut = `Alt+${key}`;
          const target = action === "previous" && previous?.name ? `: ${previous.name}` : "";
          return (
            <button
              type="button"
              key={action}
              disabled={!actions[action]}
              onClick={actions[action]}
              title={`${labels[action]}${target} (${shortcut})`}
              aria-keyshortcuts={shortcut}
              aria-pressed={action === "changes" ? changesOpen : undefined}
              aria-expanded={action === "log" ? logOpen : undefined}
              aria-controls={action === "log" && logOpen ? "workspace-output" : undefined}
            >
              <WorkbenchIcon name={icons[action]} />
              {labels[action]}
              <kbd aria-hidden="true">{shortcut}</kbd>
            </button>
          );
        })}
      </div>
      {logOpen && (
        <div ref={panel} id="workspace-output" className="workspace-dock-output">
          <ProcessLogPanel key={log?.sessionId} title={logTitle} data={log} onOpenFile={onOpenFile} />
        </div>
      )}
    </div>
  );
}
