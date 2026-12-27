"use client";
import { surface, widget } from "@/components/workbench";

import type { ReactNode, RefObject } from "react";
import type { MakerSelection } from "../answer-status/AnswerStatusContext";
import { AuxiliaryDeck, type AuxiliaryDeckView } from "../workspace/AuxiliaryDeck";
import type { LabWidgetReport } from "../workspace/PluginLabPanel";
import { ProcessLogPanel, type ProcessLogPanelProps } from "../workspace/ProcessLogPanel";
import { useProcessLog, type ProcessLogStore } from "../chat-window/process-log-store";
import type { ResourceTab } from "../workspace/ResourcePanel";
import type { useUsageSnapshot } from "@/hooks/useUsageSnapshot";
import type { OpenFileHandler } from "@/lib/file-links";
import {
  resolveSidePanelSessionPath,
  type createSideChatFlightRegistry,
  type createSideChatHistoryStore,
  type SideChatSessionCensus,
} from "@/lib/hanse-sidechat-client";
import type { SessionStatsInfo } from "@/lib/omp-types";
import type { SessionInfo, SubagentSnapshot } from "@/lib/types";
import type { getDeckPresentation, WorkspaceEfficiencyTab, WorkspaceLayoutState, WorkspaceViewId } from "@/lib/workspace-layout";
import type { FileTabState } from "./file-tabs";
import type { InspectorSizing } from "./inspector-sizing";
import type { SetState, Translate } from "./types";
import { lazyView, OnceVisited } from "./lazy-view";

const SideChatPanel = lazyView(async () => (await import("../workspace/SideChatPanel")).SideChatPanel);
const ResourcePanel = lazyView(async () => (await import("../workspace/ResourcePanel")).ResourcePanel);
const EfficiencyPanel = lazyView(async () => (await import("../workspace/EfficiencyPanel")).EfficiencyPanel);
const MemoryTraceView = lazyView(async () => (await import("../workspace/MemoryTraceView")).MemoryTraceView);
const PluginLabPanel = lazyView(async () => (await import("../workspace/PluginLabPanel")).PluginLabPanel);

/** Reads the streamed work log itself, so a live update re-renders this panel and not the deck around it. */
function LiveProcessLogPanel({ store, sessionId, ...props }: Omit<ProcessLogPanelProps, "data"> & { store: ProcessLogStore; sessionId: string | null }) {
  return <ProcessLogPanel {...props} data={useProcessLog(store, sessionId)} />;
}

