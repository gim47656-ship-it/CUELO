"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { ActionButton, Tabs } from "@seed-design/react";
import type { UsageSnapshotController } from "@/hooks/useUsageSnapshot";
import { useI18n } from "@/hooks/useI18n";
import { useWorkspaceRead } from "@/hooks/useWorkspaceRead";
import { createSessionAccountPoller, loadModelStats, type ModelStatsSnapshot, type SessionAccountPoller, type SessionAccountState } from "@/lib/hanse-resource-client";
import { useCredentialActions } from "./resource-panel/useCredentialActions";
import type { PanelState } from "./resource-panel/types";
import { classNames, noticeClass } from "./resource-panel/styles";
import { dayLabel } from "./resource-panel/format";
import { UsageView } from "./resource-panel/UsageView";
import { ApiCreditsView } from "./resource-panel/ApiCredits";
import { ModelsView } from "./resource-panel/ModelsView";
import { AccountModelsView } from "./resource-panel/AccountModelsView";

export { ResetConfirmation, focusResetTrigger } from "./resource-panel/ResetConfirmation";
export { UsageAccount } from "./resource-panel/UsageAccount";
export { UsageView } from "./resource-panel/UsageView";
export { ApiCreditsCards, ApiCreditsView } from "./resource-panel/ApiCredits";
export { ModelsView } from "./resource-panel/ModelsView";
export { AccountModelsView } from "./resource-panel/AccountModelsView";

export type ResourceTab = "accounts" | "usage" | "models";

export interface ResourcePanelProps {
  open: boolean;
  sessionId: string | null;
  activeTab: ResourceTab;
  onTabChange: (tab: ResourceTab) => void;
  /** The app's single usage subscription; this panel reads it instead of starting its own. */
  usage: UsageSnapshotController;
  className?: string;
}

