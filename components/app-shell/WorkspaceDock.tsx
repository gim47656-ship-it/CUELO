"use client";
import { Surface, dom, widget } from "@/components/workbench";

import { useLayoutEffect, useRef } from "react";
import { DOCK_SHORTCUTS, type DockActions } from "@/hooks/useKeyboardShortcuts";
import type { SessionInfo } from "@/lib/types";
import type { OpenFileHandler } from "@/lib/file-links";
import { ProcessLogPanel } from "../workspace/ProcessLogPanel";
import { useProcessLog, type ProcessLogStore } from "../chat-window/process-log-store";
import { WorkbenchIcon } from "../workspace/WorkbenchIcon";
import type { Translate } from "./types";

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
    <Surface name="dock" facts={[logOpen]} bindings={{
      shortcuts: () => DOCK_SHORTCUTS.map(({ action, key }) => {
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
      }),
      workspaceDockOutput: () => dom<"div">({ ref: panel }),
      processLogPanel: () => widget(ProcessLogPanel, { key: log?.sessionId, title: logTitle, data: log, onOpenFile }),
    }} />
  );
}
