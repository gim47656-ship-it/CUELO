import { requestEffect, RequestEffect, RequestFact, Route } from "@/lib/native/agent";
import { NextResponse } from "next/server";
import { parseConfiguredThinkingLevel as parseOmpThinkingLevel } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { access } from "fs/promises";
import { allowFileRoot, getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { invalidateSessionListCache } from "@/lib/session-reader";
import { startSessionWithWorktree } from "@/lib/session-worktree/runtime";
import { describeMissingModel } from "@/lib/model-discovery-recovery";
import { readDefaultModelRole } from "@/lib/model-roles";
import { findModelWithRecovery, getOmpRuntime, getSettingsForCwd } from "@/lib/omp-runtime";
import { isRetiredModel } from "@/lib/harness-contracts/retired-providers.mjs";
import { readAgentRequest } from "@/lib/agent-request";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { getUpdateMutationBlock } from "@/lib/update-maintenance";
import { readUsageSnapshot } from "@/lib/services/usage-runtime";
import { evaluateNewSessionQuotaGuard, isQuotaGuardProvider } from "@/lib/new-session-quota-guard";
import type { QuotaGuardResult } from "@/lib/session-worktree/runtime";

async function requireModel(provider: string, modelId: string) {
  if (isRetiredModel(provider, modelId)) throw new Error(`${provider}/${modelId} is no longer offered`);
  const { modelRegistry } = await getOmpRuntime();
  const lookup = await findModelWithRecovery(modelRegistry, provider, modelId, { forceDiscovery: true });
  if (lookup.miss) throw new Error(describeMissingModel(lookup.miss));
}

async function recommend(cwd: string): Promise<QuotaGuardResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reason = "default_model_unavailable";
  try {
    const primary = readDefaultModelRole(await getSettingsForCwd(cwd));
    if (!primary || !isQuotaGuardProvider(primary.provider)) return { applied: false, reason: "no_recommendation" };
    reason = "usage_unavailable";
    const snapshot = await Promise.race([
      readUsageSnapshot(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("usage timeout")), 1500);
      }),
    ]);
    if (snapshot.status !== 200) throw new Error(`usage status ${snapshot.status}`);
    const { reports, stale } = JSON.parse(snapshot.body);
    if (stale) return { applied: false, reason: "usage_unavailable" };
    if (!Array.isArray(reports)) throw new Error("missing usage reports");
    const choice = evaluateNewSessionQuotaGuard(reports, Date.now(), primary.provider, primary.modelId);
    if (!choice) return { applied: false, reason: "no_recommendation" };
    const { preset, left, total, count, max, primaryProvider, targetProvider } = choice;
    reason = "model_unavailable";
    if (preset.oauthPosition === undefined) throw new Error("missing account position");
    await requireModel(preset.provider, preset.modelId);
    return { applied: true, ...preset, oauthPosition: preset.oauthPosition, displayAlias: preset.alias, left, total, count, max, primaryProvider, targetProvider };
  } catch (error) {
    console.warn("[quota-guard] using default", reason, error instanceof Error ? error.message : "unknown error");
    return { applied: false, reason };
  } finally {
    clearTimeout(timer);
  }
}
// omp owns the selector grammar (including abbreviations like "med"); reuse its
// parser so the browser and the CLI accept exactly the same values.
function parseThinkingLevel(value: unknown): ConfiguredThinkingLevel | undefined {
  if (value === undefined) return undefined;
  const parsed = typeof value === "string" ? parseOmpThinkingLevel(value) : undefined;
  if (parsed === undefined) throw new Error(`Invalid thinking level: ${String(value)}`);
  return parsed;
}
// 자리 번호는 저장 순서(0부터)이고, 이름은 roster의 `oauth-position`과 같다. 잘못된 값은
// 조용히 무시하지 않고 요청을 실패시킨다 — 계정 지정을 흉내내지 않는다.
function parseOauthPosition(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid oauthPosition: ${String(value)}`);
  }
  return value;
}
// 응답을 못 받은 클라이언트가 같은 생성 요청을 다시 보낼 때 쓰는 멱등 키.
function parseCreateRequestId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > 128) {
    throw new Error("Invalid createRequestId");
  }
  return value;
}
// POST /api/agent/new  body: { cwd: string; type: string; message?: string; ... }
// Spawns a brand-new pi session. Most calls immediately send the first command;
// type:"ensure_session" only creates the runtime so clients can query commands.
// Returns pi's real session id plus the model/thinking state selected at startup.
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  const maintenance = getUpdateMutationBlock();
  if (maintenance) {
    return NextResponse.json({
      error: `CUELO update ${maintenance.phase}`,
      code: "update_draining",
      accepted: false,
      requestId: maintenance.requestId,
    }, { status: 503 });
  }


  const requestStarted = performance.now();
  let commandType: string | undefined;
  let promptAccepted = false;
  try {
    const read = await readAgentRequest(req);
    if (!read.ok) return read.response;
    const { cwd, ...command } = read.body;
    commandType = command.type;
    const { provider, modelId, toolNames, thinkingLevel, oauthPosition, createRequestId, issue, autoWorktree, useQuotaGuard, ...promptCommand } = command as { provider?: string; modelId?: string; toolNames?: string[]; [key: string]: unknown };
    if (useQuotaGuard !== undefined && typeof useQuotaGuard !== "boolean") {
      return NextResponse.json({ error: "useQuotaGuard must be boolean",
        ...(commandType === "prompt" ? { code: "prompt_rejected", accepted: false } : {}),
      }, { status: 400 });
    }

    if (!cwd || typeof cwd !== "string") {
      return NextResponse.json({
        error: "cwd is required",
        ...(commandType === "prompt"
          ? { code: "prompt_rejected", accepted: false }
          : {}),
      }, { status: 400 });
    }
    if (!(await access(cwd).then(() => true, () => false))) {
      return NextResponse.json({
        error: `Directory does not exist: ${cwd}`,
        ...(commandType === "prompt"
          ? { code: "prompt_rejected", accepted: false }
          : {}),
      }, { status: 400 });
    }
    const allowedRoots = await getAllowedFileRoots();
    if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    if ((provider && !modelId) || (!provider && modelId)) {
      throw new Error("provider and modelId must be provided together");
    }
    const explicitThinkingLevel = parseThinkingLevel(thinkingLevel);
    const explicitOauthPosition = parseOauthPosition(oauthPosition);
    if (explicitOauthPosition !== undefined && !(provider && modelId)) {
      throw new Error("provider and modelId are required to select an account");
    }
    const explicitCreateRequestId = parseCreateRequestId(createRequestId);
    if (autoWorktree !== undefined && typeof autoWorktree !== "boolean") throw new Error("autoWorktree must be boolean");

    // `initialModel` came directly from this request, unlike configured role
    // references recovered during session startup. Give only this explicit
    // selection one forced discovery pass before the normal role-ref flow.
    const facts = (provider && modelId ? RequestFact.Model : 0) |
      (useQuotaGuard === true ? RequestFact.Guard : 0) |
      (promptCommand.type === "ensure_session" ? RequestFact.Ensure : 0);
    let effect = requestEffect(Route.New, RequestEffect.Done, facts);
    let guard: QuotaGuardResult | undefined;
    if (effect === RequestEffect.Model && provider && modelId) {
      await requireModel(provider, modelId);
      if (useQuotaGuard) guard = { applied: false, reason: "explicit_model" };
      effect = requestEffect(Route.New, effect, facts);
    } else if (effect === RequestEffect.Recommend) {
      guard = await recommend(cwd);
      effect = requestEffect(Route.New, effect, facts);
    }
    if (effect !== RequestEffect.Create) throw new Error("Unexpected session creation action");
    const { session, realSessionId, cwd: effectiveCwd, worktree, quotaGuard, oauthPosition: pinned } = await startSessionWithWorktree(explicitCreateRequestId, cwd, {
      ...(toolNames ? { toolNames } : {}),
      ...(provider && modelId ? { initialModel: { provider, modelId } } : {}),
      ...(explicitThinkingLevel ? { thinkingLevel: explicitThinkingLevel } : {}),
      ...(explicitOauthPosition !== undefined ? { accountOauthPosition: explicitOauthPosition } : {}),
    }, { issue, autoWorktree: autoWorktree as boolean | undefined }, guard);
    const selection = { oauthPosition: pinned, quotaGuard: useQuotaGuard === true ? quotaGuard : undefined };

    // Keep the files-route allowed-roots cache (see app/api/files/[...path]/route.ts)
    // in sync so the new cwd is immediately readable via /api/files. Without this,
    // a file request under a brand-new cwd would 403 for up to the cache TTL.
    allowFileRoot(effectiveCwd);
    invalidateSessionListCache();

    effect = requestEffect(Route.New, effect, facts);
    if (effect !== RequestEffect.State) throw new Error("Unexpected session state action");
    const state = await session.send({ type: "get_state" }) as {
      model?: { id: string; provider: string };
      thinkingLevel?: string;
      configuredThinkingLevel?: string;
    };

    const sessionReady = performance.now();
    effect = requestEffect(Route.New, effect, facts);
    const result = effect === RequestEffect.Send ? await session.send(promptCommand) : null;
    promptAccepted = effect === RequestEffect.Send && promptCommand.type === "prompt";
    const completed = performance.now();

    return NextResponse.json({
      success: true,
      sessionId: realSessionId,
      ...selection,
      cwd: effectiveCwd,
      worktree,
      data: result,
      model: state.model
        ? { provider: state.model.provider, modelId: state.model.id }
        : null,
      thinkingLevel: state.thinkingLevel,
      configuredThinkingLevel: state.configuredThinkingLevel,
    }, { headers: {
      "Server-Timing": `session_prepare;dur=${(sessionReady - requestStarted).toFixed(2)}` +
        (effect === RequestEffect.Send
          ? `, command_accept;dur=${(completed - sessionReady).toFixed(2)}, request;dur=${(completed - requestStarted).toFixed(2)}` : ""),
    } });
  } catch (error) {
    return NextResponse.json({
      error: error instanceof Error ? error.message : String(error),
      ...(commandType === "prompt" && !promptAccepted
        ? { code: "prompt_rejected", accepted: false }
        : {}),
    }, { status: 500 });
  }
}
