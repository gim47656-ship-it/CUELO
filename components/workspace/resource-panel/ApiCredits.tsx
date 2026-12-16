import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useNow } from "@/hooks/useNow";
import type { ApiCreditsSnapshot, BalanceInput, BalanceWallet, CreditSettingInput, CreditWalletId, WalletBalance } from "@/lib/api-credits";
import { loadApiCredits, saveApiCreditBalance, saveApiCreditSetting } from "@/lib/hanse-resource-client";
import type { PanelState, Translate } from "./types";
import { noticeClass, classNames } from "./styles";
import { creditReason } from "./CreditRows";
import { CreditWalletCard } from "./CreditWalletCard";
import { AnthropicPaidCard } from "./AnthropicPaidCard";
import { BalanceOnlyCard } from "./BalanceCards";

/** 순수 표시부. 테스트는 이 함수에 번역 함수와 상태를 직접 넣는다. */
export function ApiCreditsCards({
  state,
  loading,
  now,
  onSave,
  onSaveBalance,
  t,
}: {
  state: PanelState<ApiCreditsSnapshot>;
  loading: boolean;
  /** 기록 경과 시간을 잴 현재 시각. 기록 시각(observedAt)은 바꾸지 않는다. */
  now: number;
  onSave: (wallet: CreditWalletId, value: CreditSettingInput | null) => Promise<void>;
  onSaveBalance: (wallet: BalanceWallet, value: BalanceInput | null) => Promise<void>;
  t: Translate;
}) {
  const data = state.data;
  // 잔액 목록은 지금 쓰는 지갑만 담는다. Hive·Anthropic의 기존 추정·사용량 카드는 목록과 상관없이 그대로 두고, 목록에 있을 때만 잔액 기록을 붙인다.
  // 옛 서버 응답이거나 설정 경로를 못 읽었으면 잔액 칸 없이 예전 두 카드만 보인다.
  const listed = new Map((data?.balances && !data.balancesError ? data.balances : []).map((balance) => [balance.wallet, balance]));
  const balanceOnly = (wallet: "deepseek" | "exa" | "typesafe") => {
    const balance = listed.get(wallet);
    return balance ? <BalanceOnlyCard balance={balance as WalletBalance & { wallet: typeof wallet }} now={now} onSaveBalance={onSaveBalance} t={t} /> : null;
  };
  const cards = data ? (
    <>
      {balanceOnly("deepseek")}
      <CreditWalletCard wallet={data.hive} setting={data.settings.hive} balance={listed.get("hive") ?? null} now={now} onSave={onSave} onSaveBalance={onSaveBalance} t={t} />
      {balanceOnly("exa")}
      {balanceOnly("typesafe")}
      {data.anthropic ? <AnthropicPaidCard wallet={data.anthropic} balance={listed.get("anthropic") ?? null} now={now} onSaveBalance={onSaveBalance} t={t} /> : null}
    </>
  ) : null;
  return (
    <>
      <h2 className="resource-group-heading">{t("credits.heading")}</h2>
      <p className={classNames("m-0", noticeClass, "text-text-muted")}>{t("credits.estimateNote")}</p>
      {loading && state.status === "idle" ? <div className="p-4 text-sm text-text-muted" role="status">{t("credits.loading")}</div> : null}
      {state.status === "error" || state.status === "stale" ? (
        <div className={classNames(noticeClass, "bg-[var(--danger-soft)] text-text")} role="alert">{t("credits.loadFailed", { reason: state.error.message })}</div>
      ) : null}
      {data?.settingsError ? <div className={classNames(noticeClass, "bg-[var(--danger-soft)] text-text")} role="alert">{t("credits.settingsError")}</div> : null}
      {data?.balancesError ? (
        <div className={classNames(noticeClass, "bg-[var(--danger-soft)] text-text")} role="alert">{creditReason(t, data.balancesError)}</div>
      ) : null}
      {cards}
    </>
  );
}

export function ApiCreditsView({ refreshToken }: { refreshToken: number }) {
  const { t } = useI18n();
  const [state, setState] = useState<PanelState<ApiCreditsSnapshot>>({ status: "idle", data: null, error: null });
  const [loading, setLoading] = useState(false);
  const stateRef = useRef(state);
  const controllerRef = useRef<AbortController | null>(null);
  stateRef.current = state;

  const load = useCallback(async (refresh: boolean) => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    const result = await loadApiCredits({ refresh, previous: stateRef.current.data, signal: controller.signal });
    if (controllerRef.current !== controller || controller.signal.aborted) return;
    setState(result);
    setLoading(false);
  }, []);

  useEffect(() => {
    void load(refreshToken > 0);
  }, [load, refreshToken]);

  useEffect(() => () => controllerRef.current?.abort(), []);

  const save = useCallback(async (wallet: CreditWalletId, value: CreditSettingInput | null) => {
    await saveApiCreditSetting(wallet, value);
    await load(false);
  }, [load]);

  const saveBalance = useCallback(async (wallet: BalanceWallet, value: BalanceInput | null) => {
    await saveApiCreditBalance(wallet, value);
    await load(false);
  }, [load]);

  // 기록 경과 시간("n분 전")은 화면을 열어 둔 동안에도 흐른다.
  const now = useNow(60_000);
  return <ApiCreditsCards state={state} loading={loading} now={now} onSave={save} onSaveBalance={saveBalance} t={t} />;
}
