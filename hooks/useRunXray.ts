"use client";

import { useEffect, useMemo, useState } from "react";
import { createHanseEfficiencyClient, type HanseEfficiencyClient } from "@/lib/hanse-efficiency-client";
import {
  EXPERIMENT_DEFAULT_SESSIONS,
  RUN_LIST_DEFAULT_LIMIT,
  type ExperimentScope,
  type ExperimentView,
  type RunListResponse,
  type RunSummary,
} from "@/lib/run-xray-types";
import type { WorkspaceEfficiencyTab } from "@/lib/workspace-layout";

type Filters = ExperimentView & { folder: string | null; scope: ExperimentScope };
type Read<T, R> = (signal: AbortSignal, refresh: R) => Promise<T>;

function readError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason));
}

// Keep a successful response on a refresh, but never use it for a different session, selection or filter.
export function useRunRead<T, R>(read: Read<T, R> | null, active: boolean, refresh: R) {
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => active && read ? { read, refresh, attempt } : null, [active, read, refresh, attempt]);
  const [result, setResult] = useState<{
    request: NonNullable<typeof request>;
    data: T | null;
    error: Error | null;
  }>();

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const { signal } = controller;
    void request.read(signal, request.refresh).then(data => {
      if (!signal.aborted) setResult({ request, data, error: null });
    }, reason => {
      if (signal.aborted) return;
      setResult(previous => ({
        request,
        data: previous?.request.read === request.read ? previous.data : null,
        error: readError(reason),
      }));
    });
    return () => controller.abort();
  }, [request]);

  return {
    loading: request !== null && result?.request !== request,
    error: result?.request === request ? result.error : null,
    data: result?.request.read === read ? result.data : null,
    previous: result?.data,
    retry: () => setAttempt(value => value + 1),
  };
}

interface RunPages {
  first: RunListResponse | null;
  runs: RunSummary[];
  before?: string;
  error?: Error;
}

function useRunPages(client: HanseEfficiencyClient, first: RunListResponse | null, active: boolean) {
  const [pages, setPages] = useState<RunPages>({ first, runs: first?.runs ?? [] });
  if (first !== pages.first) {
    // Reuse older pages only when the refreshed page still meets them in the same session.
    const newest = first?.runs ?? [];
    const anchor = newest.at(-1);
    const i = anchor ? pages.runs.findIndex(run => run.runId === anchor.runId && run.index === anchor.index) : -1;
    setPages({ first, runs: i < 0 ? newest : newest.concat(pages.runs.slice(i + 1)) });
  }
  const { runs, before, error } = pages;
  useEffect(() => {
    if (!active || !first || !before) return;
    const controller = new AbortController();
    void client.listRuns(first.sessionId, RUN_LIST_DEFAULT_LIMIT, controller.signal, before).then(page => {
      if (controller.signal.aborted) return;
      setPages(current => ({ first, runs: current.runs.concat(page.runs) }));
    }, reason => {
      if (controller.signal.aborted) return;
      setPages(current => ({ first, runs: current.runs, error: readError(reason) }));
    });
    return () => controller.abort();
  }, [active, before, client, first]);
  const last = runs.at(-1);
  return {
    runs, error, loading: Boolean(before),
    remaining: last ? last.index - 1 : 0,
    load: () => {
      if (last && last.index > 1 && !before) setPages({ first, runs, before: last.entryId });
    },
  };
}

export interface UseRunXrayOptions {
  sessionId: string | null;
  /** 패널 실제 표시 여부. 보이지 않으면 요청하지 않는다. */
  visible: boolean;
  activeTab: WorkspaceEfficiencyTab;
  client?: HanseEfficiencyClient;
}

/** Read only the visible tab. A manual refresh includes its selected run, without polling. */
export function useRunXray({ sessionId, visible, activeTab, client: override }: UseRunXrayOptions) {
  const [client] = useState(() => override ?? createHanseEfficiencyClient());
  const [refresh, setRefresh] = useState(0);
  const [selectedRunId, selectRun] = useState<string | null>(null);
  const [filters, setFilters] = useState<Filters>({ folder: null, scope: "all", groupBy: "config", harness: null });

  const showRuns = visible && activeTab === "governor";
  const loadList = useMemo(() => sessionId ? (signal: AbortSignal) =>
    client.listRuns(sessionId, RUN_LIST_DEFAULT_LIMIT, signal) : null, [client, sessionId]);
  const list = useRunRead(loadList, showRuns, refresh);
  const older = useRunPages(client, list.data, showRuns && !list.loading);
  const runs = older.runs;
  // A different session or a run that fell out of the latest page must also lose its detail.
  if (selectedRunId && !runs.some(run => run.runId === selectedRunId)) selectRun(null);
  const loadDetail = useMemo(() => selectedRunId ? (signal: AbortSignal) =>
    client.getRun(selectedRunId, signal) : null, [client, selectedRunId]);
  // Only the list endpoint syncs stats.db. A concurrent detail read can return the previous totals.
  const detail = useRunRead(loadDetail, showRuns && !list.loading, refresh);

  const loadExperiments = useMemo(() => (signal: AbortSignal) =>
    client.listExperiments(filters.folder, EXPERIMENT_DEFAULT_SESSIONS, filters.scope, signal, filters),
    [client, filters]);
  const experiments = useRunRead(loadExperiments, visible && activeTab === "lab", refresh);

  return {
    list, runs, older, detail, selectedRunId, selectRun, experiments, filters,
    changeFilters: (patch: Partial<Filters>) => setFilters(current => ({ ...current, ...patch })),
    refresh: () => setRefresh(value => value + 1),
  };
}
