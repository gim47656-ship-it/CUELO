import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { parse as parseYaml } from "yaml";
import { CHARACTER_ROSTER } from "../hanse-resource-client";
import { AgentSessionLike, SessionOAuthAccountList } from "../omp-types";

export class AccountPinError extends Error {}

/**
 * Anthropic 캐릭터(RIN·MIO)의 실제 OAuth 좌석. 하네스와 같은 `config.yml` `characterSeats`를 읽고,
 * 파일이나 그 캐릭터 키가 없으면 화면 roster의 자리를 그대로 쓴다(undefined). 좌석 번호는 공개 저장소에 적지 않는 운영 정보다.
 * 파일을 읽거나 해석하지 못하거나 좌석 값이 올바르지 않으면 다른 계정을 고정하지 않도록 던진다.
 */
export function characterSeat(alias: string, configPath = join(process.env.PI_CODING_AGENT_DIR || getAgentDir(), "config.yml")): number | undefined {
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const parsed = parseYaml(text.replace(/^\uFEFF/u, "")) as { characterSeats?: unknown } | null;
  const seats = parsed?.characterSeats;
  if (seats === undefined || seats === null) return undefined;
  if (typeof seats !== "object" || Array.isArray(seats)) throw new Error("config.yml characterSeats가 올바르지 않습니다.");
  const value = (seats as Record<string, unknown>)[alias];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(`config.yml characterSeats의 ${alias} 좌석이 올바르지 않습니다.`);
  return value;
}

type ProviderOAuthAccount = SessionOAuthAccountList["accounts"][number];

