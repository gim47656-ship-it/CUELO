import { useId, useLayoutEffect, useRef, useState } from "react";
import { ActionButton } from "@seed-design/react";
import { balanceFromForm, localDateTimeInput, type BalanceInput, type BalanceWallet, type RecordedBalance, type WalletBalance } from "@/lib/api-credits";
import { MAIN_PRESETS, ResourceClientError } from "@/lib/hanse-resource-client";
import { AccountAvatar } from "../AccountAvatar";
import type { Translate } from "./types";
import { buttonClass, touchTargetClass, groupClass, classNames } from "./styles";
import { creditReason } from "./CreditRows";
import { BillingLink } from "./AnthropicPaidCard";

export function formatLocalTime(ms: number): string {
  return localDateTimeInput(ms).replace("T", " ");
}

export function balanceAge(t: Translate, observedAt: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - observedAt) / 60_000));
  if (minutes < 1) return t("credits.balance.age.now");
  if (minutes < 60) return t("credits.balance.age.minutes", { count: minutes });
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? t("credits.balance.age.hours", { count: hours }) : t("credits.balance.age.days", { count: Math.floor(hours / 24) });
}

export type BalanceField = "amount" | "observedAt" | "form";

export function BalanceEditor({
  walletName,
  recorded,
  onSave,
  onClose,
  t,
}: {
  walletName: string;
  recorded: RecordedBalance | null;
  onSave: (value: BalanceInput | null) => Promise<void>;
  onClose: () => void;
  t: Translate;
}) {
  const formId = useId();
  const [amount, setAmount] = useState(recorded ? String(recorded.amountUsd) : "");
  // 고칠 때는 처음 확인한 시각을 그대로 둔다. 다시 확인했으면 사용자가 시각을 바꾼다.
  const [observedAt, setObservedAt] = useState(() => localDateTimeInput(recorded?.observedAt ?? Date.now()));
  const [pending, setPending] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<BalanceField, string>>>({});
  const inputClass = "min-h-8 w-full min-w-0 bg-bg-hover px-2 font-mono text-xs text-text pointer-coarse:min-h-11 max-sm:min-h-11";
  const ids = { amount: `${formId}-amount`, observedAt: `${formId}-observed`, hint: `${formId}-hint`,
    amountError: `${formId}-amount-error`, observedAtError: `${formId}-observed-error` };
  const submit = async (value: BalanceInput | null) => {
    setPending(true);
    setErrors({});
    try {
      await onSave(value);
      onClose();
    } catch (cause) {
      const code = cause instanceof ResourceClientError ? cause.code : undefined;
      const reason = creditReason(t, code, cause instanceof Error ? cause.message : String(cause));
      const field: BalanceField = code === "invalid_balance" ? "amount"
        : code === "invalid_observed_at" || code === "observed_at_in_future" ? "observedAt" : "form";
      setErrors({ [field]: field === "form" ? t("credits.saveFailed", { reason }) : reason });
    } finally {
      setPending(false);
    }
  };
  return (
    <form
      className="mt-2 grid gap-2"
      aria-label={t("credits.balance.formLabel", { wallet: walletName })}
      // 빈 칸도 브라우저 말풍선이 아니라 칸 아래 오류(aria-describedby)로 알린다.
      noValidate
      // 전역 단축키는 window capture 단계에서 Escape를 먼저 받아 리소스 화면을 닫는다. 이 표시가 있으면 편집 칸이 Escape를 받는다.
      data-dismissible-layer
      onKeyDown={(event) => {
        if (event.key === "Escape" && !pending) {
          event.preventDefault();
          onClose();
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        const parsed = balanceFromForm({ amountUsd: amount, observedAt });
        if ("error" in parsed) {
          setErrors({ [parsed.error]: t(parsed.error === "amount" ? "credits.invalid.amount" : "credits.invalid.observedAt") });
          return;
        }
        void submit(parsed.value);
      }}
    >
      <div className="grid gap-1">
        <label className="text-[11px] text-text-muted" htmlFor={ids.amount}>{t("credits.balance.amount")}</label>
        <input
          id={ids.amount}
          className={inputClass}
          inputMode="decimal"
          autoComplete="off"
          value={amount}
          onChange={(event) => setAmount(event.target.value)}
          aria-invalid={errors.amount ? true : undefined}
          aria-describedby={errors.amount ? ids.amountError : undefined}
          autoFocus
          required
        />
        {errors.amount ? <p id={ids.amountError} className="m-0 text-xs text-danger" role="alert">{errors.amount}</p> : null}
      </div>
      <div className="grid gap-1">
        <label className="text-[11px] text-text-muted" htmlFor={ids.observedAt}>{t("credits.balance.observedAt")}</label>
        <input
          id={ids.observedAt}
          className={inputClass}
          type="datetime-local"
          value={observedAt}
          onChange={(event) => setObservedAt(event.target.value)}
          aria-invalid={errors.observedAt ? true : undefined}
          aria-describedby={errors.observedAt ? ids.observedAtError : ids.hint}
          required
        />
        {errors.observedAt
          ? <p id={ids.observedAtError} className="m-0 text-xs text-danger" role="alert">{errors.observedAt}</p>
          : <p id={ids.hint} className="m-0 text-[11px] text-text-muted">{t("credits.balance.observedAtHint")}</p>}
      </div>
      {errors.form ? <div className="text-xs text-danger" role="alert">{errors.form}</div> : null}
      <div className="flex flex-wrap justify-end gap-1.5">
        {recorded ? (
          <button type="button" className={classNames(buttonClass, touchTargetClass, "me-auto")} disabled={pending} onClick={() => { void submit(null); }}>
            {t("credits.clear")}
          </button>
        ) : null}
        <button type="button" className={classNames(buttonClass, touchTargetClass)} disabled={pending} onClick={onClose}>{t("credits.cancel")}</button>
        <button type="submit" className={classNames(buttonClass, touchTargetClass)} disabled={pending}>{pending ? t("credits.saving") : t("credits.save")}</button>
      </div>
    </form>
  );
}

/**
 * 결제 화면에서 보고 적은 잔액. 추정 잔액과 섞지 않으려고 "직접 기록" 표시와 확인 시각을 늘 함께 보인다.
 * 기록이 없으면 0이 아니라 "기록된 잔액 없음"이다.
 */
export function BalanceRecord({
  balance,
  walletName,
  now,
  onSave,
  t,
}: {
  balance: WalletBalance;
  walletName: string;
  now: number;
  onSave: (wallet: BalanceWallet, value: BalanceInput | null) => Promise<void>;
  t: Translate;
}) {
  const [editing, setEditing] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const recorded = balance.recorded;
  // 편집 칸이 닫혀 버튼이 다시 그려진 바로 그 커밋에서 초점을 돌려준다. 다음 프레임에 미루면 그 전에 커밋되지 않아 초점이 body로 빠질 때가 있었다(30163 실측 3번 중 1번).
  const returnFocus = useRef(false);
  useLayoutEffect(() => {
    if (editing || !returnFocus.current) return;
    returnFocus.current = false;
    toggleRef.current?.focus();
  }, [editing]);
  const close = () => {
    returnFocus.current = true;
    setEditing(false);
  };
  const evidence = balance.evidence === "unverified"
    ? t("credits.evidence.unverified")
    : balance.lastPaidUseAt !== null ? t("credits.evidence.lastPaidUse", { time: formatLocalTime(balance.lastPaidUseAt) }) : null;
  return (
    <div data-balance-source={balance.source} data-balance-state={recorded ? "recorded" : "unknown"}>
      <p className="m-0 mt-0.5 text-xs text-text-muted" data-balance-evidence={balance.evidence}>
        {t(`credits.route.${balance.wallet}`)}
        {balance.requests != null ? <> · {t("credits.requests", { count: balance.requests })}</> : null}
        {evidence ? <><br />{evidence}</> : null}
      </p>
      <div className="mt-2 flex min-w-0 items-baseline justify-between gap-2">
        <span className="min-w-0 text-[13px] text-text-muted">
          {t("credits.balance.label")}
          <span className="ms-1.5 rounded-[var(--radius-control)] bg-bg-hover px-1 text-[11px]">{t("credits.balance.source")}</span>
        </span>
        {recorded ? (
          <span className="shrink-0 font-mono text-sm font-semibold tabular-nums text-text" data-balance-amount>
            {`$${recorded.amountUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
          </span>
        ) : (
          <span className="shrink-0 text-xs text-text-muted">{t("credits.balance.none")}</span>
        )}
      </div>
      <div className="mt-1 flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
        {recorded ? (
          <time className="min-w-0 text-[11px] tabular-nums text-text-muted" dateTime={new Date(recorded.observedAt).toISOString()}>
            {`${t("credits.balance.observed", { time: formatLocalTime(recorded.observedAt) })} · ${balanceAge(t, recorded.observedAt, now)}`}
          </time>
        ) : <span />}
        {!editing ? (
          <ActionButton ref={toggleRef} variant="neutralWeak" size="xsmall" className={touchTargetClass} onClick={() => setEditing(true)}
            aria-label={`${walletName} ${recorded ? t("credits.balance.edit") : t("credits.balance.record")}`}>
            {recorded ? t("credits.balance.edit") : t("credits.balance.record")}
          </ActionButton>
        ) : null}
      </div>
      {editing ? (
        <BalanceEditor walletName={walletName} recorded={recorded} onSave={(value) => onSave(balance.wallet, value)} onClose={close} t={t} />
      ) : null}
    </div>
  );
}

/** 잔액은 결제 화면에서 확인한 값만 표시한다. */
export function BalanceOnlyCard({ balance, now, onSaveBalance, t }: {
  balance: WalletBalance & { wallet: "deepseek" | "exa" | "typesafe" };
  now: number;
  onSaveBalance: (wallet: BalanceWallet, value: BalanceInput | null) => Promise<void>;
  t: Translate;
}) {
  const headingId = useId();
  const walletName = t(`credits.wallet.${balance.wallet}`);
  const preset = MAIN_PRESETS.find((entry) => entry.provider === balance.wallet);
  return (
    <section className={groupClass} aria-labelledby={headingId} data-credit-wallet={balance.wallet}>
      <div className="flex min-w-0 items-center gap-2">
        {preset ? <AccountAvatar seed={preset.seed} size={28} provider={preset.provider} /> : null}
        <h3 id={headingId} className="m-0 min-w-0 flex-1 text-sm font-semibold text-text">{walletName}</h3>
        <BillingLink wallet={balance.wallet} walletName={walletName} t={t} />
      </div>
      <BalanceRecord balance={balance} walletName={walletName} now={now} onSave={onSaveBalance} t={t} />
    </section>
  );
}
