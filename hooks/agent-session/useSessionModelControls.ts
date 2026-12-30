import { useCallback, useEffect, useRef } from "react";
import { sendAgentCommand } from "@/lib/agent-client";
import { copyText } from "@/lib/clipboard";
import { beginSessionLoad } from "./session-load-guard";
import { getToolNamesForPreset } from "@/lib/tool-presets";
import type { SessionStatsInfo } from "@/lib/omp-types";
import type { MainPresetSelection } from "@/lib/hanse-resource-client";
import type { ThinkingCeiling } from "@/lib/thinking-ceiling";
import type { CompactCommandResult, LastAssistantTextResponse, AgentStateResponse, GoalCommandResponse, FastModeState, BuiltinSlashCommandResult, ThinkingLevelOption, ModelsResponse } from "./types";
import { readFastModeState, readCompactResult } from "./helpers";
import type { SessionStateApi } from "./useSessionState";
import type { SessionLoadingApi } from "./useSessionLoading";
import type { SessionOverlaysApi } from "./useSessionOverlays";
import type { SessionTransportApi } from "./useSessionTransport";
import type { SessionControlsApi } from "./useSessionControls";

export function useSessionModelControls(ctx: SessionStateApi & SessionLoadingApi & SessionOverlaysApi & SessionTransportApi & SessionControlsApi) {
  const {
    session, newSessionCwd, onSessionStatsPanelOpen, isNew, agentRunning, setAgentRunning, setModelNames,
    setModelList, setModelError, setModelScopeWarnings, setModelThinkingLevels, setModelThinkingLevelMaps,
    modelRoles, setModelRoles, setNewSessionModel, setNewSessionAccount, setNewSessionDefaultModel,
    setThinkingLevel, setEffectiveThinkingLevel, thinkingCeiling,
    setThinkingCeiling, fastEntry, setFastEntry, setFastModeBusy, fastGenRef, fastModelKeyRef,
    currentModelOverride, setCurrentModelOverride, setPendingModel, modelSwitching, setModelSwitching,
    isCompacting, setIsCompacting, setCompactError, setCompactResult, compactionReasonRef, setAgentPhase,
    setSessionStatsOverride, sessionIdRef, run, bashRunningRef, setGoalStatus,
    ensuringNewSessionRef, newSessionModelOverrideRef, newSessionAccountRef, thinkingLevelOverrideRef,
    newSessionRunningModelRef, thinkingCeilingOverrideRef, pendingCeilingSessionRef, modelSwitchPendingRef,
    sessionGenRef, setToolPresetState, displayModel, loadSession, loadTools, promoteNewSession, ensureNewSession,
    syncNewSessionModel, loadSlashCommands, addNotice, appendCommandOutput, ensureEventsConnected,
    scheduleEventStreamClose, handleFork,
  } = ctx;
  const { onCopyBlocked } = ctx.opts;
  const copySequence = useRef(0);

  const handleModelChange = useCallback(async (provider: string, modelId: string) => {
    if (isNew) {
      const selectedModel = { provider, modelId };
      // 계정 자리는 프리셋이 정한 값이다. 같은 provider 안에서 모델만 바꾸면(프리셋 모델 칩) 그
      // 계정을 그대로 쓰고, 다른 provider로 가면 그 자리는 더 이상 뜻이 없어 지운다.
      const keepAccount = newSessionModelOverrideRef.current?.provider === provider;
      newSessionModelOverrideRef.current = selectedModel;
      if (!keepAccount) {
        newSessionAccountRef.current = null;
        setNewSessionAccount(null);
      }
      setNewSessionModel(selectedModel);
      setPendingModel(selectedModel);
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      if (!sid) return;
      try {
        await syncNewSessionModel(sid);
      } catch (e) {
        console.error("Failed to set model:", e);
        addNotice({
          type: "error",
          message: `Failed to switch model: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid || modelSwitchPendingRef.current) return;
    const target = { provider, modelId };
    const previousOverride = currentModelOverride;
    modelSwitchPendingRef.current = true;
    setCurrentModelOverride(target);
    setModelSwitching(true);
    try {
      await sendAgentCommand(sid, { type: "set_model", provider, modelId });
      // Pi persists model_change synchronously. Reload the canonical session so
      // the model, thinking level, and active leaf all advance together.
      modelSwitchPendingRef.current = false;
      await loadSession(sid);
    } catch (e) {
      console.error("Failed to set model:", e);
      modelSwitchPendingRef.current = false;
      setCurrentModelOverride(previousOverride);
      addNotice({
        type: "error",
        message: `Failed to switch model: ${e instanceof Error ? e.message : String(e)}`,
      });
      // A failed response can still follow a server-side write (for example, a
      // dropped connection), so let the session file settle the displayed model.
      await loadSession(sid);
    } finally {
      modelSwitchPendingRef.current = false;
      setModelSwitching(false);
    }
  }, [addNotice, currentModelOverride, isNew, loadSession, setNewSessionModel, syncNewSessionModel, ensuringNewSessionRef, modelSwitchPendingRef, newSessionAccountRef, newSessionModelOverrideRef, sessionIdRef, setCurrentModelOverride, setModelSwitching, setNewSessionAccount, setPendingModel]);

  /**
   * Apply one Main preset to this conversation — model, account, and thinking Auto as a
   * single action.
   *
   * The model and account travel through the existing selection paths only: a new
   * conversation carries them into the creation body (`/api/agent/new`), a live one
   * sends `set_model`. The server pins the account before the first provider request and
   * rolls the model back when the pin fails, so a failed preset keeps the previous
   * model, account affinity, and Auto selection instead of reporting success.
   */
  const handleMainPresetChange = useCallback(async (preset: MainPresetSelection, automatic = false): Promise<boolean> => {
    if (automatic && (!isNew || sessionIdRef.current || ensuringNewSessionRef.current || newSessionModelOverrideRef.current)) {
      return false;
    }
    // 모델·계정·Auto를 **한 명령**으로 보낸다. 서버가 세 단계를 한 동작으로 수행하고, 어느
    // 단계든 실패하면 스냅샷으로 복원한 뒤 오류를 던지므로 여기서는 성공 여부만 본다 —
    // 성공으로 보고한 선택만 화면에 표시된다.
    const target = { provider: preset.provider, modelId: preset.modelId };
    const account = preset.oauthPosition;
    const modelCommand = {
      type: "set_model",
      provider: preset.provider,
      modelId: preset.modelId,
      thinkingLevel: "auto",
      ...(account !== undefined ? { oauthPosition: account } : {}),
    };
    const failure = (e: unknown) =>
      `${preset.alias} preset was not applied: ${e instanceof Error ? e.message : String(e)}`;

    if (isNew) {
      // 세션 생성이 진행 중이거나 앞선 선택이 아직 끝나지 않았으면 겹쳐 보내지 않는다.
      if (modelSwitchPendingRef.current) return false;
      modelSwitchPendingRef.current = true;
      setModelSwitching(true);
      // 지금까지의 override를 잡아 두고, 실패하면 그대로 되돌린다 — 실패한 프리셋이 다음
      // 전송에 실려 가지 않게 한다.
      const previousModelOverride = newSessionModelOverrideRef.current;
      const previousAccount = newSessionAccountRef.current;
      const previousThinkingOverride = thinkingLevelOverrideRef.current;
      const rollback = () => {
        newSessionModelOverrideRef.current = previousModelOverride;
        newSessionAccountRef.current = previousAccount;
        thinkingLevelOverrideRef.current = previousThinkingOverride;
      };
      try {
        // 전송·세션 생성이 이 값을 읽으므로 ref는 지금 세운다. 화면 상태는 적용이 확인된
        // 뒤에만 바꾼다 — 서버가 거절한 선택을 적용된 것처럼 체크하지 않는다.
        newSessionModelOverrideRef.current = target;
        newSessionAccountRef.current = account ?? null;
        thinkingLevelOverrideRef.current = "auto";

        const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
        if (sid) await sendAgentCommand(sid, modelCommand);
        if (sid) newSessionRunningModelRef.current = target;
        // 여기까지 왔으면 선택이 적용됐다. 세션이 아직 없으면 첫 전송이 이 값으로 만든다.
        setNewSessionModel(target);
        setNewSessionAccount(account ?? null);
        setPendingModel(target);
        setThinkingLevel("auto");
        setEffectiveThinkingLevel(undefined);
        if (sid) await loadSession(sid);
        return true;
      } catch (e) {
        console.error("Failed to apply Main preset:", e);
        rollback();
        addNotice({ type: "error", message: failure(e) });
        const sid = sessionIdRef.current;
        if (sid) await loadSession(sid);
        return false;
      } finally {
        modelSwitchPendingRef.current = false;
        setModelSwitching(false);
      }
    }

    const sid = sessionIdRef.current;
    if (!sid || modelSwitchPendingRef.current) return false;
    const previousOverride = currentModelOverride;
    modelSwitchPendingRef.current = true;
    setCurrentModelOverride(target);
    setModelSwitching(true);
    try {
      await sendAgentCommand(sid, modelCommand);
      // Pi persists model_change synchronously. Reload the canonical session so
      // the model, thinking level, and active leaf all advance together.
      await loadSession(sid);
      return true;
    } catch (e) {
      console.error("Failed to apply Main preset:", e);
      setCurrentModelOverride(previousOverride);
      addNotice({ type: "error", message: failure(e) });
      // A failed response can still follow a server-side write, so let the session file
      // settle the displayed model.
      await loadSession(sid);
      return false;
    } finally {
      modelSwitchPendingRef.current = false;
      setModelSwitching(false);
    }
  }, [
    addNotice, currentModelOverride, isNew, loadSession,
    setNewSessionModel, ensuringNewSessionRef, modelSwitchPendingRef, newSessionAccountRef, newSessionModelOverrideRef, newSessionRunningModelRef, sessionIdRef, setCurrentModelOverride, setEffectiveThinkingLevel, setModelSwitching, setNewSessionAccount, setPendingModel, setThinkingLevel, thinkingLevelOverrideRef,
  ]);

  /**
   * Switch the session onto the model configured for one of omp's roles.
   *
   * The role is sent along, not just the model, so the transcript records which
   * role drove the change — the same thing `/model` does in the TUI, and what
   * lets omp resolve retry fallbacks for that role later.
   */
  const handleRoleModelChange = useCallback(async (role: string) => {
    const assignment = modelRoles.find((candidate) => candidate.role === role);
    const resolved = assignment?.resolved;
    if (!resolved) return;

    if (isNew) {
      const selectedModel = { provider: resolved.provider, modelId: resolved.modelId };
      const selectedThinkingLevel = resolved.thinkingLevel as ThinkingLevelOption | undefined;
      // A role selector can pin a level (`provider/model:high`). Preserve that
      // pin for deferred creation so the initial AgentSession receives it.
      thinkingLevelOverrideRef.current = selectedThinkingLevel ?? null;
      setThinkingLevel(selectedThinkingLevel ?? "auto");
      setEffectiveThinkingLevel(undefined);
      newSessionModelOverrideRef.current = selectedModel;
      newSessionAccountRef.current = null;
      setNewSessionAccount(null);
      setNewSessionModel(selectedModel);
      setPendingModel(selectedModel);
    }
    const sid = sessionIdRef.current ?? (isNew ? await ensuringNewSessionRef.current : null);
    if (!sid) return;
    try {
      await sendAgentCommand(sid, { type: "set_role_model", role });
      if (isNew) newSessionRunningModelRef.current = { provider: resolved.provider, modelId: resolved.modelId };
      else setCurrentModelOverride({ provider: resolved.provider, modelId: resolved.modelId });
    } catch (e) {
      console.error("Failed to set role model:", e);
    }
  }, [isNew, modelRoles, setNewSessionModel, ensuringNewSessionRef, newSessionAccountRef, newSessionModelOverrideRef, newSessionRunningModelRef, sessionIdRef, setCurrentModelOverride, setEffectiveThinkingLevel, setNewSessionAccount, setPendingModel, setThinkingLevel, thinkingLevelOverrideRef]);

  const handleCompact = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid || isCompacting) return;
    compactionReasonRef.current = "manual";
    setIsCompacting(true);
    setCompactError(null);
    setCompactResult(null);
    try {
      const result = await sendAgentCommand<CompactCommandResult>(sid, { type: "compact" });
      setCompactResult(readCompactResult(result, "manual"));
      await loadSession(sid, true);
    } catch (e) {
      setCompactError(e instanceof Error ? e.message : String(e));
      setCompactResult(null);
    } finally {
      setIsCompacting(false);
    }
  }, [isCompacting, loadSession, compactionReasonRef, sessionIdRef, setCompactError, setCompactResult, setIsCompacting]);

  const loadModels = useCallback(async (signal?: AbortSignal) => {
    const modelCwd = newSessionCwd ?? session?.cwd ?? "";
    const modelsUrl = modelCwd ? `/api/models?cwd=${encodeURIComponent(modelCwd)}` : "/api/models";
    const res = await fetch(modelsUrl, signal ? { signal } : undefined);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json() as ModelsResponse;
    setModelNames(d.models);
    setModelError(d.modelError ?? null);
    setModelScopeWarnings(d.modelScopeWarnings ?? []);
    setModelThinkingLevels(d.thinkingLevels ?? {});
    setModelThinkingLevelMaps(d.thinkingLevelMaps ?? {});
    setModelRoles(d.roles ?? []);
    const nextModelList = d.modelList ?? [];
    setModelList(nextModelList);
    if (isNew && !sessionIdRef.current) {
      const match = d.defaultModel
        ? nextModelList.find((m) => m.id === d.defaultModel?.modelId && m.provider === d.defaultModel?.provider)
        : undefined;
      const displayModel = match ?? nextModelList[0];
      setNewSessionDefaultModel(displayModel ? { provider: displayModel.provider, modelId: displayModel.id } : null);
      // An `enabledModels` pattern may pin a thinking level (`anthropic/*:high`).
      // Like pi, apply it to the model a new session starts with.
      const pinned = displayModel && d.thinkingLevelPins?.[`${displayModel.provider}/${displayModel.id}`];
      if (thinkingLevelOverrideRef.current === null) {
        setThinkingLevel((pinned as ThinkingLevelOption | undefined) ?? "auto");
      }
    }
  }, [isNew, newSessionCwd, session?.cwd, sessionIdRef, setModelError, setModelList, setModelNames, setModelRoles, setModelScopeWarnings, setModelThinkingLevelMaps, setModelThinkingLevels, setNewSessionDefaultModel, setThinkingLevel, thinkingLevelOverrideRef]);

  const handleBuiltinSlashCommand = useCallback(async (text: string): Promise<BuiltinSlashCommandResult> => {
    if (!text.startsWith("/")) return { handled: false };
    const match = text.match(/^\/([^\s]+)(?:\s+([\s\S]*))?$/);
    if (!match) return { handled: false };

    const [, commandName, rawArgs = ""] = match;
    const args = rawArgs.trim();
    const generation = sessionGenRef.current;
    const sid = await ensureNewSession();
    const complete = (result: BuiltinSlashCommandResult): BuiltinSlashCommandResult => {
      if (!result.handled) return result;
      if (result.error) {
        addNotice({ type: "error", message: result.error });
      } else if (result.action !== "openSessionStats") {
        addNotice({ type: "success", message: result.message ?? "Command completed" });
      }
      return result;
    };

    try {
      switch (commandName) {
        case "compact": {
          if (!sid || isCompacting) return complete({ handled: true, error: "No active session to compact" });
          compactionReasonRef.current = "manual";
          setIsCompacting(true);
          setCompactError(null);
          setCompactResult(null);
          const result = await sendAgentCommand<CompactCommandResult>(sid, {
            type: "compact",
            ...(args ? { customInstructions: args } : {}),
          });
          setCompactResult(readCompactResult(result, "manual"));
          if (await loadSession(sid, true)) promoteNewSession();
          return complete({ handled: true, message: "Compacted context" });
        }

        case "reload": {
          if (!sid) return complete({ handled: true, error: "No active session to reload" });
          await sendAgentCommand(sid, { type: "reload" });
          await Promise.all([
            loadSession(sid, false, true),
            loadTools(sid),
            loadSlashCommands("reload"),
            loadModels(),
          ]);
          return complete({ handled: true, message: "Reloaded session resources" });
        }

        case "name": {
          if (!sid) return complete({ handled: true, error: "No active session to name" });
          if (!args) return complete({ handled: true, error: "Usage: /name <name>" });
          await sendAgentCommand(sid, { type: "set_session_name", name: args });
          if (await loadSession(sid)) promoteNewSession();
          return complete({ handled: true, message: `Session renamed to ${args}` });
        }

        case "session": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const stats = await sendAgentCommand<SessionStatsInfo>(sid, { type: "get_session_stats" });
          if (stats) {
            setSessionStatsOverride(stats);
          }
          onSessionStatsPanelOpen?.();
          return complete({ handled: true, action: "openSessionStats" });
        }

        case "copy": {
          if (generation !== sessionGenRef.current || sid !== sessionIdRef.current) return { handled: true };
          if (!sid) return complete({ handled: true, error: "No active session" });
          const request = beginSessionLoad(sessionIdRef, sessionGenRef, sid, copySequence);
          let answer = "";
          try {
            const data = await sendAgentCommand<LastAssistantTextResponse>(sid, { type: "get_last_assistant_text" });
            if (!request.isLatest()) return { handled: true };
            answer = data?.text ?? "";
            if (!answer) return complete({ handled: true, error: "No assistant message to copy" });
            await copyText(answer);
          } catch (error) {
            if (!request.isLatest() || (answer && onCopyBlocked?.(answer))) return { handled: true };
            throw error;
          }
          return request.isLatest() ? complete({ handled: true, message: "Copied last assistant message" }) : { handled: true };
        }

        case "fork": {
          if (!sid) return complete({ handled: true, error: "No active session to fork" });
          const result = await handleFork();
          if (!result.forked) {
            return complete({ handled: true, error: result.error ?? "Fork failed" });
          }
          return complete({ handled: true, message: "Forked a new session" });
        }

        case "goal": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const result = await sendAgentCommand<GoalCommandResponse>(sid, { type: "goal", args });
          setGoalStatus(result?.status ?? null);
          if (result?.error) return complete({ handled: true, error: result.error });
          // `/goal show` output belongs in the transcript, not a toast that
          // disappears before it can be read.
          if (result?.message && result.message.includes("\n")) {
            appendCommandOutput(result.message);
            if (result.prompt) return { handled: true, prompt: result.prompt };
            return { handled: true };
          }
          if (result?.prompt) {
            if (result.message) addNotice({ type: "success", message: result.message });
            return { handled: true, prompt: result.prompt };
          }
          return complete({ handled: true, message: result?.message ?? "Command completed" });
        }

        case "handoff": {
          if (!sid) return complete({ handled: true, error: "No active session" });
          if (run.running || bashRunningRef.current) {
            return complete({ handled: true, error: "Cannot hand off while the session is busy" });
          }
          // Handoff generation is a long oneshot LLM call; keep the composer
          // busy through it with the existing agent-running state so a prompt
          // cannot race the compaction entry it commits.
          run.step("command", true);
          setAgentRunning(true);
          setAgentPhase({ kind: "running_command" });
          try {
            await ensureEventsConnected(sid);
            const result = await sendAgentCommand<{ cancelled?: boolean }>(sid, {
              type: "handoff",
              ...(args ? { customInstructions: args } : {}),
            });
            if (!result || result.cancelled) {
              return complete({ handled: true, error: "Handoff cancelled" });
            }
            // omp 18 hands off in place, so the session keeps its id and gains
            // a handoff compaction entry: reload this transcript rather than
            // navigating to a replacement session.
            if (await loadSession(sid, true)) promoteNewSession();
            return complete({ handled: true, message: "컨텍스트를 현재 세션에 압축했습니다" });
          } finally {
            run.step("command", false);
            setAgentRunning(false);
            setAgentPhase(null);
            if (sessionIdRef.current === sid) scheduleEventStreamClose(sid);
          }
        }

        default: {
          if (!sid) return complete({ handled: true, error: "No active session" });
          const result = await sendAgentCommand<{
            handled: boolean;
            output?: string[];
            prompt?: string;
          }>(sid, {
            type: "execute_slash_command",
            message: text,
          });
          if (!result?.handled) return { handled: false };
          const output = result.output?.filter((line) => line.trim()).join("\n\n") ?? "";
          if (output) appendCommandOutput(output);
          if (result.prompt) return { handled: true, prompt: result.prompt };
          if (output) return { handled: true };
          return complete({ handled: true, message: "Command completed" });
        }
      }
    } catch (e) {
      return complete({ handled: true, error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (commandName === "compact") setIsCompacting(false);
    }
  }, [addNotice, appendCommandOutput, ensureEventsConnected, ensureNewSession, handleFork, isCompacting, loadModels, loadSession, loadSlashCommands, loadTools, promoteNewSession, onSessionStatsPanelOpen, onCopyBlocked, scheduleEventStreamClose, run, bashRunningRef, compactionReasonRef, sessionIdRef, sessionGenRef, setAgentPhase, setAgentRunning, setCompactError, setCompactResult, setGoalStatus, setIsCompacting, setSessionStatsOverride]);

  /**
   * thinking 선택. `ceiling`은 「Auto, 최대 X」의 X이고 `auto`와만 짝을 이룬다. 그냥 `auto`나
   * 구체 level을 고르면 상한을 푼다. 상한을 먼저 바꾼 뒤 level을 건다 — 반대로 하면 구체 level이
   * 풀리기 전의 상한에 잘린다.
   */
  const handleThinkingLevelChange = useCallback(async (level: ThinkingLevelOption, ceiling: ThinkingCeiling | null = null) => {
    const nextCeiling = level === "auto" ? ceiling : null;
    const ceilingChanged = nextCeiling !== thinkingCeiling;
    setThinkingLevel(level);
    setThinkingCeiling(nextCeiling);
    if (isNew && (!sessionIdRef.current || pendingCeilingSessionRef.current === sessionIdRef.current)) {
      thinkingLevelOverrideRef.current = level;
      thinkingCeilingOverrideRef.current = nextCeiling;
    }
    setEffectiveThinkingLevel(undefined);
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    try {
      if (pendingCeilingSessionRef.current === sid) {
        // 미완 상한이 남은 세션은 직접 보내지 않고 초기화 경로에 맡긴다. 진행 중인 요청과 순서가 엇갈려도 최신 선택이 마지막에 적용된다.
        await ensureNewSession();
      } else if (ceilingChanged) {
        await sendAgentCommand(sid, { type: "set_thinking_ceiling", ceiling: nextCeiling });
      }
      await sendAgentCommand(sid, { type: "set_thinking_level", level });
      await loadSession(sid);
    } catch (e) {
      console.error("Failed to set thinking level:", e);
      addNotice({ type: "error", message: "Failed to set thinking level" });
      await loadSession(sid);
    }
  }, [isNew, loadSession, addNotice, thinkingCeiling, ensureNewSession, ensuringNewSessionRef, pendingCeilingSessionRef, sessionIdRef, setEffectiveThinkingLevel, setThinkingCeiling, setThinkingLevel, thinkingCeilingOverrideRef, thinkingLevelOverrideRef]);

  /**
   * 지금 세션의 Fast 상태를 서버에서 다시 읽는다. 세션을 열 때, 모델·프리셋이 바뀐 뒤, 턴이 끝난 뒤
   * (Anthropic이 Fast를 거절하면 SDK가 그 턴에서 끈다) 다시 읽는다. 실행 중이 아닌 세션은 답이 없어
   * 모름(`null`)으로 둔다 — 저장된 Fast가 이미 켜져 있을 수 있으므로 꺼짐으로 단정하지 않는다.
   */
  const fastModelKey = displayModel ? `${displayModel.provider}/${displayModel.modelId}` : "";
  fastModelKeyRef.current = fastModelKey;
  // 렌더에서는 prop의 세션을 쓴다 — `sessionIdRef`는 아래 세션 effect가 이 effect보다 늦게 맞춘다.
  // 비동기 경로는 await 뒤라 `sessionIdRef`가 이미 맞춰져 있다.
  const fastKeyFor = (sid: string | null) => (sid ? `${sid}|${fastModelKeyRef.current}` : null);
  const fastTarget = () => fastKeyFor(sessionIdRef.current);
  const fastSessionId = session?.id ?? sessionIdRef.current;
  const currentFastKey = fastKeyFor(fastSessionId);
  const fastMode: FastModeState = fastEntry && fastEntry.key === currentFastKey ? fastEntry.value : null;
  // 열린 세션의 Fast 값은 세션을 열 때 읽는 `/state`가 함께 싣는다 — 따로 묻지 않고 그 응답을
  // `adoptSessionFastState`로 받는다. 창은 세션 prop이 바뀔 때마다 새로 연다.
  // `awaiting`: 응답을 기다리는 중이라 effect는 읽지 않는다. `turn`: 기다리는 중 턴이 돌았다 — 응답은 받되
  // 턴이 끝나면 새로 읽는다. `hydrating`: 모델을 모를 때 온 응답을 들고 첫 모델 key에 건다(턴이 끼면 읽는다).
  // 모델 변경·토글이 끼면 창을 닫는다(`done`).
  const fastOpenRef = useRef<{ sid: string; phase: "awaiting" | "turn" | "hydrating" | "done"; value?: FastModeState } | null>(null);
  const readFastState = (key: string, sid: string) => {
    const gen = ++fastGenRef.current;
    void fetch(`/api/agent/${encodeURIComponent(sid)}`)
      .then((res) => res.json() as Promise<{ running?: boolean; state?: AgentStateResponse }>)
      .then((body) => {
        if (fastGenRef.current !== gen || fastTarget() !== key) return;
        setFastEntry({ key, value: (body.running ? readFastModeState(body.state) : undefined) ?? null });
      })
      .catch(() => {
        // 다음 모델 변경·턴 종료가 다시 읽는다. 모르는 상태는 그대로 모름이다.
      });
  };
  const propSessionId = session?.id ?? null;
  useEffect(() => {
    ++fastGenRef.current;
    const key = currentFastKey;
    const sid = fastSessionId;
    if (fastOpenRef.current?.sid !== propSessionId) {
      fastOpenRef.current = propSessionId ? { sid: propSessionId, phase: "awaiting" } : null;
    }
    const open = fastOpenRef.current?.sid === sid ? fastOpenRef.current : null;
    // 모델 변경이 끼면 여는 `/state`는 옛 모델 값이다 — 끝난 뒤 새로 읽는다. 턴은 응답을 막지 않고
    // 끝난 뒤 다시 읽게 한다(SDK가 그 턴에서 Fast를 끌 수 있다).
    if (open && modelSwitching) open.phase = "done";
    if (open && agentRunning) {
      if (open.phase === "awaiting") open.phase = "turn";
      if (open.phase === "hydrating") open.value = undefined;
    }
    if (!key || !sid || agentRunning || modelSwitching) return;
    if (open?.phase === "awaiting") return;
    if (open?.phase === "hydrating" && open.value !== undefined) {
      if (!fastModelKeyRef.current) return;
      open.phase = "done";
      setFastEntry({ key, value: open.value });
      return;
    }
    if (open) open.phase = "done";
    readFastState(key, sid);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentFastKey, agentRunning, modelSwitching, propSessionId]);

  /**
   * 세션을 열며 읽은 `/state` 응답에서 Fast 값을 받는다. 읽지 못했으면(`null`) 직접 한 번 읽는다.
   * 그사이 세션이 바뀌었거나 토글·모델 변경이 먼저 값을 정했으면 받지 않는다.
   */
  const adoptSessionFastState = useCallback((sid: string, agentState: { running: boolean; state?: AgentStateResponse } | null) => {
    const open = fastOpenRef.current;
    if (!open || open.sid !== sid || (open.phase !== "awaiting" && open.phase !== "turn") || sessionIdRef.current !== sid) return;
    const value = agentState ? (agentState.running ? readFastModeState(agentState.state) : undefined) ?? null : undefined;
    if (value !== undefined && !fastModelKeyRef.current) {
      // 턴 중에 온 값은 턴이 끝나면 다시 읽으므로 들고 있지 않는다.
      open.value = open.phase === "turn" ? undefined : value;
      open.phase = "hydrating";
      return;
    }
    open.phase = "done";
    const key = fastTarget();
    if (!key) return;
    if (value === undefined) {
      readFastState(key, sid);
      return;
    }
    ++fastGenRef.current;
    setFastEntry({ key, value });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * 번개 토글. 세션이 실제로 가진 상태를 뒤집는다 — 모르면 먼저 그 세션을 띄워 읽는다. 표시는
   * 서버 응답으로만 바꾼다(낙관적으로 켜지 않는다). 새 대화는 세션을 만든 뒤 실제 모델에 건다.
   * 읽는 사이 세션·모델이 바뀌었으면 바꾸지 않는다 — 옛 대상의 값을 새 대상에 뒤집어 쓰지 않는다.
   */
  const handleFastModeToggle = useCallback(async () => {
    const sid = sessionIdRef.current ?? await ensureNewSession();
    // 토글이 값을 직접 읽고 정하므로, 늦게 온 여는 `/state`가 이 결과를 덮지 않는다.
    if (fastOpenRef.current?.sid === sid) fastOpenRef.current.phase = "done";
    const key = fastTarget();
    if (!sid || !key) return;
    const gen = ++fastGenRef.current;
    const stillCurrent = () => fastGenRef.current === gen && fastTarget() === key;
    const settled = (value: FastModeState) => {
      if (stillCurrent()) setFastEntry({ key, value });
    };
    setFastModeBusy(true);
    try {
      let enabled = fastEntry?.key === key ? fastEntry.value?.enabled : undefined;
      if (enabled === undefined) {
        const known = readFastModeState(await sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" }));
        if (!known) throw new Error("Could not read the session's Fast state");
        enabled = known.enabled;
      }
      if (!stillCurrent()) return;
      const next = await sendAgentCommand<{ enabled?: boolean; active?: boolean }>(sid, { type: "set_fast_mode", enabled: !enabled });
      settled({ enabled: next?.enabled === true, active: next?.active === true });
    } catch (e) {
      if (!stillCurrent()) return;
      addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      try {
        settled(readFastModeState(await sendAgentCommand<AgentStateResponse>(sid, { type: "get_state" })) ?? null);
      } catch {
        settled(null);
      }
    } finally {
      setFastModeBusy(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ensureNewSession, fastEntry, addNotice]);

  const handleToolPresetChange = useCallback(async (preset: "none" | "default" | "full") => {
    if (!sessionIdRef.current) {
      if (isNew) setToolPresetState(preset);
      if (!ensuringNewSessionRef.current) return;
    }
    const generation = sessionGenRef.current;
    try {
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      if (!sid || generation !== sessionGenRef.current || sid !== sessionIdRef.current) return;
      await sendAgentCommand(sid, { type: "set_tools", toolNames: getToolNamesForPreset(preset) });
    } catch (e) {
      if (generation === sessionGenRef.current) addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
    }
    if (generation === sessionGenRef.current && sessionIdRef.current) await loadTools(sessionIdRef.current);
  }, [isNew, setToolPresetState, ensuringNewSessionRef, sessionIdRef, sessionGenRef, addNotice, loadTools]);

  return {
    handleModelChange, handleMainPresetChange, handleRoleModelChange, handleCompact, loadModels,
    handleBuiltinSlashCommand, handleThinkingLevelChange, fastMode, handleFastModeToggle, adoptSessionFastState,
    handleToolPresetChange,
  };
}

export type SessionModelControlsApi = ReturnType<typeof useSessionModelControls>;