/** 이 세션에서 `provider`의 저장 OAuth 계정 목록. 화면이 읽는 것과 같은 목록이다. */
async function readProviderAccounts(
  session: AgentSessionLike,
  provider: string,
): Promise<{ ok: true; accounts: ProviderOAuthAccount[] } | { ok: false; reason: string }> {
  const authStorage = session.modelRegistry.authStorage;
  if (!authStorage?.oauth) {
    return { ok: false, reason: "이 세션은 OAuth 계정 목록을 읽을 수 없습니다." };
  }
  try {
    await authStorage.reload?.();
    return { ok: true, accounts: authStorage.oauth.accounts(provider, session.sessionId) };
  } catch (error) {
    return {
      ok: false,
      reason: `계정 목록을 읽지 못했습니다: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * 계정 자리를 바꾸기 전에 되돌릴 상태를 잡는다. 이전 모델의 provider와 바꿀 provider가 다를
 * 수 있으므로 **바꿀 provider**의 선호를 따로 잡는다 — provider가 다르면 이전 provider의
 * 선호는 손대지 않은 채 남으므로 되돌릴 것도 없다.
 */
export interface ProviderAccountSnapshot {
  provider: string;
  credentialId: number | undefined;
  exactLabel?: string;
}

/** 스냅샷 조회 결과. 조회 실패를 "되돌릴 것 없음"으로 뭉개지 않는다. */
type ProviderAccountSnapshotResult =
  | { ok: true; snapshot: ProviderAccountSnapshot }
  | { ok: false; reason: string };

export async function snapshotProviderAccount(
  session: AgentSessionLike,
  provider: string,
): Promise<ProviderAccountSnapshotResult> {
  const listing = await readProviderAccounts(session, provider);
  if (!listing.ok) return { ok: false, reason: listing.reason };
  const credentialId = listing.accounts.find((account) => account.active)?.credentialId;
  const exactLabel = provider === "openai-codex" || provider === "anthropic"
    ? session.modelRegistry.authStorage?.sessions?.exactLabel?.(provider, session.sessionId)
    : undefined;
  if (exactLabel && credentialId === undefined) {
    return { ok: false, reason: `고정된 ${provider === "openai-codex" ? "Codex" : "Anthropic"} 계정을 확인할 수 없습니다.` };
  }
  return { ok: true, snapshot: { provider, credentialId, ...(exactLabel ? { exactLabel } : {}) } };
}

/** 스냅샷 상태로 되돌린다. 이전 선호가 없었으면 pin을 풀어 다음 요청이 다시 고르게 한다. */
export async function restoreProviderAccount(
  session: AgentSessionLike,
  snapshot: ProviderAccountSnapshot | undefined,
): Promise<boolean> {
  if (!snapshot) return false;
  const authStorage = session.modelRegistry.authStorage;
  if (!authStorage) return false;
  try {
    if (snapshot.credentialId !== undefined) {
      return authStorage.sessions?.pin(snapshot.provider, session.sessionId, snapshot.credentialId,
        snapshot.exactLabel ? { exactLabel: snapshot.exactLabel } : undefined) ?? false;
    }
    // release는 고정 계정을 보호한다. 이전에 pin이 없던 세션은 방금 고정한 계정을 일반 선호로 되돌린 뒤 푼다.
    if (snapshot.provider === "openai-codex" || authStorage.sessions?.exactLabel?.(snapshot.provider, session.sessionId)) {
      const current = authStorage.oauth.accounts(snapshot.provider, session.sessionId).find((account) => account.active);
      if (!current) return !authStorage.sessions.exactLabel?.(snapshot.provider, session.sessionId);
      if (authStorage.sessions.exactLabel?.(snapshot.provider, session.sessionId)
        && !authStorage.sessions.pin(snapshot.provider, session.sessionId, current.credentialId)) return false;
    }
    return authStorage.sessions?.release(snapshot.provider, session.sessionId) ?? false;
  } catch {
    return false;
  }
}

/**
 * 자리 번호로 지정한 저장 OAuth 계정을 세션의 선호 계정으로 설정하고, 그 자리가 실제로
 * 설정됐는지 같은 목록을 다시 읽어 확인한다. 자리 이름은 roster의 `oauth-position`이고 pin은
 * durable credential id를 받으므로 화면이 읽는 것과 같은 목록에서 자리를 해석한다. 그 자리가
 * 없거나 설정되지 않으면 실패로 끝내고 다른 계정으로 대체하지 않는다.
 *
 * Codex 캐릭터는 코어가 재시도할 때도 다른 계정으로 넘어가지 않도록 별칭까지 고정한다. Anthropic 캐릭터(RIN·MIO)는
 * 하네스처럼 `characterSeats`의 좌석과 별칭으로 고정한다. 캐릭터 별칭을 검증할 수 없으면 변경하지 않는다.
 */
export async function pinProviderAccount(
  session: AgentSessionLike,
  provider: string,
  oauthPosition: number,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!Number.isSafeInteger(oauthPosition) || oauthPosition < 0) {
    return { ok: false, reason: `OAuth 저장 위치 ${String(oauthPosition)}가 올바르지 않습니다.` };
  }
  if (!session.modelRegistry.authStorage?.sessions) {
    return { ok: false, reason: "이 세션은 OAuth 계정 pin을 지원하지 않습니다." };
  }
  const listing = await readProviderAccounts(session, provider);
  if (!listing.ok) return { ok: false, reason: listing.reason };
  if (listing.accounts.length === 0) return { ok: false, reason: "저장된 OAuth 계정이 없습니다." };
  const sessions = session.modelRegistry.authStorage.sessions;
  const character = provider === "openai-codex" || provider === "anthropic"
    ? CHARACTER_ROSTER.find((entry) => entry.provider === provider && entry.oauthPosition === oauthPosition)?.alias
    : undefined;
  if ((provider === "openai-codex" && !character) || (character && typeof sessions.exactLabel !== "function")) {
    return { ok: false, reason: `${provider === "openai-codex" ? "Codex" : "Anthropic"} OAuth 저장 위치 ${oauthPosition}에 캐릭터를 고정할 수 없습니다.` };
  }
  const exactLabel = character;
  // The screen names the character by its roster slot; the harness seat in config.yml decides the real account.
  let seat = oauthPosition;
  if (provider === "anthropic" && character) {
    try {
      seat = characterSeat(character) ?? oauthPosition;
    } catch (error) {
      return { ok: false, reason: `캐릭터 좌석 설정을 읽지 못해 ${character} 계정을 고정하지 않았습니다: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  const matchesSeat = (candidate: ProviderOAuthAccount, index: number) =>
    (exactLabel || Number.isInteger(candidate.position) ? candidate.position : index) === seat;
  const account = listing.accounts.find(matchesSeat);
  if (!account) {
    return { ok: false, reason: `${provider} OAuth 저장 위치 ${seat}의 계정이 없습니다.` };
  }
  let pinned = false;
  try {
    pinned = sessions.pin(provider, session.sessionId, account.credentialId, exactLabel ? { exactLabel } : undefined)
      && (!exactLabel || sessions.exactLabel(provider, session.sessionId) === exactLabel);
  } catch {
    pinned = false;
  }
  if (!pinned) {
    return {
      ok: false,
      reason: `${provider} OAuth 저장 위치 ${oauthPosition} 계정을 이 세션의 선호 계정으로 설정하지 못했습니다.`,
    };
  }
  const applied = await readProviderAccounts(session, provider);
  const appliedAccount = applied.ok ? applied.accounts.find(matchesSeat) : undefined;
  if (appliedAccount?.active !== true || appliedAccount.credentialId !== account.credentialId) {
    return {
      ok: false,
      reason: `${provider} OAuth 저장 위치 ${oauthPosition}이 이 세션의 선호 계정으로 설정되지 않았습니다.`,
    };
  }
  return { ok: true };
}

/**
 * 프리셋 transaction이 실패했을 때 세 단계를 스냅샷으로 되돌린다. 각 복원의 **실제 결과**를
 * 그대로 돌려주므로 호출자는 되돌아간 것과 안 된 것을 구분해 보고할 수 있다.
 *
 * configured thinking은 모델 복원이 다시 clamp할 수 있으므로 모델 뒤에 되돌리고 값을 확인한다.
 */
export async function rollbackModelTransaction(
  session: AgentSessionLike,
  snapshot: {
    previousModel: AgentSessionLike["model"];
    previousRole: string | undefined;
    previousThinking: string | undefined;
    account: ProviderAccountSnapshot | undefined;
  },
): Promise<{ model: boolean; account: boolean; thinking: boolean }> {
  const model = await restoreModel(session, snapshot.previousModel, snapshot.previousRole);
  const account = snapshot.account === undefined
    ? true
    : await restoreProviderAccount(session, snapshot.account);
  let thinking = true;
  if (snapshot.previousThinking !== undefined && session.configuredThinkingLevel() !== snapshot.previousThinking) {
    try {
      session.setThinkingLevel(snapshot.previousThinking);
    } catch {
      // 아래에서 실제 값으로 판정한다.
    }
    thinking = session.configuredThinkingLevel() === snapshot.previousThinking;
  }
  return { model, account, thinking };
}

/** 복원 결과를 그대로 말로 옮긴다. 실패한 항목이 있으면 성공을 주장하지 않는다. */
export function describeRollback(result: { model: boolean; account: boolean; thinking: boolean }): string {
  const failed: string[] = [];
  if (!result.model) failed.push("모델");
  if (!result.account) failed.push("계정 선호");
  if (!result.thinking) failed.push("thinking 강도");
  return failed.length === 0
    ? "모델·계정·강도를 되돌렸습니다."
    : `${failed.join("·")} 복원에 실패했습니다 — 이전 상태로 돌아가지 않았습니다.`;
}

/** 이 세션에 기록된 마지막 model_change의 role. 되돌릴 때 그 role 기록도 함께 되돌린다. */
export function lastModelChangeRole(session: AgentSessionLike): string | undefined {
  try {
    const branch: unknown = session.sessionManager.getBranch();
    if (!Array.isArray(branch)) return undefined;
    for (let index = branch.length - 1; index >= 0; index -= 1) {
      const entry = branch[index] as { type?: unknown; role?: unknown } | undefined;
      if (entry?.type === "model_change") return typeof entry.role === "string" ? entry.role : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** 방금 바꾼 모델을 스냅샷으로 되돌린다. 아직 그대로면 복원할 것이 없다. */
async function restoreModel(
  session: AgentSessionLike,
  previousModel: AgentSessionLike["model"],
  previousRole: string | undefined,
): Promise<boolean> {
  if (!previousModel) return false;
  const current = session.model;
  if (current?.provider === previousModel.provider && current?.id === previousModel.id) return true;
  try {
    await session.setModel(previousModel, previousRole);
    return true;
  } catch {
    return false;
  }
}
