import { acquire, Acquire, agent, Boot, Start } from "../native/agent";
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
import { labExtensionEntries, recordLabLoadResults, type LabExtensionEntry } from "../plugin-lab";
import { canonicalProjectKey, isPathWithinRoots } from "../path-security";
import { resolveSessionSystemPrompts } from "../session-system-prompt";
import { companyMode } from "../harness-contracts/company-mask";
import { workContext } from "./work-card";
import { deferTerminalCompaction } from "./terminal-compaction";
import { readConfiguredModelRoleRefs, readDefaultModelRole } from "../model-roles";
import { getOmpRuntime, recoverMissingModelRefs } from "../omp-runtime";
import { registerRootReviver } from "../subagent-revive";
import { keepResumedHead } from "../harness-contracts/resumed-head";
import { AgentSessionLike, ExtensionUiContextLike } from "../omp-types";
import { prepareResumedWorktree } from "../session-worktree/runtime";
import { assertUpdateTurnAdmission } from "./commands";
import { AccountPinError, pinProviderAccount } from "./model-account";
import { STARTUP_PRESET, restoreRpcSessionTools, resumedPreset, restoreThinkingCeiling, withExtensionTools } from "./tools";
import { PRESET_FULL } from "../tool-presets";
import { labSignatureOf, AgentSessionWrapper } from "./wrapper";
import { getListenerHandovers, getRegistry, getLocks, getClosingSessionIds, trackStartingSession, getRemovingWorktrees, NEW_SESSION_REQUEST_TTL_MS, getNewSessionRequests, notifyRpcSessionStarted } from "./registry";
import type { NewSessionRequestEntry } from "./registry";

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

  const existing = registry.get(sessionId);
  const inflight = locks.get(sessionId);
  const intent = acquire(getClosingSessionIds().has(sessionId), !!existing?.isAlive(), !!inflight);
  if (intent === Acquire.Closing) throw new Error("Session is closing");
  if (intent !== Acquire.Create) {
    const result = intent === Acquire.Live && existing ? { session: existing, realSessionId: sessionId } : await inflight;
    if (!result) throw new Error("Session start lost its owner");
    const ceiling = result.session.restrictTools;
    if (restrictTools && (!ceiling || restrictTools.length !== ceiling.length || restrictTools.some(name => !ceiling.includes(name)))) {
      throw new Error("Cannot change a live session's tool admission policy");
    }
    return result;
  }

  assertUpdateTurnAdmission(sessionId);
  const starting = (async () => {
    // Some extensions access the SDK's global theme even outside the terminal UI.
    initTheme({ watch: false });
    const agentDir = getAgentDir();
    const vm = agent();
    let facts = (sessionFile ? Start.File : 0) | (options.requireExistingSession ? Start.Existing : 0) |
      (cwd ? Start.Cwd : 0) | (accountOauthPosition !== undefined ? Start.Pin : 0) |
      (restrictTools ? Start.Restricted : 0);
    let sessionManager!: SessionManager;
    let releaseResumeWorktree: (() => void) | undefined;
    let finishStartingSession: (() => void) | undefined;
    const prepare = async () => {
      const sessionCwd = sessionManager.getCwd();
      finishStartingSession = trackStartingSession(sessionCwd);
      if (isPathWithinRoots(canonicalProjectKey(sessionCwd), getRemovingWorktrees())) {
        throw new Error("Worktree is being removed");
      }
      // These reads are independent of SDK construction and each other. Use
      // the same runtime snapshot for the registry and private cwd settings.
      const [runtime, labEntries, systemPrompts] = await Promise.all([
        getOmpRuntime(),
        labExtensionEntries(agentDir).catch((error: unknown) => {
          console.error("[plugin-lab] failed to list lab extensions:", error instanceof Error ? error.message : error);
          return [] as LabExtensionEntry[];
        }),
        resolveSessionSystemPrompts(sessionCwd),
      ]);
      const toolNames = sessionFile ? resumedPreset(sessionManager) : initialTools;
      const settings = await runtime.settings.cloneForCwd(sessionCwd);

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

      const labPaths = labEntries.map((entry) => entry.path);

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
      const hasExistingMessages = !!sessionFile && sessionManager.buildSessionContext().messages.length > 0;
      const initial = selectNewSessionModel(scope, {
        hasExistingMessages,
        ...(initialModel ? { requestedModel: initialModel } : {}),
        ...(defaultRole ? { defaultModel: defaultRole } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(roleThinkingLevel ? { defaultThinkingLevel: roleThinkingLevel } : {}),
      });
      const sessionOptions: CreateAgentSessionOptions = {
        // Opening a finished session (SSE, history, cold resume) must not call the model; the
        // wrapper starts hint compression on the first real turn instead.
        deferHintCompression: true,
        cwd: sessionCwd,
        agentDir,
        settings,
        sessionManager,
        modelRegistry,
        hasUI: true,
        ...(initial.model ? { model: initial.model } : {}),
        ...(initial.thinkingLevel ? { thinkingLevel: initial.thinkingLevel } : {}),
        ...(initial.scopedModels.length > 0 ? { scopedModels: initial.scopedModels } : {}),
        // A restricted session discovers no extensions, so company mode comes with it.
        ...(toolsOption !== undefined ? {
          toolNames: toolsOption, restrictToolNames: true,
          preloadedPreparedExtensions: [{ path: "<company-mode>", resolvedPath: "<company-mode>", factory: companyMode, error: null }],
        } : {}),
        // Read-only recall of earlier transcripts for this top-level session. The SDK
        // drops explicit custom tools when the tool list is restricted (tools off), and
        // subagents and revived children never inherit them.
        customTools: [createSessionRecallTool()],
        ...(toolsOption === undefined ? { topLevelExtensions: [workContext(sessionManager)] } : {}),
        ...(labPaths.length > 0 ? { additionalExtensionPaths: labPaths } : {}),
        // Keep the SDK's templates; the operator's prompt files go in as options.
        customSystemPrompt: systemPrompts.systemPrompt,
        appendSystemPrompt: systemPrompts.appendPrompt,
        // The CLI hands `TITLE_SYSTEM.md` to the session the same way; without it the
        // core's automatic title uses its bundled prompt without language guidance.
        ...(systemPrompts.titlePrompt ? { titleSystemPrompt: systemPrompts.titlePrompt } : {}),
      };
      return { runtime, settings, toolsOption, toolNames, labEntries, sessionOptions };
    };
    let prepared!: Awaited<ReturnType<typeof prepare>>;
    let sdk!: Awaited<ReturnType<typeof createAgentSession>>;
    let session!: AgentSessionLike;
    let wrapper!: AgentSessionWrapper;
    let stopResumeToolReplay: Awaited<ReturnType<typeof restoreRpcSessionTools>>;
    let unregisterReviver: (() => void) | undefined;
    let realSessionId!: string;
    let effect: number = Boot.Begin;
    try {
      for (;;) {
        if (effect === Boot.Bind || effect === Boot.Pin || effect === Boot.ClearPrompt) {
          const closing = getClosingSessionIds();
          facts &= ~(Start.Deleting | Start.Duplicate);
          if (closing.has(sessionId) || closing.has(realSessionId)) facts |= Start.Deleting;
          if (registry.get(realSessionId)?.isAlive()) facts |= Start.Duplicate;
        }
        effect = vm.start_step(effect, facts);
        switch (effect) {
          case -1: throw new Error("Original session is missing");
          case -2: throw new Error("cwd is required for a new session");
          case -3: throw new Error("Original session changed");
          case -4: throw new Error("Session is closing");
          case -5: throw new Error("Session is already registered");
          case Boot.Open:
            sessionManager = await SessionManager.open(sessionFile, undefined, undefined,
              options.requireExistingSession ? { throwIfMissing: true } : undefined);
            if (sessionManager.getSessionId() !== sessionId) facts |= Start.WrongId;
            break;
          case Boot.Create:
            if (cwd === undefined) throw new Error("Missing startup cwd");
            sessionManager = SessionManager.create(cwd, undefined);
            break;
          case Boot.Worktree:
            releaseResumeWorktree = await prepareResumedWorktree(sessionManager);
            break;
          case Boot.Settings:
            prepared = await prepare();
            if (prepared.toolNames) facts |= Start.Preset;
            if (prepared.toolNames?.length === 0) facts |= Start.AllOff;
            break;
          case Boot.Sdk: {
            // The SDK exposes its agent to IRC before createAgentSession returns.
            // Recheck after startup awaits, before it can publish that raw agent.
            assertUpdateTurnAdmission(sessionManager.getSessionId());
            sdk = await createAgentSession(prepared.sessionOptions);
            const { extensionsResult } = sdk;
            const { labEntries, toolsOption } = prepared;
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
            session = sdk.session as unknown as AgentSessionLike;
            break;
          }
          case Boot.Restore:
            if (sessionFile) keepResumedHead(sdk.session);
            restoreThinkingCeiling(session);
            stopResumeToolReplay = await restoreRpcSessionTools(sdk.session, initialTools, restrictTools);
            if (stopResumeToolReplay) facts |= Start.Restored;
            if (restrictTools === undefined) deferTerminalCompaction(sdk.session);
            break;
          case Boot.Activate: {
            const { toolNames } = prepared;
            if (!toolNames) throw new Error("Missing startup tool selection");
            const inner = sdk.session;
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
            break;
          }
          case Boot.Bind: {
            const { settings, runtime, labEntries } = prepared;
            const { eventBus, setToolUIContext } = sdk;
            wrapper = new AgentSessionWrapper(session, eventBus, stopResumeToolReplay, restrictTools, agentDir);
            wrapper.bindModelLoop(sdk.session);
            // The runtime's shared Settings instance must never carry a per-session takeover override.
            wrapper.sharesRuntimeSettings = settings === runtime.settings;
            wrapper.labSignature = labSignatureOf(labEntries);
            wrapper.bindToolUiContext(
              setToolUIContext as unknown as (uiContext: ExtensionUiContextLike, hasUI: boolean) => void,
            );
            realSessionId = sdk.session.sessionId;
            if (sdk.session.sessionFile) facts |= Start.RealFile;
            if (realSessionId !== sessionId) facts |= Start.Alias;
            break;
          }
          case Boot.Pin:
            if (accountOauthPosition === undefined) throw new Error("Missing account position");
            try {
              const pinProvider = session.model?.provider;
              if (!pinProvider) throw new Error("이 세션의 provider를 알 수 없어 OAuth 계정을 지정하지 못했습니다.");
              if (options.requireRecommendedModel && initialModel && (pinProvider !== initialModel.provider || session.model?.id !== initialModel.modelId)) {
                throw new Error("요청한 모델이 아니어서 OAuth 계정을 지정하지 못했습니다.");
              }
              const pinned = await pinProviderAccount(session, pinProvider, accountOauthPosition);
              if (!pinned.ok) throw new Error(pinned.reason);
            } catch (error) {
              throw new AccountPinError(error instanceof Error ? error.message : String(error), { cause: error });
            }
            break;
          case Boot.ClearPrompt:
            wrapper.setForceEmptySystemPrompt(true);
            break;
          case Boot.Start:
            wrapper.start(() => sdk.session.startHintCompression());
            break;
          case Boot.Reviver: {
            const { session: inner, eventBus, subagentEventBus } = sdk;
            const { settings, runtime, toolsOption } = prepared;
            const { modelRegistry } = runtime;
            const realSessionFile = inner.sessionFile;
            if (!realSessionFile) throw new Error("Session file disappeared during startup");
            cacheSessionPath(realSessionId, realSessionFile);
            unregisterReviver = registerRootReviver(
              realSessionFile,
              inner.getAgentId() ?? MAIN_AGENT_ID,
              createPersistedSubagentReviverFactory({
                session: inner,
                authStorage: runtime.authStorage,
                modelRegistry,
                settings,
                enableLsp: toolsOption === undefined,
                eventBus,
                subagentEventBus,
              }),
              () => Math.trunc(Number(cfgTaskAgentIdleTtlMs.get(runtime.settings)) || 0),
            );
            break;
          }
          case Boot.Register: {
            wrapper.onDestroy(() => {
              unregisterReviver?.();
              if (registry.get(realSessionId) === wrapper) registry.delete(realSessionId);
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
            break;
          }
          case Boot.Alias:
            notifyRpcSessionStarted(sessionId, wrapper);
            break;
          case Boot.Extensions:
            wrapper.beginExtensionBinding({
              forceEmptySystemPrompt: !!(facts & Start.AllOff) || stopResumeToolReplay?.allOff === true,
            });
            break;
          case 0: return { session: wrapper, realSessionId };
          default: throw new Error(`Unexpected startup effect: ${effect}`);
        }
      }
    } catch (error) {
      if (wrapper) wrapper.destroy("start-aborted");
      else if (sdk) await sdk.session.dispose();
      else if (sessionManager) await sessionManager.close();
      throw error;
    } finally {
      finishStartingSession?.();
      releaseResumeWorktree?.();
    }
  })().finally(() => {
    if (locks.get(sessionId) === starting) locks.delete(sessionId);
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
  const vm = agent();
  const now = Date.now();
  for (const [key, entry] of requests) {
    if (vm.request_step(1, entry.expiresAt, now) === 2) requests.delete(key);
  }
  for (;;) {
    const prior = requests.get(createRequestId);
    if (!prior) break;
    const reused = await prior.starting.catch(() => null);
    const state = reused?.session.isAlive() ? 2 : requests.get(createRequestId) === prior ? 3 : 4;
    const action = vm.request_step(state, prior.expiresAt, now);
    if (action === 4 && reused) return reused;
    if (action === 2) {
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
