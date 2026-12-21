import { cfgEnabledModels } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { createAgentSession, type CreateAgentSessionOptions, getAgentDir, initTheme, SessionManager } from "@oh-my-pi/pi-coding-agent";
import { BUILTIN_TOOL_NAMES } from "@oh-my-pi/pi-coding-agent/tools/builtin-names";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { cfgTaskAgentIdleTtlMs } from "@oh-my-pi/pi-coding-agent/task/settings";
import { randomUUID } from "crypto";
import { resolveVisibleModels } from "../model-scope";
import { selectNewSessionModel } from "../new-session-model";
import { cacheSessionPath } from "../session-reader";
import { createSessionRecallTool } from "../session-recall";
import { bindFinalizeChecksTrust, canonicalProjectKey, discoverCodeWithoutProjectSettingsExtensions, isInsideProject, untrustedProjectSessionOptions } from "../project-trust";
import { labExtensionEntries, recordLabLoadResults, type LabExtensionEntry } from "../plugin-lab";
import { isPathWithinRoots } from "../path-security";
import { isProjectTrustRevokedFor } from "../project-trust-lifecycle";
import { resolveSessionSystemPrompts } from "../session-system-prompt";
import { registerA2uiAgentPrompt, withA2uiAgentPrompt } from "../a2ui/agent-prompt";
import { workContext } from "./work-card";
import { deferTerminalCompaction } from "./terminal-compaction";
import { readConfiguredModelRoleRefs, readDefaultModelRole } from "../model-roles";
import { getOmpRuntime, getSettingsForCwd, recoverMissingModelRefs } from "../omp-runtime";
import { withOpusBuildBudget } from "./opus-budget";
import { registerRootReviver } from "../subagent-revive";
import { AgentSessionLike, ExtensionUiContextLike } from "../omp-types";
import { prepareResumedWorktree } from "../session-worktree/runtime";
import { assertUpdateTurnAdmission } from "./commands";
import { AccountPinError, pinProviderAccount } from "./model-account";
import { TOOL_SELECTION_ENTRY_TYPE, restoreRpcSessionTools, withExtensionTools, restoreThinkingCeiling } from "./tools";
import { PRESET_FULL } from "../tool-presets";
import { labSignatureOf, AgentSessionWrapper } from "./wrapper";
import { getListenerHandovers, getRegistry, getLocks, getClosingSessionIds, trackStartingSession, getRemovingWorktrees, NEW_SESSION_REQUEST_TTL_MS, getNewSessionRequests, notifyRpcSessionStarted } from "./registry";
import type { NewSessionRequestEntry } from "./registry";

const STARTUP_PRESET = "cuelo-startup-preset";

// Only the coding preset is durable. Plugins and MCP tools come from the current registry.
function resumedPreset(manager: SessionManager): string[] | undefined {
  const entry = manager.getEntriesView().findLast((item) => item.type === "custom" &&
    (item.customType === STARTUP_PRESET || item.customType === TOOL_SELECTION_ENTRY_TYPE));
  if (entry?.type !== "custom" || entry.customType !== STARTUP_PRESET || manager.getCueloToolSelection()) return;
  if (!Array.isArray(entry.data) || !entry.data.every((name) => PRESET_FULL.includes(name))) return;
  return entry.data;
}

export interface RpcSessionStartOptions {
  /** A late reply must never mint a replacement transcript at a stale path. */
  requireExistingSession?: true;
  toolNames?: string[];
  /** Hard builtin-only admission policy, unlike the UI's toolNames preset. Re-pass on cold resume. */
  restrictTools?: string[];
  initialModel?: { provider: string; modelId: string };
  thinkingLevel?: ConfiguredThinkingLevel;
  /**
   * 저장 OAuth 계정을 stable storage position으로 지정한다. 세션이 등록·기동되기 전에
   * pin이 걸리므로 첫 명령이 provider에 닿을 때부터 그 계정이 쓰인다.
   */
  accountOauthPosition?: number;
  requireRecommendedModel?: boolean;
}

