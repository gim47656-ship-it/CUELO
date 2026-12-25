import { ResourceClientError, type CredentialResetResult, type ResetRecommendation, type SessionAccountState, type SavedResetCredit, type UsageReport } from "@/lib/hanse-resource-client";
import type { CredentialFeedback, Translate } from "./types";
import { formatReset, formatExpiry } from "./format";

export function currentCredentialId(accountState: SessionAccountState | null): number | null {
  return accountState?.state === "resolved"
    && accountState.source === "session-pin"
    && Number.isSafeInteger(accountState.credentialId)
    && (accountState.credentialId as number) > 0
    ? accountState.credentialId as number
    : null;
}

export function resetRecommendationCopy(recommendation: ResetRecommendation | undefined, now: number): string | null {
  if (!recommendation) return null;
  if (recommendation.reason === "blocked-account") {
    if (recommendation.scope) {
      return `권고 — ${recommendation.scope}가 소진됐습니다. 저장된 리셋권 사용을 검토하세요.`;
    }
    const wait = typeof recommendation.naturalResetAt === "number"
      ? formatReset(recommendation.naturalResetAt, now).replace(/ 후 리셋$/, "")
      : null;
    return wait
      ? `권고 — 지금 쓸 수 있는 다른 계정이 없고 자연 리셋까지 ${wait} 남았습니다.`
      : "권고 — 지금 쓸 수 있는 다른 계정이 없어 저장된 리셋 사용을 검토하세요.";
  }
  const expiry = formatExpiry(recommendation.expiresAt ?? null, now);
  const expiryPhrase = expiry && expiry !== "만료됨" ? expiry : "곧 만료";
  const usage = typeof recommendation.usedFraction === "number"
    ? ` 현재 ${Math.round(recommendation.usedFraction * 100)}% 소모한 ${recommendation.window === "weekly" ? "주간" : "5시간"} 한도를 초기화할 수 있습니다.`
    : "";
  return `권고 — 리셋 1개가 ${expiryPhrase}됩니다.${usage}`;
}

export function resetFeedback(result: CredentialResetResult, t: Translate, provider: string): CredentialFeedback {
  if (provider === "anthropic" && result.consumedCreditIds?.length) {
    return { tone: "error", message: t("resource.reset.mismatch", {
      requested: result.creditId, consumed: result.consumedCreditIds.join(", "),
    }) };
  }
  switch (result.code) {
    case "reset":
      return { tone: "status", message: "리셋 사용함" };
    case "no_credit":
      return { tone: "status", message: "사용할 수 있는 리셋이 없습니다." };
    case "already_redeemed":
      return { tone: "status", message: "이미 사용된 리셋입니다." };
    case "nothing_to_reset":
      return { tone: "status", message: "지금은 초기화할 한도가 없습니다." };
    case "ineligible":
      return { tone: "status", message: "지금은 이 리셋을 쓸 수 없습니다(한도 미도달 또는 자격 없음)." };
    case "cooldown":
      return { tone: "status", message: "리셋 재사용 대기 중입니다. 잠시 뒤 다시 시도하세요." };
    case "offer_changed":
      return { tone: "status", message: "리셋 목록이 바뀌었습니다. 새로고침 후 다시 시도하세요." };
    case "rate_limited":
      return { tone: "error", message: "리셋 사용 실패: 요청이 많아 잠시 막혔습니다." };
    case "reset_unconfirmed":
      return { tone: "error", message: "이전 리셋 요청 결과를 아직 확인하지 못했습니다. 잠시 뒤 확인하세요." };
    case "no_account":
      return { tone: "error", message: "리셋 사용 실패: 계정을 찾을 수 없습니다." };
    case "account_unavailable":
      return { tone: "error", message: "리셋 사용 실패: 계정에 연결할 수 없습니다." };
    case "credit_list_failed":
      return { tone: "error", message: "리셋 사용 실패: 저장된 리셋 목록을 확인하지 못했습니다." };
    default:
      return result.code.startsWith("http_")
        ? { tone: "error", message: provider === "anthropic"
          ? t("resource.reset.rejection", { code: result.code, reason: result.reason ?? "" })
          : `리셋 사용 실패: 서비스 응답 오류 (${result.code})` }
        : { tone: "error", message: `리셋 사용 실패: ${result.code}` };
  }
}

