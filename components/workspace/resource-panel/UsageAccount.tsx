import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { accountIdentities, limitExhausted, providerDisplayName, type AccountIdentity, type ResetRecommendation, type UsageReport } from "@/lib/hanse-resource-client";
import { visibleUsageLimits } from "@/lib/usage-window";
import { ProviderIcon } from "../../models-config/LazyProviderIcon";
import type { CredentialActionKind, CredentialFeedback, Translate } from "./types";
import { buttonClass, groupClass, classNames } from "./styles";
import { formatReset, formatExpiry } from "./format";
import { UsageMeter } from "./UsageMeter";
import { resetRecommendationCopy, earliestResetCredit, anthropicCreditKind } from "./reset";
import { focusResetTrigger, ResetConfirmation } from "./ResetConfirmation";

/** 이 안에 리셋이 들어오면 계정 카드에 보조 배지를 단다. 차단 표시를 대체하지 않는다. */
export const SOON_RESET_MS = 2 * 3_600_000;

export function UsageAccount({
  report,
  brokerOk,
  now,
  active,
  identity,
  recommendation,
  pendingAction,
  feedback,
  onToggle,
  onReset,
  t,
}: {
  report: UsageReport;
  brokerOk: boolean;
  now: number;
  active: boolean;
  /** 목록 전체에서 정한 계정 이름. 단독 렌더에서는 이 계정 하나로 정한다. */
  identity?: AccountIdentity;
  recommendation?: ResetRecommendation;
  pendingAction: CredentialActionKind | null;
  feedback?: CredentialFeedback;
  onToggle: (report: UsageReport) => void;
  onReset: (report: UsageReport, creditId: string) => Promise<void>;
  t: Translate;
}) {
  const metadata = report.metadata ?? {};
  // 목록 단위 배정이 원칙이다. 단독 렌더(단일 계정)에서도 같은 규칙을 그대로 쓴다.
  const who = identity ?? accountIdentities([report])[0];
  const credentialId = report.credentialId;
  const canToggle = Number.isSafeInteger(credentialId) && (credentialId as number) > 0;
  const accountRole = report.accountRole;
  const accountKind = accountRole === "usage-only"
    ? "사용량"
    : accountRole === "control-only"
      ? "계정 제어"
      : metadata.planType;
  const autoBlocked = report.disabled !== true
    && typeof report.autoBlockedUntilMs === "number"
    && report.autoBlockedUntilMs > now;
  const accountState = active ? "active" : report.disabled ? "off" : autoBlocked ? "auto-blocked" : "idle";
  const status = pendingAction === "toggle"
    ? "전환 중…"
    : pendingAction === "reset"
      ? "리셋 사용 중…"
      : !canToggle
        ? accountRole === "usage-only"
          ? "할당량 정보 · 계정 연결 없음"
          : "제어 불가 · credential id 없음"
        : active
          ? "현재 사용 · 이 세션"
          : report.disabled
            ? "꺼둠"
            : autoBlocked
              ? `자동 차단 · ${formatReset(report.autoBlockedUntilMs as number, now)}`
              : accountRole === "control-only"
                ? "로그인 계정 · ON/OFF 제어"
                : "대기";
  const confirmId = useId();
  const detailsId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [resetConfirmation, setResetConfirmation] = useState<{ creditId: string; summary: string } | null>(null);
  const resetTriggerRef = useRef<HTMLButtonElement>(null);
  const confirmPrimaryRef = useRef<HTMLButtonElement>(null);
  const restoreTriggerRef = useRef(false);
  const resetSubmitRef = useRef(false);
  const savedReset = report.provider === "openai-codex" || report.provider === "anthropic" ? report.savedReset : undefined;
  const anthropicCredits = report.provider === "anthropic" && savedReset?.state === "available" ? savedReset.credits : [];
  const nextAnthropicCredit = anthropicCredits.find(credit => credit.id === savedReset?.nextCreditId) ?? null;
  const selectedCredit = report.provider === "openai-codex" ? earliestResetCredit(report) : null;
  const selectedCreditId = selectedCredit?.id ?? null;
  const expiryLabel = formatExpiry(selectedCredit?.expiresAt ?? null, now);
  const count = savedReset?.availableCount;
  const resetValue = !savedReset || savedReset.state === "unavailable"
    ? "확인 불가"
    : savedReset.state === "empty" || count === 0
      ? `없음${savedReset.unconfirmed ? " · 확인 중" : ""}`
      : report.provider === "anthropic"
        ? `${count ?? anthropicCredits.length}개${savedReset.unconfirmed ? " · 확인 중" : ""}`
        : `${count ?? savedReset.credits.length}개${expiryLabel ? ` · ${expiryLabel}` : ""}`;
  const confirmSummary = `저장된 리셋 ${resetValue}`;
  const recommendationText = resetRecommendationCopy(recommendation, now);
  const showResetAction = report.provider === "openai-codex"
    && brokerOk
    && report.disabled !== true
    && savedReset?.state === "available"
    && count !== 0
    && selectedCreditId != null;
  useLayoutEffect(() => {
    if (resetConfirmation) {
      confirmPrimaryRef.current?.focus();
      return;
    }
    if (restoreTriggerRef.current) {
      restoreTriggerRef.current = false;
      focusResetTrigger(resetTriggerRef.current);
    }
  }, [resetConfirmation]);

  useEffect(() => {
    if (pendingAction !== "reset"
      && (report.disabled || !brokerOk || savedReset?.state !== "available")) {
      restoreTriggerRef.current = false;
      setResetConfirmation(null);
    }
  }, [brokerOk, pendingAction, report.disabled, savedReset?.state]);
  const cancelReset = () => {
    restoreTriggerRef.current = true;
    setResetConfirmation(null);
  };
  const submitReset = async () => {
    if (!resetConfirmation || resetSubmitRef.current) return;
    resetSubmitRef.current = true;
    try {
      await onReset(report, resetConfirmation.creditId);
    } finally {
      resetSubmitRef.current = false;
      restoreTriggerRef.current = true;
      setResetConfirmation(null);
    }
  };
  const toggleDetails = () => {
    const next = !detailsOpen;
    setDetailsOpen(next);
    // 펼침을 닫으면 원문은 다시 가린다. 노출 상태는 어디에도 저장하지 않는다.
    if (!next) setRevealed(false);
  };
  const limits = visibleUsageLimits(report);
  const nextReset = limits.reduce<number | null>((soonest, limit) => {
    const at = limit.window?.resetsAt;
    if (typeof at !== "number" || at <= now) return soonest;
    return soonest == null || at < soonest ? at : soonest;
  }, null);
  const stateTone = pendingAction
    ? "pending"
    : active ? "active" : report.disabled ? "off" : autoBlocked ? "blocked" : "idle";

  return (
    <section
      className={classNames("resource-account", groupClass)}
      data-account-state={accountState}
      aria-current={active ? "true" : undefined}
    >
      <div className="resource-account-head flex min-w-0 items-start gap-2.5">
        <ProviderIcon id={report.provider} size={28} />
        <div className="min-w-0 flex-1">
          <h3 className="m-0 flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-sm font-semibold text-text">
            <span>{who.alias}</span>
            <span className="min-w-0 truncate text-xs font-normal text-text-muted">
              {[providerDisplayName(report.provider), accountKind].filter((part) => part && part !== who.alias).join(" · ")}
            </span>
          </h3>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {/* 현재 사용 가능 상태(런타임 사실). 오른쪽 스위치는 사용 설정(사용자 의사)이다 */}
            <span
              className="resource-account-state resource-account-badge"
              data-tone={stateTone}
              role={pendingAction ? "status" : undefined}
            >
              {status}
            </span>
            {nextReset != null && nextReset - now <= SOON_RESET_MS ? (
              <span className="usage-chip">
                {`곧 리셋 · ${formatReset(nextReset, now).replace(/ 후 리셋$/, "")}`}
              </span>
            ) : null}
          </div>
        </div>
        {canToggle ? (
          <span className="resource-account-toggle">
            <span className="resource-account-toggle-label">사용 설정</span>
            <button
              type="button"
              role="switch"
              className={classNames(buttonClass, "resource-account-switch min-w-[3.25rem]")}
              disabled={pendingAction != null || !brokerOk}
              aria-label={`${who.alias} 계정 사용 설정`}
              aria-checked={!report.disabled}
              aria-busy={pendingAction != null || undefined}
              title={!brokerOk ? "제어 서버에 연결할 수 없습니다." : undefined}
              onClick={() => {
                restoreTriggerRef.current = false;
                setResetConfirmation(null);
                onToggle(report);
              }}
            >
              {report.disabled ? "OFF" : "ON"}
            </button>
          </span>
        ) : null}
      </div>
      {report.disabled ? (
        <div className="mt-2 text-xs text-text-muted">다른 계정이 있으면 이 계정을 사용하지 않습니다.</div>
      ) : autoBlocked ? (
        <div className="mt-2 text-xs text-text-muted">
          {(report.limits ?? []).some(limitExhausted)
            ? "한도를 다 써서 코어가 자동으로 차단했습니다."
            : "한도는 남아 있지만 토큰 갱신 실패나 일시 오류로 코어가 잠시 막았습니다. 해제 시각이 지나면 다시 씁니다."}
        </div>
      ) : null}
      {feedback ? (
        <div className="mt-2 text-xs text-text" role={feedback.tone === "error" ? "alert" : "status"}>
          {feedback.message}
        </div>
      ) : null}
      <div id={detailsId} className="resource-account-limits">
        {detailsOpen ? (
          <div className="flex items-baseline justify-between gap-3 py-2">
            <span className="text-xs text-text-muted">계정</span>
            <span className="flex min-w-0 items-baseline gap-2">
              <span className="min-w-0 truncate font-mono text-xs text-text">
                {revealed ? who.raw : who.masked || "—"}
              </span>
              {who.raw ? (
                <button
                  type="button"
                  className="resource-account-reveal"
                  aria-pressed={revealed}
                  onClick={() => setRevealed(!revealed)}
                >
                  {revealed ? "가리기" : "이메일 보기"}
                </button>
              ) : null}
            </span>
          </div>
        ) : null}
        {limits.map((limit) => (
          <UsageMeter key={limit.id} limit={limit} now={now} detailed={detailsOpen} />
        ))}
      </div>
      {limits.length > 0 || who.raw ? (
        <button
          type="button"
          className="resource-account-more"
          aria-expanded={detailsOpen}
          aria-controls={detailsId}
          onClick={toggleDetails}
        >
          {detailsOpen ? "간단히" : "자세히"}
        </button>
      ) : null}
      {report.provider === "openai-codex" || report.provider === "anthropic" ? (
        resetConfirmation ? (
          <ResetConfirmation
            confirmId={confirmId}
            pending={pendingAction === "reset"}
            primaryRef={confirmPrimaryRef}
            summary={resetConfirmation.summary}
            onConfirm={() => { void submitReset(); }}
            onCancel={cancelReset}
          />
        ) : (
          <div
            className="resource-reset mt-3"
            data-reset-state={!brokerOk
              ? "offline"
              : !savedReset || savedReset.state === "unavailable"
                ? "unavailable"
                : savedReset.state === "empty" || count === 0
                  ? "empty"
                  : pendingAction === "reset"
                    ? "pending"
                    : "ready"}
          >
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1.5">
              <div className="flex min-w-[10.5rem] flex-1 items-baseline justify-between gap-x-3">
                <span className="text-xs text-text-muted">저장된 리셋</span>
                <span className={classNames(
                  "font-mono text-xs tabular-nums text-text",
                  recommendation?.reason === "expiring-credit" && "text-warning",
                )}>
                  {resetValue}
                </span>
              </div>
              {showResetAction ? (
                <button
                  ref={resetTriggerRef}
                  type="button"
                  className={classNames(buttonClass, "ml-auto flex-none")}
                  disabled={pendingAction != null}
                  onClick={() => {
                    if (selectedCreditId) setResetConfirmation({ creditId: selectedCreditId, summary: confirmSummary });
                  }}
                >
                  리셋 사용
                </button>
              ) : brokerOk && report.disabled
                && savedReset?.state === "available" ? (
                <span className="ml-auto text-xs text-text-muted">켠 뒤 사용 가능</span>
              ) : null}
            </div>
            {anthropicCredits.length > 0 ? (
              <ul className="resource-reset-credits m-0 mt-1.5 list-none space-y-1 p-0" aria-label="저장된 리셋 종류">
                {anthropicCredits.map((credit) => {
                  const kind = anthropicCreditKind(credit, t);
                  const isNext = credit.id === nextAnthropicCredit?.id;
                  const expiry = formatExpiry(credit.expiresAt, now);
                  const remaining = credit.remainingCount ?? 1;
                  const usable = brokerOk && canToggle && report.disabled !== true && savedReset?.unconfirmed !== true
                    && savedReset?.eligible === true && credit.usable === true && remaining > 0;
                  return (
                    <li
                      key={credit.id}
                      className="flex flex-wrap items-baseline gap-x-2 text-xs"
                      data-reset-next={isNext ? "true" : undefined}
                    >
                      <span className={classNames("font-medium", isNext ? "text-text" : "text-text-muted")}>
                        {remaining > 1 ? `${kind.name} ${remaining}개` : kind.name}
                      </span>
                      {isNext ? <span className="usage-chip">{t("resource.reset.chip.nextUse")}</span> : null}
                      <span className="min-w-0 text-text-muted">
                        {[kind.covers, expiry].filter(Boolean).join(", ")}
                      </span>
                      {usable ? (
                        <button
                          ref={element => {
                            if (element && resetTriggerRef.current?.dataset.creditId === credit.id) resetTriggerRef.current = element;
                          }}
                          data-credit-id={credit.id}
                          type="button"
                          className={classNames(buttonClass, "ml-auto flex-none")}
                          disabled={pendingAction != null}
                          aria-label={`${kind.name}: ${t("resource.reset.use")}`}
                          onClick={event => {
                            resetTriggerRef.current = event.currentTarget;
                            setResetConfirmation({ creditId: credit.id,
                              summary: [t("resource.reset.summary", { name: kind.name }), kind.covers, expiry].filter(Boolean).join(", ") });
                          }}
                        >{t("resource.reset.use")}</button>
                      ) : <span className="ml-auto text-text-muted">{savedReset?.unconfirmed ? "확인 중" : t("resource.reset.unavailable")}</span>}
                    </li>
                  );
                })}
              </ul>
            ) : null}
            {recommendationText ? <p className="m-0 mt-1.5 text-xs leading-5 text-text-muted">{recommendationText}</p> : null}
          </div>
        )
      ) : null}
    </section>
  );
}
