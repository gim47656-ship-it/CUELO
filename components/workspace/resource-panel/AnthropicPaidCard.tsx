import { useId } from "react";
import type { BalanceInput, BalanceWallet, AnthropicPaidWallet, WalletBalance } from "@/lib/api-credits";
import type { Translate } from "./types";
import { touchTargetClass, groupClass, classNames } from "./styles";
import { formatMoney, formatNumber, formatTokens } from "./format";
import { Metric } from "./Primitives";
import { CREDIT_PURPOSES, creditReason, CreditRowLine } from "./CreditRows";
import { BalanceRecord } from "./BalanceCards";

export const COST_CATEGORY_TOKENS = {
  input: "inputTokens", output: "outputTokens", cacheRead: "cacheReadTokens", cacheWrite: "cacheWriteTokens",
} as const;

export function localDate(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** 지금 가진 키로는 잔액을 읽는 공식 API가 없다(2026-11-03 확인). 실제 잔액은 각 콘솔의 결제 화면에서만 볼 수 있다. */
export const BILLING_URLS = {
  hive: "https://portal.deploy.com/",
  exa: "https://dashboard.exa.ai/billing",
  typesafe: "https://console.typesafe.ai/billing",
  anthropic: "https://platform.claude.com/settings/billing",
} as const;

export function BillingLink({ wallet, walletName, t }: { wallet: keyof typeof BILLING_URLS; walletName: string; t: Translate }) {
  return (
    <a
      href={BILLING_URLS[wallet]}
      target="_blank"
      rel="noopener noreferrer"
      className={classNames("inline-flex shrink-0 items-center text-xs text-accent underline-offset-2 hover:underline", touchTargetClass)}
      aria-label={t("credits.billingLinkLabel", { wallet: walletName })}
      data-billing-link={wallet}
    >
      {t("credits.billingLink")} ↗
    </a>
  );
}

/**
 * Anthropic 유료 API 카드. core가 api-key로 나갔다고 기록한 요청만 보이고, 구독(OAuth)·자격 미기록 요청은 수만 보인다.
 * 총액 입력은 없다(사용량은 청구서·잔액 자료가 아니다). 결제 화면 잔액 기록은 사용량과 따로 보인다.
 */
export function AnthropicPaidCard({ wallet, balance, now, onSaveBalance, t }: {
  wallet: AnthropicPaidWallet;
  balance: WalletBalance | null;
  now: number;
  onSaveBalance: (wallet: BalanceWallet, value: BalanceInput | null) => Promise<void>;
  t: Translate;
}) {
  const headingId = useId();
  const scanFailed = wallet.status === "error" && wallet.error !== "session_scan_partial";
  const covered = wallet.coverageSince !== null;
  const spent = wallet.spentUsd === null
    ? t("credits.priceUnknown")
    : `${wallet.spentComplete ? "" : "≥"}${formatMoney(wallet.spentUsd)}`;
  return (
    <section className={groupClass} aria-labelledby={headingId} data-credit-wallet="anthropic">
      <div className="flex min-w-0 items-center gap-2">
        <h3 id={headingId} className="m-0 min-w-0 flex-1 text-sm font-semibold text-text">{t("credits.wallet.anthropic")}</h3>
        <BillingLink wallet="anthropic" walletName={t("credits.wallet.anthropic")} t={t} />
      </div>
      {balance ? <BalanceRecord balance={balance} walletName={t("credits.wallet.anthropic")} now={now} onSave={onSaveBalance} t={t} /> : null}
      <div className={classNames("text-xs text-text-muted", balance ? "mt-2" : "mt-0.5")}>{`${t("credits.scope.anthropic")} · ${t("credits.sinceDefault")}`}</div>
      <p className="m-0 mt-1 text-xs text-text-muted">{t("credits.anthropic.note")}</p>
      {wallet.status === "error" ? (
        <div className="mt-1.5 text-xs text-text" role="alert">{t("credits.walletError", { reason: creditReason(t, wallet.error) })}</div>
      ) : null}
      {!scanFailed ? (
        <p className="m-0 mt-1.5 text-xs text-text" data-anthropic-coverage={covered ? "recorded" : "none"}>
          {covered ? t("credits.anthropic.coverageSince", { date: localDate(wallet.coverageSince!) }) : t("credits.anthropic.noCoverage")}
        </p>
      ) : null}
      {!scanFailed ? (
        <dl className="m-0 mt-1">
          {covered ? <Metric label={t("credits.spent")} value={spent} /> : null}
          <Metric label={t("credits.anthropic.oauthExcluded")} value={t("credits.requests", { count: formatNumber(wallet.oauthRequests) })} />
          {wallet.unattributedRequests > 0 ? (
            <Metric label={t("credits.anthropic.unattributedExcluded")} value={t("credits.requests", { count: formatNumber(wallet.unattributedRequests) })} />
          ) : null}
        </dl>
      ) : null}
      {covered && !scanFailed && wallet.rows.length === 0 ? (
        <p className="m-0 mt-1.5 text-xs text-text-muted">{t("credits.anthropic.none")}</p>
      ) : null}
      {wallet.rows.length > 0 ? (
        <ul className="m-0 mt-1.5 list-none p-0">
          {wallet.rows.map((row) => {
            const part = (key: keyof typeof COST_CATEGORY_TOKENS) => {
              const cost = row.costs[key];
              return `${t(`credits.category.${key}`)} ${formatTokens(row[COST_CATEGORY_TOKENS[key]])} ${cost === null ? t("credits.priceUnknown") : formatMoney(cost)}`;
            };
            const purposes = row.purposes.map((item) => {
              const label = Object.hasOwn(CREDIT_PURPOSES, item.purpose) ? t(`credits.purpose.${item.purpose}`) : item.purpose;
              const cost = item.costUsd === null ? t("credits.priceUnknown") : `${item.unpricedRequests > 0 ? "≥" : ""}${formatMoney(item.costUsd)}`;
              return `${label} ${cost}`;
            });
            const lines = [
              [t("credits.requests", { count: formatNumber(row.requests) }), part("input"), part("output")].join(" · "),
              [part("cacheRead"), part("cacheWrite")].join(" · "),
              purposes.length > 0 ? purposes.join(" · ") : null,
            ].filter(Boolean);
            return (
              <CreditRowLine
                key={row.model}
                face={null}
                title=""
                model={row.model}
                cost={row.costUsd}
                costMinimum={row.unpricedRequests > 0}
                detail={lines.join("\n")}
                t={t}
              />
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
