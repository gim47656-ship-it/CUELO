import { useCallback, useRef, useState } from "react";
import { beginSessionLoad } from "./session-load-guard";
import type { AgentMessage, CompactedWork } from "@/lib/types";
import { sendAgentCommand } from "@/lib/agent-client";
import { getToolNamesForPreset, getPresetFromTools, type ToolEntry } from "@/lib/tool-presets";
import { rememberWorktreeNotice, type SessionWorktreeNotice } from "@/lib/session-worktree/client";
import { SLASH_SOURCES, type ContextUsage, type SlashCommandInfo } from "@/lib/omp-types";
import type { ThinkingCeiling } from "@/lib/thinking-ceiling";
import { mergeSubagentSnapshots } from "@/lib/subagent-snapshots";
import { isLocalCommandEntryId, withLocalCommandOutputs } from "@/lib/transcript-plan";
import type { SessionData, AgentStateResponse, ThinkingLevelOption, SelectedModel, SlashCommandsResponse } from "./types";
import { normalizeQueuedMessages, createClientId } from "./helpers";
import type { SessionStateApi } from "./useSessionState";
import { fetchAgentState, fetchTranscript, preloadSession, rememberSession, type SessionSeed } from "./session-preload";
import { messagesAddedDuringRead, transcriptIncludesEntry } from "./session-snapshot";

function validCommand(row: SlashCommandInfo) {
  if (!row || typeof row.name !== "string" || !row.name.trim() || !SLASH_SOURCES.includes(row.source)) return false;
  if (row.description != null && typeof row.description !== "string") return false;
  return row.aliases == null || (Array.isArray(row.aliases) && row.aliases.every(alias => typeof alias === "string"));
}

