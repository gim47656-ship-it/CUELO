import { AccountAvatar } from "../AccountAvatar";
import type { Translate } from "./types";
import { formatMoney } from "./format";

// 번역이 있는 사용량 서비스 오류 코드. 목록 밖의 코드는 원문 그대로 보인다(없는 키를 조회하지 않는다).
export const CREDIT_ERROR_CODES: Record<string, true> = {
  invalid_total: true, invalid_start_date: true, start_date_in_future: true,
  session_scan_failed: true, session_scan_partial: true, internal: true, settings_unreadable: true,
  invalid_balance: true, invalid_observed_at: true, observed_at_in_future: true, routes_unreadable: true,
};
export const CREDIT_PURPOSES: Record<string, true> = { session: true, memory: true, "korean-reply-translation": true };

export function creditReason(t: Translate, code: string | null | undefined, fallback = ""): string {
  if (!code) return fallback;
  return Object.hasOwn(CREDIT_ERROR_CODES, code) ? t(`credits.error.${code}`) : fallback || code;
}

export function CreditRowLine({
  face,
  provider = "hive",
  title,
  model,
  cost,
  costMinimum = false,
  detail,
  t,
}: {
  face: { seed: number; alias: string } | null;
  provider?: string;
  title: string;
  model: string;
  cost: number | null;
  /** 일부 요청 비용이 미상이라 cost가 하한이다. */
  costMinimum?: boolean;
  detail: string;
  t: Translate;
}) {
  return (
    <li className="flex min-w-0 items-start gap-2 py-1.5">
      {face ? <AccountAvatar seed={face.seed} size={28} provider={provider} billingProvider={provider} /> : <span className="w-7 shrink-0" aria-hidden="true" />}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-1.5">
          {title ? <span className="shrink-0 text-[13px] font-medium text-text">{title}</span> : null}
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-text-dim">{model}</span>
          <span className="shrink-0 font-mono text-xs tabular-nums text-text">
            {cost === null ? t("credits.priceUnknown") : `${costMinimum ? "≥" : ""}${formatMoney(cost)}`}
          </span>
        </div>
        <div className="mt-0.5 whitespace-pre-line font-mono text-[11px] tabular-nums text-text-muted">{detail}</div>
      </div>
    </li>
  );
}
