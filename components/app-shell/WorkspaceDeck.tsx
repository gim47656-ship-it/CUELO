"use client";

import type { ReactNode, RefObject } from "react";
import type { MakerSelection } from "../answer-status/AnswerStatusContext";
import { AuxiliaryDeck, type AuxiliaryDeckView } from "../workspace/AuxiliaryDeck";
import { EfficiencyPanel } from "../workspace/EfficiencyPanel";
import { MemoryTraceView } from "../workspace/MemoryTraceView";
import { PluginLabPanel, type LabWidgetReport } from "../workspace/PluginLabPanel";
import { ProcessLogPanel, type ProcessLogData } from "../workspace/ProcessLogPanel";
import { ResourcePanel, type ResourceTab } from "../workspace/ResourcePanel";
import { SessionInfoPanel, type ChatSessionReadout } from "../workspace/SessionInfoPanel";
import { SideChatPanel } from "../workspace/SideChatPanel";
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
  processLog,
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
  sessionReadout,
  subagentCap,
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
  processLog: ProcessLogData | null;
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
  sessionReadout: ChatSessionReadout | null;
  subagentCap: number | null;
}) {
  const nativeResourcePanel = (
    <ResourcePanel
      open={workspaceLayout.activeView === "resource"}
      sessionId={selectedSession?.id ?? null}
      activeTab={resourceTab}
      onTabChange={setResourceTab}
      usage={usage}
    />
  );
  const resourcePanelContent = resourcePanel ?? nativeResourcePanel;
  const efficiencyPanelContent = (
    <EfficiencyPanel
      open={workspaceLayout.activeView === "efficiency"}
      sessionId={selectedSession?.id ?? null}
      activeTab={efficiencyTab}
      onTabChange={setEfficiencyTab}
    />
  );
  const pluginsSlot = (
    <PluginLabPanel
      title={viewLabels.plugins}
      visible={workspaceLayout.activeView === "plugins"}
      sessionId={selectedSession?.id ?? null}
      labWidgets={labWidgets}
      onInsertDraft={showChat ? insertIntoComposer : undefined}
    />
  );
  const memorySlot = (
    <MemoryTraceView
      title={viewLabels.memory}
      visible={workspaceLayout.activeView === "memory"}
      sessionId={selectedSession?.id ?? null}
    />
  );
  const infoCwd = selectedSession?.cwd ?? effectiveNewSessionCwd;
  const infoSlot = (
    <SessionInfoPanel
      title={inspectorViewLabels.info}
      project={infoCwd ? { cwd: infoCwd, projectRoot: selectedSession?.projectRoot } : null}
      readout={sessionReadout}
      liveSubagents={subagents}
      subagentCap={subagentCap}
      stats={sessionStats}
      startedAt={selectedSession?.created || null}
    />
  );
  const processLogSlot = (
    <ProcessLogPanel
      title={viewLabels.process}
      data={processLog}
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
    <SideChatPanel
      title={viewLabels.sidechat}
      sessionId={selectedSession?.id ?? null}
      sessionPath={selectedSessionPath}
      sessionName={selectedSession?.name}
      historyStore={sideChatStore}
      flights={sideChatFlights}
      sessionCensus={sideChatSessionCensus}
      visible={workspaceLayout.activeView === "sidechat"}
    />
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
      sessionName={selectedSession?.name}
      sessionCwd={selectedSession?.cwd ?? effectiveNewSessionCwd ?? undefined}
      liveSubagents={subagents}
      processSlot={processLogSlot}
      fileSlot={fileViewerSlot}
      sideChatSlot={sideChatSlot}
      resourceSlot={resourcePanelContent}
      efficiencySlot={efficiencyPanelContent}
      pluginsSlot={pluginsSlot}
      memorySlot={memorySlot}
      infoSlot={infoSlot}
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