export function resetErrorFeedback(error: unknown): CredentialFeedback {
  if (error instanceof ResourceClientError) {
    if (error.outcomeUnknown || error.kind === "timeout") {
      return {
        tone: "error",
        message: "적용 여부 확인 필요 — 자동으로 다시 시도하지 않았습니다. 새로고침으로 남은 개수를 확인하세요.",
      };
    }
    switch (error.code) {
      case "account_disabled":
        return { tone: "error", message: "리셋 사용 실패: 꺼둔 계정에서는 사용할 수 없습니다." };
      case "no_account":
        return { tone: "error", message: "리셋 사용 실패: 계정을 찾을 수 없습니다." };
      case "account_unavailable":
        return { tone: "error", message: "리셋 사용 실패: 계정에 연결할 수 없습니다." };
      case "rate_limited":
        return { tone: "error", message: "리셋 사용 실패: 리셋 목록 조회가 요청 한도에 걸렸습니다. 1분쯤 뒤 다시 시도하세요. 리셋은 쓰지 않았습니다." };
      case "credit_list_failed":
        return { tone: "error", message: "리셋 사용 실패: 저장된 리셋 목록을 확인하지 못했습니다." };
      case "credit_unavailable":
        return { tone: "error", message: "리셋 사용 실패: 지금 쓸 수 있는 리셋이 아닙니다. 새로고침으로 목록을 확인하세요." };
      case "attempt_unresolved":
        return { tone: "error", message: "리셋 사용 실패: 같은 리셋의 이전 요청 결과가 확인되지 않아 중복 사용을 막았습니다. 남은 개수를 확인하세요." };
      case "attempt_record_unavailable":
        return { tone: "error", message: "리셋 사용 실패: 서버의 리셋 사용 기록을 읽거나 쓰지 못했습니다. 리셋은 쓰지 않았습니다." };
      case "management_unavailable":
        return { tone: "error", message: "리셋 사용 실패: 서버의 계정 관리 기능에 연결하지 못했습니다." };
      default:
        return { tone: "error", message: `리셋 사용 실패: ${error.message}` };
    }
  }
  return { tone: "error", message: `리셋 사용 실패: ${error instanceof Error ? error.message : String(error)}` };
}

export function earliestResetCredit(report: UsageReport): { id: string; expiresAt: string | null } | null {
  const credits = report.savedReset?.credits ?? [];
  let selected: { id: string; expiresAt: string | null; timestamp: number | null } | null = null;
  for (const credit of credits) {
    if (!credit.id) continue;
    const parsed = credit.expiresAt ? Date.parse(credit.expiresAt) : Number.NaN;
    const timestamp = Number.isFinite(parsed) ? parsed : null;
    if (!selected
      || (timestamp != null && (selected.timestamp == null || timestamp < selected.timestamp))) {
      selected = { id: credit.id, expiresAt: credit.expiresAt, timestamp };
    }
  }
  return selected ? { id: selected.id, expiresAt: selected.expiresAt } : null;
}

/** Names and covered limits come from the grant's normalized clears, never its position. */
export function anthropicCreditKind(credit: SavedResetCredit, t: Translate): { name: string; covers: string | null } {
  const clears = credit.clears ?? [];
  const labels = clears.map(id => {
    switch (id) {
      case "anthropic:5h": return t("resource.reset.window.fiveHour");
      case "anthropic:7d": return t("resource.reset.window.weekly");
      case "anthropic:7d:fable": return t("resource.reset.includedOverage");
      case "anthropic:7d:opus": return `Opus ${t("resource.reset.window.weekly")}`;
      case "anthropic:7d:sonnet": return `Sonnet ${t("resource.reset.window.weekly")}`;
      default: return id;
    }
  });
  const tier = clears.map(id => /^anthropic:7d:(.+)$/.exec(id)?.[1]).find(value => value !== undefined);
  const name = clears.includes("anthropic:7d")
    ? t("resource.reset.name.full")
    : clears.includes("anthropic:7d:fable")
      ? t("resource.reset.name.fable")
      : tier
        ? `${tier === "opus" ? "Opus" : tier === "sonnet" ? "Sonnet" : tier} ${t("resource.reset.name.generic")}`
        : clears.includes("anthropic:5h") ? t("resource.reset.name.fiveHour") : t("resource.reset.name.generic");
  return { name, covers: labels.length ? t("resource.reset.covers", { limits: [...new Set(labels)].join(", ") }) : null };
}