async function readProviderConnections(signal: AbortSignal) {
  const response = await fetch("/api/auth/all-providers?view=connections", { signal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { connections } = await response.json() as { connections?: Record<string, boolean> };
  if (!connections || typeof connections !== "object" || Array.isArray(connections)
    || Object.values(connections).some(value => typeof value !== "boolean")) {
    throw new Error("Invalid provider connections");
  }
  return new Map(Object.entries(connections));
}

export function ResourcePanel({
  open,
  sessionId,
  activeTab,
  onTabChange,
  usage,
  className,
}: ResourcePanelProps) {
  const { t } = useI18n();
  const headingId = useId();
  const usageState = usage.state;
  const usageLoading = usage.loading;
  const [modelsState, setModelsState] = useState<PanelState<ModelStatsSnapshot>>({ status: "idle", data: null, error: null });
  const [accountState, setAccountState] = useState<SessionAccountState | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const connections = useWorkspaceRead(readProviderConnections, open && activeTab === "accounts", usageState.data);
  // 계정 한도 탭의 새로고침이 API 크레딧도 다시 읽게 한다(0은 첫 조회, 그 뒤는 refresh=1).
  const [creditsRefreshToken, setCreditsRefreshToken] = useState(0);
  const modelsStateRef = useRef(modelsState);
  const accountPollerRef = useRef<SessionAccountPoller | null>(null);
  const modelsControllerRef = useRef<AbortController | null>(null);

  modelsStateRef.current = modelsState;

  useEffect(() => {
    setAccountState(null);
    if (!open || activeTab !== "usage" || !sessionId) return;
    const poller = createSessionAccountPoller({
      onClear() {
        setAccountState(null);
      },
      onResult(result) {
        setAccountState(result.status === "fresh" ? result.data : null);
      },
    });
    accountPollerRef.current = poller;
    poller.setSessionId(sessionId);
    return () => {
      poller.stop();
      if (accountPollerRef.current === poller) accountPollerRef.current = null;
    };
  }, [activeTab, open, sessionId]);

  const requestModels = useCallback(async (refresh: boolean) => {
    modelsControllerRef.current?.abort();
    const controller = new AbortController();
    modelsControllerRef.current = controller;
    setModelsLoading(true);
    const result = await loadModelStats({
      refresh,
      previous: modelsStateRef.current.data,
      signal: controller.signal,
    });
    if (modelsControllerRef.current !== controller || controller.signal.aborted) return;
    setModelsState(result);
    setModelsLoading(false);
  }, []);

  useEffect(() => {
    if (open && activeTab === "models" && (modelsStateRef.current.status === "idle" || modelsStateRef.current.status === "error")) {
      void requestModels(false);
    }
  }, [activeTab, open, requestModels]);

  useEffect(() => () => {
    modelsControllerRef.current?.abort();
  }, []);

  const { pendingActions, feedbackByCredential, toggleCredential, resetCredential } = useCredentialActions(usage, t);

  const refreshActiveTab = useCallback(() => {
    if (activeTab === "models") void requestModels(true);
    else {
      void usage.refresh();
      setCreditsRefreshToken((value) => value + 1);
    }
  }, [activeTab, requestModels, usage]);

  if (!open) return null;

  const generatedAt = activeTab === "models" ? modelsState.data?.generatedAt : usageState.data?.generatedAt;
  const range = activeTab === "models" ? modelsState.data?.range : undefined;
  const timestampLabel = range?.from && range.to
    ? `${dayLabel(range.from)}~${dayLabel(range.to)}`
    : generatedAt ? new Date(generatedAt).toLocaleTimeString() : "";
  const busy = activeTab === "models" ? modelsLoading : activeTab === "usage" && usageLoading;
  const refreshLabel = busy ? (activeTab === "models" ? "집계 중…" : "불러오는 중…") : "새로고침";
  const refreshToolbar = (
    <div className="resource-usage-toolbar">
      <span className="min-w-0 flex-1 truncate font-mono text-[11px] tabular-nums text-text-dim">{timestampLabel}</span>
      {/* Native disabled drops keyboard focus during a slow refresh. */}
      <ActionButton type="button" variant="neutralWeak" size="xsmall" loading={busy}
        aria-disabled={busy} onClick={busy ? undefined : refreshActiveTab}>
        {refreshLabel}
      </ActionButton>
    </div>
  );

  return (
    <section
      className={classNames(
        "resource-panel flex min-h-0 w-full flex-col overflow-hidden bg-bg-panel text-text",
        className,
      )}
      aria-labelledby={headingId}
      aria-busy={busy}
    >
      <h1 id={headingId} className="sr-only">계정과 모델</h1>
      <Tabs.Root
        lazyMount
        className="resource-view-tabs"
        size="small"
        contentLayout="fill"
        triggerLayout="fill"
        value={activeTab}
        onValueChange={(value) => onTabChange(value as ResourceTab)}
      >
        <Tabs.List aria-label="계정과 사용량 보기">
          <Tabs.Trigger value="accounts">계정별 모델</Tabs.Trigger>
          <Tabs.Trigger value="usage">계정 한도</Tabs.Trigger>
          <Tabs.Trigger value="models">모델 통계</Tabs.Trigger>
          <Tabs.Indicator />
        </Tabs.List>
        <Tabs.Content value="accounts" className="resource-view-content">
          {connections.lastError && (
            <div role="status" className={classNames(noticeClass, "text-text-muted")}>
              {connections.data ? "연결 상태를 갱신하지 못해 마지막 확인 결과를 표시합니다." : "계정 연결 상태를 확인하지 못했습니다."}
            </div>
          )}
          <AccountModelsView reports={usageState.data?.reports} providerConnections={connections.data} />
        </Tabs.Content>
        <Tabs.Content value="usage" className="resource-view-content">
          {refreshToolbar}
          <h2 className="resource-group-heading">계정 한도</h2>
          <UsageView
            state={usageState}
            loading={usageLoading}
            accountState={accountState?.sessionId === sessionId ? accountState : null}
            pendingActions={pendingActions}
            feedbackByCredential={feedbackByCredential}
            onToggle={(report) => { void toggleCredential(report); }}
            onReset={resetCredential}
            t={t}
          />
          <ApiCreditsView refreshToken={creditsRefreshToken} />
        </Tabs.Content>
        <Tabs.Content value="models" className="resource-view-content">
          {refreshToolbar}
          <ModelsView state={modelsState} loading={modelsLoading} />
        </Tabs.Content>
      </Tabs.Root>
    </section>
  );
}