/**
 * Get or create an AgentSession for the given session.
 * For new sessions (sessionFile === ""), omp generates its own id.
 * New sessions resolve enabledModels before construction so the initial model,
 * thinking pin, and SDK scopedModels share one settings snapshot.
 * Pass options.toolNames to pre-configure a new session's active tools (empty = all disabled).
 */
export async function startRpcSession(
  sessionId: string,
  sessionFile: string,
  cwd: string | undefined,
  options: RpcSessionStartOptions = {},
): Promise<{ session: AgentSessionWrapper; realSessionId: string }> {
  const { initialModel, thinkingLevel, accountOauthPosition } = options;
  const initialTools = sessionFile ? undefined : options.toolNames;
  const restrictTools = options.restrictTools === undefined ? undefined : [...new Set(options.restrictTools)];
  if (restrictTools?.some((name) => !(BUILTIN_TOOL_NAMES as readonly string[]).includes(name))) {
    throw new Error("restrictTools accepts builtin tool names only");
  }
  const registry = getRegistry();
  const locks = getLocks();

  // 삭제가 진행 중인 세션은 다시 띄우지 않는다. 곧 지워질 파일 위에 세션이
  // 생기면 그 세션에서 한 작업이 그대로 사라진다.
  if (getClosingSessionIds().has(sessionId)) {
    throw new Error("Session is closing");
  }

  const existing = registry.get(sessionId);
  if (existing?.isAlive()) {
    if (restrictTools !== undefined && (existing.restrictTools === undefined ||
      restrictTools.length !== existing.restrictTools.length ||
      restrictTools.some((name) => !existing.restrictTools!.includes(name)))) {
      throw new Error("Cannot change a live session's tool admission policy");
    }
    return { session: existing, realSessionId: sessionId };
  }

  const inflight = locks.get(sessionId);
  if (inflight) {
    const result = await inflight;
    if (restrictTools !== undefined && (result.session.restrictTools === undefined ||
      restrictTools.length !== result.session.restrictTools.length ||
      restrictTools.some((name) => !result.session.restrictTools!.includes(name)))) {
      throw new Error("Cannot change a live session's tool admission policy");
    }
    return result;
  }

  assertUpdateTurnAdmission(sessionId);
  const starting = (async () => {
    // Some extensions access the SDK's global theme even outside the terminal UI.
    initTheme({ watch: false });
    const agentDir = getAgentDir();
    const sessionManager = sessionFile
      ? await SessionManager.open(sessionFile, undefined, undefined, options.requireExistingSession ? { throwIfMissing: true } : undefined)
      : (() => {
        if (options.requireExistingSession) throw new Error("Original session is missing");
        if (!cwd) throw new Error("cwd is required for a new session");
        return SessionManager.create(cwd, undefined);
      })();
    if (options.requireExistingSession && sessionManager.getSessionId() !== sessionId) throw new Error("Original session changed");
    const releaseResumeWorktree = sessionFile
      ? await prepareResumedWorktree(sessionManager)
      : undefined;
    const sessionCwd = sessionManager.getCwd();
    const finishStartingSession = trackStartingSession(sessionCwd);

    try {
      if (isPathWithinRoots(canonicalProjectKey(sessionCwd), getRemovingWorktrees())) {
        throw new Error("Worktree is being removed");
      }
      const runtime = await getOmpRuntime();
      const toolNames = sessionFile ? resumedPreset(sessionManager) : initialTools;
      const scoped = await getSettingsForCwd(sessionCwd);
      const settings = scoped === runtime.settings ? await scoped.cloneForCwd(sessionCwd) : scoped;

      // Determine which tools to pass based on requested toolNames.
      let toolsOption: string[] | undefined;
      if (toolNames !== undefined) {
        // toolNames === [] -> "all off" (an empty allow-list disables every tool).
        // Otherwise DO NOT pass a builtin-only allow-list: passing CODING_TOOL_NAMES
        // set allowedToolNames to coding builtins only, which filtered every
        // extension/package-provided tool (e.g. subagents, web access) out of the
        // tool registry — so they were unavailable in CUELO sessions even though the
        // `omp` CLI keeps them. Leaving the allow-list unset lets the SDK register all
        // tools (and activate extension tools); we narrow the ACTIVE set below.
        toolsOption = toolNames.length === 0 ? [] : undefined;
      }
      if (restrictTools !== undefined) toolsOption = restrictTools;

      // Gate untrusted project code so opening a repository in a browser tab does
      // not run its `.omp/extensions`, `.omp/tools`, `.mcp.json` servers, or the
      // extension roots its settings files configure, nor let its settings switch
      // off user-level extensions (see lib/project-trust.ts). Only a gated
      // project pays for the extra discovery, which runs without those roots and
      // drops project-local entries, so user-level extensions keep working;
      // trusted and clean projects take omp's own load path.
      const untrusted = await untrustedProjectSessionOptions(sessionCwd, agentDir, settings, (gatedSettings) =>
        discoverCodeWithoutProjectSettingsExtensions(gatedSettings, sessionCwd),
      );
      // An untrusted project whose settings change `disabledExtensions` gets a private
      // copy without that change; revived children below must read the same copy.
      const sessionSettings = untrusted?.settings ?? settings;

      // Plugin Lab extensions are user-level code like `~/.omp/agent/extensions`: they load for
      // every project. A gated project's preloaded list wins over `additionalExtensionPaths`
      // inside omp, so they join that list there, with the same project-path filter.
      const labEntries = await labExtensionEntries(agentDir).catch((error: unknown) => {
        console.error("[plugin-lab] failed to list lab extensions:", error instanceof Error ? error.message : error);
        return [] as LabExtensionEntry[];
      });
      const labPaths = labEntries.map((entry) => entry.path);
      if (untrusted && labPaths.length > 0) {
        const kept = new Set(untrusted.preloadedExtensionPaths);
        untrusted.preloadedExtensionPaths = [
          ...untrusted.preloadedExtensionPaths,
          ...labPaths.filter((path) => !kept.has(path) && !isInsideProject(path, sessionCwd)),
        ];
      }

      // `SYSTEM.md` / `APPEND_SYSTEM.md` / `TITLE_SYSTEM.md`, resolved against this session's cwd the
      // way the CLI resolves them against its own (lib/session-system-prompt.ts).
      const systemPrompts = await resolveSessionSystemPrompts(sessionCwd);

      const { modelRegistry } = runtime;
      // Every configured role and the explicitly requested model execute through
      // this shared registry — child spawns resolve their model inside the core
      // against it — so repair any of them the process-wide startup discovery left
      // out before this session can resolve one. A registry that has them all pays
      // nothing; only a missing provider fetches, once per window.
      await recoverMissingModelRefs(modelRegistry, [
        ...readConfiguredModelRoleRefs(settings),
        ...(initialModel ? [initialModel] : []),
      ]);
      const scope = await resolveVisibleModels(modelRegistry, cfgEnabledModels.get(settings), settings);
      const defaultRole = readDefaultModelRole(settings);
      // 역할 selector의 effort(`default: anthropic/claude-opus-5:xhigh`)가 새 세션 초기
      // thinking level의 정본이다. 호출자가 모델이나 level을 직접 넘겼으면 그쪽이 이기고,
      // 대화가 이미 있는 세션은 transcript의 thinking_level_change를 따른다. 여기서 싣지
      // 않으면 세션은 설정 기본값(예: auto)으로 열려 역할 selector의 xhigh가 사라진다.
      const roleThinkingLevel = initialModel ? undefined : defaultRole?.thinkingLevel;
      const hasExistingMessages = sessionManager.buildSessionContext().messages.length > 0;
      const initial = selectNewSessionModel(scope, {
        hasExistingMessages,
        ...(initialModel ? { requestedModel: initialModel } : {}),
        ...(defaultRole ? { defaultModel: defaultRole } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(roleThinkingLevel ? { defaultThinkingLevel: roleThinkingLevel } : {}),
      });
      bindFinalizeChecksTrust(sessionManager, sessionCwd, agentDir, untrusted === undefined);
      // A browser-runtime tool context without a bound manager is not a plain CLI call.
      Reflect.set(globalThis, Symbol.for("cuelo.finalizeChecksBrowser"), true);
      const sessionOptions: CreateAgentSessionOptions = {
        // Opening a finished session (SSE, history, cold resume) must not call the model; the
        // wrapper starts hint compression on the first real turn instead.
        deferHintCompression: true,
        cwd: sessionCwd,
        agentDir,
        settings: sessionSettings,
        sessionManager,
        modelRegistry,
        hasUI: true,
        ...(initial.model ? { model: initial.model } : {}),
        ...(initial.thinkingLevel ? { thinkingLevel: initial.thinkingLevel } : {}),
        ...(initial.scopedModels.length > 0 ? { scopedModels: initial.scopedModels } : {}),
        ...(toolsOption !== undefined ? { toolNames: toolsOption, restrictToolNames: true } : {}),
        // Read-only recall of earlier transcripts for this top-level session. The SDK
        // drops explicit custom tools when the tool list is restricted (tools off), and
        // subagents and revived children never inherit them.
        customTools: [createSessionRecallTool()],
        ...(toolsOption === undefined ? { topLevelExtensions: [registerA2uiAgentPrompt, workContext(sessionManager)] } : {}),
        ...(untrusted ?? {}),
        ...(!untrusted && labPaths.length > 0 ? { additionalExtensionPaths: labPaths } : {}),
        // Keep the SDK's templates and place the card instructions after APPEND_SYSTEM.md.
        customSystemPrompt: systemPrompts.systemPrompt,
        appendSystemPrompt: withA2uiAgentPrompt(systemPrompts.appendPrompt, toolsOption === undefined),
        // The CLI hands `TITLE_SYSTEM.md` to the session the same way; without it the
        // core's automatic title uses its bundled prompt without language guidance.
        ...(systemPrompts.titlePrompt ? { titleSystemPrompt: systemPrompts.titlePrompt } : {}),
      };
      // The SDK exposes its agent to IRC before createAgentSession returns.
      // Recheck after startup awaits, before it can publish that raw agent.
      assertUpdateTurnAdmission(sessionManager.getSessionId());
      const { session: inner, eventBus, subagentEventBus, setToolUIContext, extensionsResult } = await createAgentSession(sessionOptions);
      // A lab extension that fails to import or throws in its factory is skipped by omp;
      // its error becomes the plugin's `problem`, and a clean load clears an old one.
      if (labEntries.length > 0 && toolsOption === undefined) {
        const errors = new Map(extensionsResult.errors.map(({ path, error }) => [path, error]));
        void recordLabLoadResults(
          Object.fromEntries(labEntries.map((entry) => [entry.id, errors.get(entry.path) ?? null])),
          agentDir,
        ).catch((error: unknown) => {
          console.error("[plugin-lab] failed to record load results:", error instanceof Error ? error.message : error);
        });
      }

      const session = inner as unknown as AgentSessionLike;
      restoreThinkingCeiling(session);
      const stopResumeToolReplay = await restoreRpcSessionTools(inner, initialTools, restrictTools);
      inner.agent.streamFn = withOpusBuildBudget(inner.agent.streamFn);
      if (restrictTools === undefined) deferTerminalCompaction(inner);

      // If specific tool names were requested (non-empty), set the active tools to the
      // requested builtin coding tools PLUS all extension/package tools, so installed
      // extensions stay usable in CUELO just like in the `omp` CLI.
      if (toolNames && !stopResumeToolReplay && (sessionFile || restrictTools === undefined)) {
        if (toolNames.length > 0 || restrictTools !== undefined) {
          let active = withExtensionTools(session, toolNames);
          if (sessionFile) {
            const enabled = new Set(inner.getEnabledToolNames());
            const mode = sessionManager.getEntriesView().findLast((entry) => entry.type === "mode_change");
            active = active.filter((name) => {
              if (restrictTools !== undefined) return restrictTools.includes(name) && enabled.has(name);
              if (name === "goal" && (mode?.mode === "none" || mode?.mode === "goal_paused")) return false;
              return enabled.has(name) || (inner.hasBuiltInTool(name) && (name === "find" || name === "grep" || name === "goal"));
            });
          }
          await session.setActiveToolsByName(active);
        }
        if (!sessionFile && toolNames.every((name) => PRESET_FULL.includes(name))) {
          sessionManager.appendCustomEntry(STARTUP_PRESET, [...toolNames]);
        }
      }

      const wrapper = new AgentSessionWrapper(session, eventBus, stopResumeToolReplay, restrictTools, agentDir);
      wrapper.projectCodeLoaded = untrusted === undefined;
      // The runtime's shared Settings instance must never carry a per-session takeover override.
      wrapper.sharesRuntimeSettings = sessionSettings === runtime.settings;
      wrapper.labSignature = labSignatureOf(labEntries);
      wrapper.bindToolUiContext(
        setToolUIContext as unknown as (uiContext: ExtensionUiContextLike, hasUI: boolean) => void,
      );
      // 계정 지정은 세션 등록·기동 전에 끝난다. 실패하면 이 세션을 올리지 않고 요청을
      // 실패시킨다 — 첫 명령이 provider에 닿기 전에 정해지고, 다른 계정으로 대체하지 않는다.
      if (accountOauthPosition !== undefined) {
        try {
          const pinProvider = session.model?.provider;
          if (!pinProvider) throw new Error("이 세션의 provider를 알 수 없어 OAuth 계정을 지정하지 못했습니다.");
          if (options.requireRecommendedModel && initialModel && (pinProvider !== initialModel.provider || session.model?.id !== initialModel.modelId)) {
            throw new Error("요청한 모델이 아니어서 OAuth 계정을 지정하지 못했습니다.");
          }
          const pinned = await pinProviderAccount(session, pinProvider, accountOauthPosition);
          if (!pinned.ok) throw new Error(pinned.reason);
        } catch (error) {
          wrapper.destroy("start-aborted");
          throw new AccountPinError(error instanceof Error ? error.message : String(error), { cause: error });
        }
      }
      // When all tools are disabled, clear the system prompt entirely.
      // omp's buildSystemPrompt always produces a non-empty prompt even with no
      // tools; keep this forced after extension discovery and reloads as well.
      if (toolNames?.length === 0) {
        wrapper.setForceEmptySystemPrompt(true);
      }

      const realSessionId = inner.sessionId as string;
      // 기동은 파일 I/O를 여러 번 기다리므로, 그 사이에 삭제가 예약됐을 수 있다.
      // 레지스트리에 넣기 직전(동기 구간)에 다시 확인해 삭제 대상 위에 세션이
      // 남지 않게 한다.
      const closing = getClosingSessionIds();
      if (closing.has(sessionId) || closing.has(realSessionId)) {
        wrapper.destroy("start-aborted");
        throw new Error("Session is closing");
      }
      // 이 세션이 신뢰를 읽은 뒤 해제가 저장됐다면 프로젝트 코드를 실은 채로 등록하지 않는다.
      // 해제 직후의 변경 기록이 있을 때만 저장소를 다시 읽는다.
      if (wrapper.projectCodeLoaded && isProjectTrustRevokedFor(sessionCwd)) {
        wrapper.destroy("start-aborted");
        throw new Error("Project trust was revoked while this session was starting. Please try again.");
      }
      wrapper.start(() => inner.startHintCompression());

      const realSessionFile = inner.sessionFile as string | undefined;
      if (realSessionFile) cacheSessionPath(realSessionId, realSessionFile);

      // 재시작 뒤 Main이 `write agent://<child>`를 보내면 그 child를 이 세션의 문맥으로 되살린다
      // (lib/subagent-revive.ts). 설정은 CLI와 같은 `task.agentIdleTtlMs`를 따른다.
      const unregisterReviver = realSessionFile
        ? registerRootReviver(
          realSessionFile,
          inner.getAgentId() ?? MAIN_AGENT_ID,
          createPersistedSubagentReviverFactory({
            session: inner,
            authStorage: runtime.authStorage,
            modelRegistry,
            settings: sessionSettings,
            enableLsp: toolsOption === undefined,
            eventBus,
            subagentEventBus,
          }),
          () => Math.trunc(Number(cfgTaskAgentIdleTtlMs.get(runtime.settings)) || 0),
        )
        : undefined;
      wrapper.onDestroy(() => {
        unregisterReviver?.();
        registry.delete(realSessionId);
      });
      registry.set(realSessionId, wrapper);
      // A Plugin Lab restart parked the stopped wrapper's open event streams for this id.
      const handover = getListenerHandovers().get(realSessionId);
      if (handover) {
        getListenerHandovers().delete(realSessionId);
        handover.from.handOverListenersTo(wrapper, handover.keepAlive);
      }
      // Passive event streams waiting on this id subscribe now, before the caller can run a turn.
      notifyRpcSessionStarted(realSessionId, wrapper);
      if (sessionId !== realSessionId) notifyRpcSessionStarted(sessionId, wrapper);
      wrapper.beginExtensionBinding({
        forceEmptySystemPrompt: toolNames?.length === 0 ||
          stopResumeToolReplay?.allOff === true,
      });

      return { session: wrapper, realSessionId };
    } finally {
      finishStartingSession();
      releaseResumeWorktree?.();
    }
  })().finally(() => {
    locks.delete(sessionId);
  });

  locks.set(sessionId, starting);
  return starting;
}

/**
 * 새 세션을 시작한다. 서버가 세션을 만든 뒤 응답이 유실되면 클라이언트는 같은
 * `createRequestId`로 다시 보낸다. 그때 세션을 하나 더 만들면 앞의 세션은 확장에
 * session_start까지 보낸 채 idle 종료까지 고아로 남으므로, 같은 키에는 그 요청이 시작한
 * 살아 있는 세션을 돌려준다. 시작이 실패했거나 세션이 이미 닫혔으면 새로 만든다.
 * 키가 없으면 매번 새 세션이다.
 */
export async function startNewRpcSession(
  createRequestId: string | undefined,
  cwd: string,
  options: RpcSessionStartOptions = {},
): Promise<{ session: AgentSessionWrapper; realSessionId: string }> {
  // startRpcSession은 키를 공유하는 동시 호출을 한 세션으로 합치므로 시작 키는 요청마다 새로 만든다.
  const start = () => startRpcSession(`__new__${randomUUID()}`, "", cwd, options);
  if (!createRequestId) return start();

  const requests = getNewSessionRequests();
  const now = Date.now();
  for (const [key, entry] of requests) {
    if (entry.expiresAt <= now) requests.delete(key);
  }

  for (;;) {
    const prior = requests.get(createRequestId);
    if (!prior) break;
    const reused = await prior.starting.catch(() => null);
    if (reused?.session.isAlive()) return reused;
    // 기다리는 사이 다른 재전송이 이미 새로 시작했으면 그쪽을 따른다.
    if (requests.get(createRequestId) === prior) {
      requests.delete(createRequestId);
      break;
    }
  }

  const entry: NewSessionRequestEntry = { starting: start(), expiresAt: now + NEW_SESSION_REQUEST_TTL_MS };
  requests.set(createRequestId, entry);
  entry.starting.catch(() => {
    if (requests.get(createRequestId) === entry) requests.delete(createRequestId);
  });
  return entry.starting;
}