export function useSessionLoading(ctx: SessionStateApi) {
  const {
    newSessionCwd, onSessionCreated, isNew, setData, setLoading, setError, setActiveLeafId, setCompactedWork, messagesRef, entryIdsRef,
    setNewSessionDefaultModel, toolPreset, setThinkingLevel, setEffectiveThinkingLevel, setThinkingCeiling,
    contextGenRef, setContextUsage, setSystemPrompt, setCurrentModelOverride, setPendingModel,
    setSlashCommands, statusEventSeqRef, setExtensionStatuses, setExtensionWidgets, setQueuedMessages,
    setSubagents, sessionIdRef, sessionGenRef, setCreatedSessionId, sessionSnapshotEntryIdRef, localCommandOutputsRef, ensuringNewSessionRef,
    pendingNewSessionRequestRef, newSessionPromotedRef, effectiveNewSessionCwdRef, newSessionModelOverrideRef,
    newSessionAccountRef, thinkingLevelOverrideRef, newSessionRunningModelRef, newSessionModelSyncRef,
    liveThinkingSessionRef, thinkingEventSeqRef, thinkingCeilingOverrideRef, pendingCeilingSessionRef,
    modelSwitchPendingRef, liveTranscriptRefreshTailRef, setToolPresetState, todoSeqRef, applyTodoSnapshot,
    updateMessages, updateEntryIds, opts,
  } = ctx;

  const loadSeqRef = useRef(0);
  const stateSeqRef = useRef(0);
  /** Aborted when the view leaves the session, so an unwanted transcript stops downloading. */
  const openAbortRef = useRef<AbortController | null>(null);
  /** The newest transcript read failed; the next proof that the server answers reads it again. */
  const transcriptMissedRef = useRef(false);
  /** Counts branch views put on screen, so a transcript asked for before one does not take the view back. */
  const contextShownRef = useRef(0);

  const loadSession = useCallback(async (sid: string, showLoading = false, includeState = false, prefetchedData?: SessionSeed | null) => {
    if (sessionIdRef.current !== sid) return null;
    let messagesLoaded = false;
    const signal = openAbortRef.current?.signal;
    const load = beginSessionLoad(sessionIdRef, sessionGenRef, sid, loadSeqRef);
    const stateLoad = includeState ? beginSessionLoad(sessionIdRef, sessionGenRef, sid, stateSeqRef) : null;
    const contextShown = contextShownRef.current;
    const branchShown = () => contextShownRef.current !== contextShown;
    // The rows and entry on screen when the read began. A snapshot event replaces both while a phone still downloads.
    let shownBefore = messagesRef.current;
    let entryBefore = sessionSnapshotEntryIdRef.current;
    const isOutdated = (d: SessionData) => sessionSnapshotEntryIdRef.current !== entryBefore
      && !transcriptIncludesEntry(d, sessionSnapshotEntryIdRef.current);
    // What the reader sent or a run delivered during the read is newer than the answer and stays below it.
    const addedDuringRead = (d: SessionData): AgentMessage[] => {
      const local = new Set<AgentMessage>(localCommandOutputsRef.current.outputs.map((output) => output.message));
      const recorded = (messages: AgentMessage[]) => local.size ? messages.filter((message) => !local.has(message)) : messages;
      const now = recorded(messagesRef.current);
      const added = sessionSnapshotEntryIdRef.current === entryBefore
        ? messagesAddedDuringRead(d.context.messages, recorded(shownBefore), now) : null;
      if (added) return added;
      // The rows were replaced, not extended: only those past the recorded ones are still live.
      const tracked = entryIdsRef.current.filter((id) => !isLocalCommandEntryId(id)).length;
      return messagesAddedDuringRead(d.context.messages, now.slice(0, tracked), now) ?? [];
    };
    const applyTranscript = (d: SessionData, applyThinking: boolean, added: AgentMessage[]) => {
      setData(d);
      setActiveLeafId(d.leafId);
      sessionSnapshotEntryIdRef.current = d.leafId ?? null;
      const transcript = withLocalCommandOutputs(
        added.length ? [...d.context.messages, ...added] : d.context.messages,
        d.context.entryIds ?? [],
        localCommandOutputsRef.current.sessionId === sid ? localCommandOutputsRef.current.outputs : [],
      );
      entryBefore = sessionSnapshotEntryIdRef.current;
      shownBefore = added.length ? transcript.messages.filter((message) => !added.includes(message)) : transcript.messages;
      updateMessages(transcript.messages);
      updateEntryIds(transcript.entryIds);
      setCompactedWork(d.context.compactedWork ?? null);
      setContextUsage(d.contextUsage ?? null);
      setCurrentModelOverride((current) => modelSwitchPendingRef.current ? current : null);
      setError(null);
      if (applyThinking) {
        setThinkingLevel((d.context.configuredThinkingLevel ?? d.context.thinkingLevel ?? "off") as ThinkingLevelOption);
        setEffectiveThinkingLevel(d.context.thinkingLevel);
      }
      setThinkingCeiling((d.context.thinkingCeiling ?? null) as ThinkingCeiling | null);
      messagesLoaded = true;
      setLoading(false);
    };
    try {
      if (showLoading) setLoading(true);
      // Opened without a preload (app start, restored session): show the brief transcript first here too.
      if (!prefetchedData && showLoading && includeState) {
        prefetchedData = await Promise.resolve(preloadSession(sid, signal)).catch(() => null);
        if (!load.isCurrent()) return null;
        if (prefetchedData?.preload?.stale && load.isLatest() && !branchShown() && !isOutdated(prefetchedData)) {
          const added = addedDuringRead(prefetchedData);
          applyTranscript(prefetchedData, true, added);
          // Showing it dropped the kept copy; without that the full read below downloads it again.
          if (!prefetchedData.context.brief && !added.length) rememberSession(prefetchedData);
        }
      }
      const preload = prefetchedData?.preload;
      let d: SessionData | null = preload?.stale ? null : prefetchedData ?? null;
      while (!d || (load.isLatest() && !branchShown() && isOutdated(d))) {
        if (d) {
          // Older than a snapshot shown meanwhile. The next read starts after that snapshot, so it is the newer one.
          shownBefore = messagesRef.current.slice(0, entryIdsRef.current.length);
          entryBefore = sessionSnapshotEntryIdRef.current;
        }
        d = await fetchTranscript(sid, signal);
        if (!load.isCurrent()) return null;
        if (!d) {
          if (load.isLatest()) transcriptMissedRef.current = false;
          if ((showLoading || preload?.stale) && load.isLatest() && messagesRef.current === shownBefore) {
            setData(null);
            setActiveLeafId(null);
            updateMessages([]);
            updateEntryIds([]);
            setCompactedWork(null);
            setError(null);
          }
          return null;
        }
      }
      if (load.isLatest()) transcriptMissedRef.current = false;
      // 같은 세션에서 더 늦게 시작한 호출이 있으면 이 응답은 옛 스냅샷이라 화면에 쓰지 않는다. 상태 조회는 그대로 이어 간다.
      const applyData = load.isLatest() && !branchShown();
      // includeState는 아래에서 live 상태를 직접 읽으므로 이전 관측값에 기대지 않는다.
      const liveThinking = !includeState && liveThinkingSessionRef.current === sid;
      if (applyData) {
        const added = addedDuringRead(d);
        applyTranscript(d, !liveThinking, added);
        if (!added.length) rememberSession(d);
      }
      if (!stateLoad) {
        if (!applyData) return null;
        if (liveThinking) {
          // 실행 중이던 세션은 파일 대신 live 상태로 강도를 다시 읽는다. 읽기 실패는 마지막 관측값을 유지한다.
          try {
            const eventSeq = thinkingEventSeqRef.current;
            const res = await fetch(`/api/sessions/${encodeURIComponent(sid)}/state`);
            if (res.ok && load.isLatest()) {
              const live = await res.json() as { running: boolean; state?: AgentStateResponse };
              // 읽는 사이 더 새로운 thinking_level_changed가 왔다면 이 응답은 옛 스냅샷이다.
              if (load.isLatest() && thinkingEventSeqRef.current === eventSeq) {
                if (live.state?.thinkingLevel !== undefined) {
                  setThinkingLevel((live.state.configuredThinkingLevel ?? live.state.thinkingLevel) as ThinkingLevelOption);
                  setEffectiveThinkingLevel(live.state.thinkingLevel);
                } else if (!live.running) {
                  // 더는 live가 아니면 기존대로 파일이 정본이다.
                  liveThinkingSessionRef.current = null;
                  setThinkingLevel((d.context.configuredThinkingLevel ?? d.context.thinkingLevel ?? "off") as ThinkingLevelOption);
                  setEffectiveThinkingLevel(d.context.thinkingLevel);
                }
              }
            }
          } catch (e) {
            console.error("Failed to refresh live thinking level:", e);
          }
        }
        return null;
      }

      try {
        if (!stateLoad.isLatest()) return null;
        const stateToken = todoSeqRef.current;
        const statusSeq = statusEventSeqRef.current;
        const agentState = await preload?.state ?? await fetchAgentState(sid, signal);
        if (!stateLoad.isLatest()) return null;

        const liveState = agentState.state;
        if (liveState) {
          if (liveState.contextUsage !== undefined) setContextUsage(liveState.contextUsage ?? null);
          if (liveState.systemPrompt !== undefined) setSystemPrompt(liveState.systemPrompt ?? null);
          if (liveState.thinkingLevel !== undefined) {
            liveThinkingSessionRef.current = sid;
            setThinkingLevel((liveState.configuredThinkingLevel ?? liveState.thinkingLevel) as ThinkingLevelOption);
            setEffectiveThinkingLevel(liveState.thinkingLevel);
          }
          if (liveState.thinkingCeiling !== undefined) setThinkingCeiling((liveState.thinkingCeiling ?? null) as ThinkingCeiling | null);
          if (statusSeq === statusEventSeqRef.current && liveState.extensionStatuses !== undefined) setExtensionStatuses(liveState.extensionStatuses ?? []);
          if (liveState.extensionWidgets !== undefined) setExtensionWidgets(liveState.extensionWidgets ?? []);
          if (liveState.queuedMessages !== undefined) setQueuedMessages(normalizeQueuedMessages(liveState.queuedMessages));
          if (liveState.subagents !== undefined) setSubagents((current) => mergeSubagentSnapshots(current, liveState.subagents ?? []));
          applyTodoSnapshot(sid, liveState.todoPhases, stateToken);
        } else if (!agentState.running) {
          setQueuedMessages({ steering: [], followUp: [] });
        }
        return agentState;
      } catch (e) {
        if (stateLoad.isCurrent()) console.error("Failed to load agent state:", e);
        return null;
      }
    } catch (e) {
      if (load.isLatest()) {
        transcriptMissedRef.current = true;
        // Only an open with nothing to show becomes an error screen. A failed refresh keeps the transcript and composer.
        if (showLoading && includeState && !prefetchedData) setError(String(e));
        else console.warn("Failed to refresh transcript, retrying when the server answers:", e);
      }
      return null;
    } finally {
      if (!messagesLoaded && load.isLatest()) setLoading(false);
    }
  }, [applyTodoSnapshot, updateEntryIds, updateMessages, entryIdsRef, liveThinkingSessionRef, localCommandOutputsRef, messagesRef, modelSwitchPendingRef, sessionIdRef, sessionGenRef, loadSeqRef, sessionSnapshotEntryIdRef, setActiveLeafId, setCompactedWork, setContextUsage, setCurrentModelOverride, setData, setEffectiveThinkingLevel, setError, statusEventSeqRef, setExtensionStatuses, setExtensionWidgets, setLoading, setQueuedMessages, setSubagents, setSystemPrompt, setThinkingCeiling, setThinkingLevel, thinkingEventSeqRef, todoSeqRef]);

  /**
   * Final live turns arrive only after their session append is flushed. Keep
   * refreshes ordered so an older user-turn fetch cannot overwrite a newer
   * assistant-turn snapshot when both finish close together.
   */
  const refreshLiveTranscript = useCallback((sid: string): Promise<void> => {
    const load = beginSessionLoad(sessionIdRef, sessionGenRef, sid);
    const refresh = liveTranscriptRefreshTailRef.current.then(async () => {
      if (!load.isCurrent()) return;
      await loadSession(sid);
    });
    liveTranscriptRefreshTailRef.current = refresh.catch(() => {});
    return refresh;
  }, [loadSession, liveTranscriptRefreshTailRef, sessionGenRef, sessionIdRef]);

  const loadContext = useCallback(async (sid: string, leafId: string | null) => {
    // Branch switches can overlap; only the last requested view may land.
    const gen = ++contextGenRef.current;
    const load = beginSessionLoad(sessionIdRef, sessionGenRef, sid);
    try {
      const params = new URLSearchParams({ deferThinking: "1", deferMedia: "1" });
      if (leafId) params.set("leafId", leafId);
      const url = `/api/sessions/${encodeURIComponent(sid)}/context?${params}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const d = await res.json() as {
        context: { messages: AgentMessage[]; entryIds: string[]; compactedWork?: CompactedWork | null };
        contextUsage?: ContextUsage;
      };
      if (contextGenRef.current !== gen || !load.isCurrent()) return;
      contextShownRef.current += 1;
      sessionSnapshotEntryIdRef.current = leafId;
      // A transcript that landed during this read named its own leaf.
      setActiveLeafId(leafId);
      const transcript = withLocalCommandOutputs(
        d.context.messages,
        d.context.entryIds ?? [],
        localCommandOutputsRef.current.sessionId === sid ? localCommandOutputsRef.current.outputs : [],
      );
      updateMessages(transcript.messages);
      updateEntryIds(transcript.entryIds);
      // The other branch's hidden history must not survive the switch.
      setCompactedWork(d.context.compactedWork ?? null);
      setContextUsage(d.contextUsage ?? null);
    } catch (e) {
      console.error("Failed to load context:", e);
    }
  }, [updateEntryIds, updateMessages, contextGenRef, localCommandOutputsRef, sessionIdRef, sessionGenRef, sessionSnapshotEntryIdRef, setActiveLeafId, setCompactedWork, setContextUsage]);

  const toolSeq = useRef(0);
  const [observedTools, setObservedTools] = useState<{ sid: string; preset: ReturnType<typeof getPresetFromTools> | "unknown" }>();
  const loadTools = useCallback(async (sid: string) => {
    const load = beginSessionLoad(sessionIdRef, sessionGenRef, sid, toolSeq);
    try {
      const tools = await sendAgentCommand<ToolEntry[]>(sid, { type: "get_tools" });
      if (!load.isLatest()) return;
      const preset = Array.isArray(tools) ? getPresetFromTools(tools) : "unknown";
      setObservedTools({ sid, preset });
      if (preset !== "custom" && preset !== "unknown") setToolPresetState(preset);
    } catch (e) {
      if (!load.isLatest()) return;
      setObservedTools({ sid, preset: "unknown" });
      console.error("Failed to load tools:", e);
    }
  }, [sessionGenRef, sessionIdRef, setToolPresetState]);

  const promoteNewSession = useCallback((messageCount = 0, firstMessage = "(no messages)") => {
    const sid = sessionIdRef.current;
    if (!isNew || !newSessionCwd || !sid || newSessionPromotedRef.current) return;
    const cwd = effectiveNewSessionCwdRef.current ?? newSessionCwd;
    newSessionPromotedRef.current = true;
    onSessionCreated?.({
      id: sid,
      path: "",
      cwd,
      // The sidebar may not have fetched the newly created checkout yet.
      ...(cwd !== newSessionCwd ? { projectRoot: newSessionCwd } : {}),
      name: undefined,
      created: new Date().toISOString(),
      modified: new Date().toISOString(),
      messageCount,
      firstMessage,
      transient: true,
    });
  }, [isNew, newSessionCwd, onSessionCreated, effectiveNewSessionCwdRef, newSessionPromotedRef, sessionIdRef]);

  const ensureNewSession = useCallback(async () => {
    // 진행 중인 초기화(생성·상한 적용)는 이미 만들어진 ID가 있어도 끝까지 기다린다.
    if (ensuringNewSessionRef.current) return ensuringNewSessionRef.current;
    const existingId = sessionIdRef.current;
    if (existingId && pendingCeilingSessionRef.current !== existingId) return existingId;
    if (!existingId && (!isNew || !newSessionCwd)) return existingId;

    const creation = beginSessionLoad(sessionIdRef, sessionGenRef, existingId);
    const promise = (async () => {
      let realId = existingId;
      if (!realId) {
        // Only send explicit user overrides. The server resolves the current
        // enabledModels scope atomically with AgentSession construction.
        const selectedModel = newSessionModelOverrideRef.current;
        const selectedThinkingLevel = thinkingLevelOverrideRef.current;
        const selectedAccount = newSessionAccountRef.current;
        if (selectedModel) setPendingModel(selectedModel);
        const toolNames = getToolNamesForPreset(toolPreset);
        const request = {
          cwd: newSessionCwd,
          type: "ensure_session",
          toolNames,
          ...(opts.newSessionAutoWorktree !== undefined ? { autoWorktree: opts.newSessionAutoWorktree } : {}),
          ...(selectedModel ? { provider: selectedModel.provider, modelId: selectedModel.modelId } : {}),
          ...(selectedThinkingLevel
            ? { thinkingLevel: selectedThinkingLevel }
            : {}),
          ...(selectedModel && selectedAccount !== null ? { oauthPosition: selectedAccount } : {}),
        };
        const body = JSON.stringify(request);
        const pending = pendingNewSessionRequestRef.current;
        const createRequestId = pending?.body === body ? pending.createRequestId : createClientId();
        pendingNewSessionRequestRef.current = { body, createRequestId };
        const res = await fetch("/api/agent/new", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...request, createRequestId }),
        });
        if (!res.ok) {
          const rejected = await res.json().catch(() => ({})) as { error?: string };
          throw new Error(rejected.error ?? `HTTP ${res.status}`);
        }
        const result = await res.json() as {
          sessionId: string;
          cwd?: string;
          worktree?: SessionWorktreeNotice;
          model?: SelectedModel | null;
          thinkingLevel?: ThinkingLevelOption;
          configuredThinkingLevel?: ThinkingLevelOption;
        };
        // 만드는 사이 다른 세션으로 옮겨 갔다면 이 결과가 지금 세션의 ID를 덮으면 안 된다.
        if (!creation.isCurrent()) throw new Error("Session changed while creating a new session");
        pendingNewSessionRequestRef.current = null;
        realId = result.sessionId;
        sessionIdRef.current = realId;
        setCreatedSessionId(realId);
        newSessionRunningModelRef.current = result.model ?? null;
        effectiveNewSessionCwdRef.current = result.cwd ?? newSessionCwd ?? null;
        if (effectiveNewSessionCwdRef.current) rememberWorktreeNotice(effectiveNewSessionCwdRef.current, result.worktree);
        // 상한이 서버에 걸릴 때까지 이 세션은 미완성이다. 실패하면 다음 호출이 같은 세션에서 다시 건다.
        if (thinkingCeilingOverrideRef.current !== null) pendingCeilingSessionRef.current = realId;
        if (result.model && newSessionModelOverrideRef.current === selectedModel) {
          setPendingModel(result.model);
          if (!selectedModel) setNewSessionDefaultModel(result.model);
        }
        if (
          result.thinkingLevel
          && thinkingLevelOverrideRef.current === selectedThinkingLevel
        ) {
          setThinkingLevel(result.configuredThinkingLevel ?? result.thinkingLevel);
          setEffectiveThinkingLevel(result.thinkingLevel);
        }
      }
      // 상한은 생성 본문이 아니라 세션 명령으로 건다. 첫 전송보다 먼저 끝나야 첫 턴부터 적용된다.
      // 요청이 나가는 사이 사용자가 선택을 바꿀 수 있으므로, 적용한 값이 최신 선택과 같아질 때까지 같은 세션에 다시 건다.
      const initialized = beginSessionLoad(sessionIdRef, sessionGenRef, realId);
      while (pendingCeilingSessionRef.current === realId) {
        const target = thinkingCeilingOverrideRef.current;
        await sendAgentCommand(realId, { type: "set_thinking_ceiling", ceiling: target });
        if (!initialized.isCurrent()) throw new Error("Session changed during initialization");
        if (thinkingCeilingOverrideRef.current === target && pendingCeilingSessionRef.current === realId) {
          pendingCeilingSessionRef.current = null;
        }
      }
      return realId;
    })();

    ensuringNewSessionRef.current = promise;
    try {
      return await promise;
    } finally {
      // 세션이 바뀌어 새 초기화가 이미 들어섰다면 그 약속을 지우지 않는다.
      if (ensuringNewSessionRef.current === promise) ensuringNewSessionRef.current = null;
    }
  }, [isNew, newSessionCwd, toolPreset, opts.newSessionAutoWorktree, sessionGenRef, effectiveNewSessionCwdRef, ensuringNewSessionRef, newSessionAccountRef, newSessionModelOverrideRef, newSessionRunningModelRef, pendingCeilingSessionRef, pendingNewSessionRequestRef, sessionIdRef, setCreatedSessionId, setEffectiveThinkingLevel, setNewSessionDefaultModel, setPendingModel, setThinkingLevel, thinkingCeilingOverrideRef, thinkingLevelOverrideRef]);

  /**
   * 새 세션이 마지막으로 고른 모델로 돌게 맞춘다. 서버가 다른 모델로 세션을 만들었거나, 세션이 먼저 만들어진 뒤
   * 모델을 골랐거나, 앞선 모델 변경이 실패했어도 이 함수가 끝나면 세션은 고른 모델이다(못 걸면 던진다).
   * 고른 모델이 없으면 설정 기본값 그대로 두고 아무것도 보내지 않는다.
   */
  const syncNewSessionModel = useCallback((sid: string): Promise<void> => {
    const run = newSessionModelSyncRef.current.catch(() => {}).then(async () => {
      for (;;) {
        const wanted = newSessionModelOverrideRef.current;
        const running = newSessionRunningModelRef.current;
        if (!wanted || (running?.provider === wanted.provider && running.modelId === wanted.modelId)) return;
        await sendAgentCommand(sid, { type: "set_model", provider: wanted.provider, modelId: wanted.modelId });
        newSessionRunningModelRef.current = wanted;
      }
    });
    newSessionModelSyncRef.current = run;
    return run;
  }, [newSessionModelOverrideRef, newSessionModelSyncRef, newSessionRunningModelRef]);

  const commandRead = useRef<{ owner: ReturnType<typeof beginSessionLoad>; result: Promise<SlashCommandInfo[]> } | null>(null);
  const loadSlashCommands = useCallback(async (mode?: "reload") => {
    const generation = sessionGenRef.current;
    const sid = sessionIdRef.current ?? await ensureNewSession();
    if (sessionGenRef.current !== generation || sessionIdRef.current !== sid) throw new Error("Conversation changed");
    if (!sid) return [];
    // Two menus can need the same list. A successful /reload, however,
    // invalidates even a request that is still waiting for its answer.
    if (mode !== "reload" && commandRead.current?.owner.isCurrent()) return commandRead.current.result;
    const owner = beginSessionLoad(sessionIdRef, sessionGenRef, sid);
    const ownsRead = () => owner.isCurrent() && commandRead.current?.owner === owner;
    const result = sendAgentCommand<SlashCommandsResponse>(sid, { type: "get_commands" }).then(data => {
      if (!ownsRead()) throw new Error("Command list superseded");
      const rows = data?.commands;
      if (!Array.isArray(rows) || !rows.every(validCommand)) throw new Error("Invalid command list");
      setSlashCommands(rows);
      return rows;
    }).catch(error => {
      if (ownsRead()) setSlashCommands([]);
      throw error;
    }).finally(() => {
      if (commandRead.current?.owner === owner) commandRead.current = null;
    });
    commandRead.current = { owner, result };
    return result;
  }, [ensureNewSession, sessionGenRef, sessionIdRef, setSlashCommands]);

  return {
    loadSession, refreshLiveTranscript, loadContext, loadTools, observedTools, promoteNewSession, ensureNewSession,
    syncNewSessionModel, loadSlashCommands, openAbortRef, transcriptMissedRef,
  };
}

export type SessionLoadingApi = ReturnType<typeof useSessionLoading>;
