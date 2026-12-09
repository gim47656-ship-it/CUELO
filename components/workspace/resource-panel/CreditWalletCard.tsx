import { useId, useState } from "react";
import { ActionButton } from "@seed-design/react";
import { creditMeter, creditSettingFromForm, spentIsMinimum, type BalanceInput, type BalanceWallet, type CreditSettingInput, type CreditWalletId, type HiveCreditSetting, type HiveCreditWallet, type WalletBalance } from "@/lib/api-credits";
import { providerAccountFace, providerModelFace, ResourceClientError } from "@/lib/hanse-resource-client";
import type { Translate } from "./types";
import { buttonClass, groupClass, classNames } from "./styles";
import { formatMoney, formatNumber, formatTokens } from "./format";
import { Metric } from "./Primitives";
import { CREDIT_PURPOSES, creditReason, CreditRowLine } from "./CreditRows";
import { BillingLink } from "./AnthropicPaidCard";
import { BalanceRecord } from "./BalanceCards";

export function CreditEditor({
  walletName,
  setting,
  onSave,
  onClose,
  t,
}: {
  walletName: string;
  setting: HiveCreditSetting | null;
  onSave: (value: CreditSettingInput | null) => Promise<void>;
  onClose: () => void;
  t: Translate;
}) {
  const formId = useId();
  const [total, setTotal] = useState(setting ? String(setting.totalUsd) : "");
  const [start, setStart] = useState(setting?.startDate ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputClass = "min-h-8 w-full min-w-0 bg-bg-hover px-2 font-mono text-xs text-text";
  const submit = async (value: CreditSettingInput | null) => {
    setPending(true);
    setError(null);
    try {
      await onSave(value);
      onClose();
    } catch (cause) {
      const code = cause instanceof ResourceClientError ? cause.code : undefined;
      setError(t("credits.saveFailed", {
        reason: creditReason(t, code, cause instanceof Error ? cause.message : String(cause)),
      }));
    } finally {
      setPending(false);
    }
  };
  return (
    <form
      className="mt-2 grid gap-2"
      aria-label={t("credits.formLabel", { wallet: walletName })}
      onSubmit={(event) => {
        event.preventDefault();
        const value = creditSettingFromForm({ totalUsd: total, startDate: start });
        if (!value) {
          setError(t("credits.invalid.total"));
          return;
        }
        void submit(value);
      }}
    >
      <div className="grid grid-cols-2 gap-2">
        <label className="grid gap-1 text-[11px] text-text-muted" htmlFor={`${formId}-total`}>
          {t("credits.totalUsd")}
          <input id={`${formId}-total`} className={inputClass} inputMode="decimal" value={total} onChange={(event) => setTotal(event.target.value)} placeholder="300" required />
        </label>
        <label className="grid gap-1 text-[11px] text-text-muted" htmlFor={`${formId}-start`}>
          {t("credits.startDate")}
          <input id={`${formId}-start`} className={inputClass} type="date" value={start} onChange={(event) => setStart(event.target.value)} required />
        </label>
      </div>
      {error ? <div className="text-xs text-danger" role="alert">{error}</div> : null}
      <div className="flex flex-wrap justify-end gap-1.5">
        {setting ? (
          <button type="button" className={classNames(buttonClass, "me-auto")} disabled={pending} onClick={() => { void submit(null); }}>
            {t("credits.clear")}
          </button>
        ) : null}
        <button type="button" className={buttonClass} disabled={pending} onClick={onClose}>{t("credits.cancel")}</button>
        <button type="submit" className={buttonClass} disabled={pending}>{pending ? t("credits.saving") : t("credits.save")}</button>
      </div>
    </form>
  );
}

export function CreditWalletCard({
  wallet,
  setting,
  balance,
  now,
  onSave,
  onSaveBalance,
  t,
}: {
  wallet: HiveCreditWallet;
  setting: HiveCreditSetting | null;
  balance: WalletBalance | null;
  now: number;
  onSave: (wallet: CreditWalletId, value: CreditSettingInput | null) => Promise<void>;
  onSaveBalance: (wallet: BalanceWallet, value: BalanceInput | null) => Promise<void>;
  t: Translate;
}) {
  const headingId = useId();
  const [editing, setEditing] = useState(false);
  const walletName = t("credits.wallet.hive");
  const meter = creditMeter(wallet);
  const since = wallet.sinceSource === "start-date" ? t("credits.since", { date: wallet.since }) : t("credits.sinceDefault");
  const spent = spentIsMinimum(wallet) ? `≥${formatMoney(wallet.spentUsd)}` : formatMoney(wallet.spentUsd);
  const remaining = wallet.remainingUsd === null
    ? null
    : `${wallet.remainingUpperBound ? "≤" : ""}${formatMoney(Math.max(0, wallet.remainingUsd))}`;
  // 잔액을 낼 수 없는 상태(조회 실패)에서는 0%짜리 막대를 그리지 않는다.
  const pct = meter.spentFraction === null || wallet.remainingUsd === null ? null : Math.round(meter.spentFraction * 100);

  return (
    <section className={groupClass} aria-labelledby={headingId} data-credit-wallet={wallet.wallet}>
      <div className="flex min-w-0 items-center gap-2">
        <h3 id={headingId} className="m-0 min-w-0 flex-1 text-sm font-semibold text-text">{walletName}</h3>
        {!editing ? (
          <ActionButton variant="neutralWeak" size="xsmall" onClick={() => setEditing(true)}>
            {setting ? t("credits.edit") : t("credits.enter")}
          </ActionButton>
        ) : null}
        <BillingLink wallet="hive" walletName={walletName} t={t} />
      </div>
      {balance ? <BalanceRecord balance={balance} walletName={walletName} now={now} onSave={onSaveBalance} t={t} /> : null}
      <div className={classNames("text-xs text-text-muted", balance ? "mt-2" : "mt-0.5")}>{`${t(`credits.scope.${wallet.wallet}`)} · ${since}`}</div>
      {wallet.status === "error" ? (
        <div className="mt-1.5 text-xs text-text" role="alert">{t("credits.walletError", { reason: creditReason(t, wallet.error) })}</div>
      ) : null}
      {pct !== null ? (
        <div className="py-2">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-[13px] text-text-muted">{t("credits.remaining")}</span>
            <span className={classNames("font-mono text-sm font-semibold tabular-nums", meter.tone === "danger" ? "text-danger" : "text-text")}>
              {remaining}
            </span>
          </div>
          <div
            className="relative mt-1 h-3.5 overflow-hidden bg-metric-track"
            role="progressbar"
            aria-label={t("credits.meterLabel", { wallet: walletName })}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
          >
            <div className={classNames("absolute inset-y-0 left-0", meter.tone === "danger" ? "bg-danger" : "bg-metric")} style={{ width: `${pct}%` }} />
          </div>
          <div className="mt-1 text-right text-[11px] text-text-muted tabular-nums">{t("credits.usedPct", { pct })}</div>
        </div>
      ) : null}
      <dl className="m-0 mt-1">
        {wallet.totalUsd !== null ? <Metric label={t("credits.total")} value={formatMoney(wallet.totalUsd)} /> : null}
        <Metric label={t("credits.spent")} value={spent} />
      </dl>
      {!setting && !editing ? <p className="m-0 mt-1.5 text-xs text-text-muted">{t("credits.enterPrompt")}</p> : null}
      {editing ? (
        <CreditEditor walletName={walletName} setting={setting} onSave={(value) => onSave("hive", value)} onClose={() => setEditing(false)} t={t} />
      ) : null}
      {wallet.rows.length > 0 ? (
        <ul className="m-0 mt-1.5 list-none p-0">
          {wallet.rows.map((row) => {
            const face = providerModelFace("hive", row.model) ?? providerAccountFace("hive");
            const purposes = row.purposes.map((item) => {
              const label = Object.hasOwn(CREDIT_PURPOSES, item.purpose) ? t(`credits.purpose.${item.purpose}`) : item.purpose;
              return `${label} ${item.costUsd === null ? t("credits.priceUnknown") : formatMoney(item.costUsd)}`;
            });
            const detail = [
              t("credits.requests", { count: formatNumber(row.requests) }),
              t("credits.tokens", { input: formatTokens(row.inputTokens), output: formatTokens(row.outputTokens) }),
              row.cacheReadTokens > 0 ? t("credits.cacheTokens", { cache: formatTokens(row.cacheReadTokens) }) : null,
            ].filter(Boolean).join(" · ");
            return (
              <CreditRowLine
                key={row.model}
                face={face}
                title={face?.alias ?? row.model}
                model={row.model}
                cost={row.costUsd}
                detail={purposes.length > 0 ? `${detail}\n${purposes.join(" · ")}` : detail}
                t={t}
              />
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