/** The native inspector deck: every panel view's slot, wired to the shell's session and panel state. */
export function WorkspaceDeck({
  workspaceLayout,
  selectedSession,
  resourceTab,
  setResourceTab,
  usage,
  resourcePanel,
  efficiencyTab,
  setEfficiencyTab,
  viewLabels,
  labWidgets,
  showChat,
  insertIntoComposer,
  processLogStore,
  logBelow,
  handleOpenLinkedFile,
  processFocusRequest,
  sessionStats,
  sideChatStore,
  sideChatFlights,
  sideChatSessionCensus,
  setTurnSlot,
  translate,
  inspectorView,
  selectInspectorView,
  inspectorViewLabels,
  effectiveNewSessionCwd,
  subagents,
  fileViewerSlot,
  closeInspector,
  inspectorPinned,
  requestComposerFocus,
  deckExpand,
  inspectorReadoutVisible,
  deckPresentation,
  inspectorReadoutRef,
  formatInspectorWidth,
  inspectorResizer,
  selectedMaker,
  setSelectedMaker,
  returnToDispatch,
  activeFileTab,
}: {
  workspaceLayout: WorkspaceLayoutState;
  selectedSession: SessionInfo | null;
  resourceTab: ResourceTab;
  setResourceTab: SetState<ResourceTab>;
  usage: ReturnType<typeof useUsageSnapshot>;
  resourcePanel: ReactNode;
  efficiencyTab: WorkspaceEfficiencyTab;
  setEfficiencyTab: SetState<WorkspaceEfficiencyTab>;
  viewLabels: Record<WorkspaceViewId, string>;
  labWidgets: LabWidgetReport;
  showChat: boolean;
  insertIntoComposer: (text: string) => void;
  processLogStore: ProcessLogStore;
  logBelow: boolean;
  handleOpenLinkedFile: OpenFileHandler;
  processFocusRequest: { toolCallId: string; nonce: number } | null;
  sessionStats: SessionStatsInfo | null;
  sideChatStore: ReturnType<typeof createSideChatHistoryStore>;
  sideChatFlights: ReturnType<typeof createSideChatFlightRegistry>;
  sideChatSessionCensus: SideChatSessionCensus;
  setTurnSlot: (node: HTMLDivElement | null) => void;
  translate: Translate;
  inspectorView: AuxiliaryDeckView;
  selectInspectorView: (view: AuxiliaryDeckView) => void;
  inspectorViewLabels: Record<AuxiliaryDeckView, string>;
  effectiveNewSessionCwd: string | null;
  subagents: SubagentSnapshot[];
  fileViewerSlot: ReactNode;
  closeInspector: () => void;
  inspectorPinned: boolean;
  requestComposerFocus: () => void;
  deckExpand: { expanded: boolean; onToggle: () => void } | null;
  inspectorReadoutVisible: boolean;
  deckPresentation: ReturnType<typeof getDeckPresentation>;
  inspectorReadoutRef: RefObject<HTMLSpanElement | null>;
  formatInspectorWidth: (width: number) => string;
  inspectorResizer: InspectorSizing["inspectorResizer"];
  selectedMaker: MakerSelection | null;
  setSelectedMaker: SetState<MakerSelection | null>;
  returnToDispatch: (origin: string) => void;
  activeFileTab: FileTabState["activeFileTab"];
}) {
  const nativeResourcePanel = (
    surface("resource_panel", [], {
      onceVisited: () => widget(OnceVisited, { active: workspaceLayout.activeView === "resource" }),
      resourcePanel: () => widget(ResourcePanel, {
        open: workspaceLayout.activeView === "resource",
        sessionId: selectedSession?.id ?? null,
        activeTab: resourceTab,
        onTabChange: setResourceTab,
        usage,
      }),
    })
  );
  const resourcePanelContent = resourcePanel ?? nativeResourcePanel;
  const efficiencyPanelContent = (
    surface("efficiency_panel", [], {
      onceVisited: () => widget(OnceVisited, { active: workspaceLayout.activeView === "efficiency" }),
      efficiencyPanel: () => widget(EfficiencyPanel, {
        open: workspaceLayout.activeView === "efficiency",
        sessionId: selectedSession?.id ?? null,
        activeTab: efficiencyTab,
        onTabChange: setEfficiencyTab,
      }),
    })
  );
  const pluginsSlot = (
    surface("plugin_panel", [], {
      onceVisited: () => widget(OnceVisited, { active: workspaceLayout.activeView === "plugins" }),
      pluginLabPanel: () => widget(PluginLabPanel, {
        title: viewLabels.plugins,
        visible: workspaceLayout.activeView === "plugins",
        sessionId: selectedSession?.id ?? null,
        labWidgets,
        onInsertDraft: showChat ? insertIntoComposer : undefined,
      }),
    })
  );
  const memorySlot = (
    surface("memory_panel", [], {
      onceVisited: () => widget(OnceVisited, { active: workspaceLayout.activeView === "memory" }),
      memoryTraceView: () => widget(MemoryTraceView, {
        title: viewLabels.memory,
        visible: workspaceLayout.activeView === "memory",
        sessionId: selectedSession?.id ?? null,
      }),
    })
  );
  const processLogSlot = (
    <LiveProcessLogPanel
      key={selectedSession?.id}
      store={processLogStore}
      sessionId={selectedSession?.id ?? null}
      placement={logBelow ? "detached" : inspectorView === "process" ? "active" : "inactive"}
      title={viewLabels.process}
      onOpenFile={handleOpenLinkedFile}
      focusRequest={processFocusRequest}
    />
  );
  const selectedSessionPath = resolveSidePanelSessionPath(selectedSession, sessionStats);
  // The app's one side-chat surface. The store and the flight registry stay
  // at this level so an in-flight /btw request outlives the panel: closing
  // it or moving the deck only unmounts this slot, while the registry keeps
  // the AbortController and the streamed text. A reopened panel resubscribes
  // to the same flight, so progress display, abort, and duplicate-send
  // blocking continue; tab switches keep it mounted (the deck hides inactive
  // tabs in place), so even the live bubble never drops.
  const sideChatSlot = (
    surface("side_chat_panel", [], {
      onceVisited: () => widget(OnceVisited, { active: workspaceLayout.activeView === "sidechat" }),
      sideChatPanel: () => widget(SideChatPanel, {
        title: viewLabels.sidechat,
        sessionId: selectedSession?.id ?? null,
        sessionPath: selectedSessionPath,
        sessionName: selectedSession?.name,
        historyStore: sideChatStore,
        flights: sideChatFlights,
        sessionCensus: sideChatSessionCensus,
        visible: workspaceLayout.activeView === "sidechat",
      }),
    })
  );
  const turnSlotContent = showChat
    ? <div ref={setTurnSlot} className="turn-inspector-slot" />
    : <p className="inspector-empty">{translate("inspector.noTurn")}</p>;
  return (
    <AuxiliaryDeck
      activeView={inspectorView}
      onViewChange={selectInspectorView}
      viewLabels={inspectorViewLabels}
      turnSlot={turnSlotContent}
      sessionId={selectedSession?.id ?? null}
      sessionPath={selectedSessionPath}
      sessionCwd={selectedSession?.cwd ?? effectiveNewSessionCwd ?? undefined}
      liveSubagents={subagents}
      processSlot={processLogSlot}
      fileSlot={fileViewerSlot}
      sideChatSlot={sideChatSlot}
      resourceSlot={resourcePanelContent}
      efficiencySlot={efficiencyPanelContent}
      pluginsSlot={pluginsSlot}
      memorySlot={memorySlot}
      visible
      onClose={closeInspector}
      closeLabel={inspectorPinned ? translate("inspector.hide") : translate("inspector.backToChat")}
      onReturnFocus={requestComposerFocus}
      expand={deckExpand}
      widthReadout={inspectorPinned && inspectorReadoutVisible && !deckPresentation.expanded ? (
        <span ref={inspectorReadoutRef} className="inspector-width-readout" aria-hidden="true">
          {formatInspectorWidth(inspectorResizer.width)}
        </span>
      ) : null}
      selectedMaker={selectedMaker}
      onSelectMaker={setSelectedMaker}
      onReturnToDispatch={returnToDispatch}
      onOpenFile={handleOpenLinkedFile}
      fileOpen={Boolean(activeFileTab?.filePath)}
    />
  );
}
