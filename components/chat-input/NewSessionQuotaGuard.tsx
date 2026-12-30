import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { freshUsageReports, type UsageSnapshotController } from "@/hooks/useUsageSnapshot";
import { MAIN_PRESETS, mainPresetSelection, type MainPresetSelection } from "@/lib/hanse-resource-client";
import { evaluateNewSessionQuotaGuard, isQuotaGuardProvider } from "@/lib/new-session-quota-guard";
import styles from "./NewSessionQuotaGuard.module.css";

const key = "omp-web:quota-guard-auto-opus";
const firstCodex = MAIN_PRESETS.find(p => p.provider === "openai-codex" && p.oauthPosition === 0)!;
const labels = { "openai-codex": "Codex", anthropic: "Claude" } as const;
type GuardedProvider = keyof typeof labels;
type Options = {
  eligible: boolean;
  provider?: string;
  modelId?: string;
  automaticModel: boolean;
  usage?: Pick<UsageSnapshotController, "state" | "receivedAt">;
  select: (preset: MainPresetSelection, automatic?: boolean) => Promise<boolean>;
};
type Applied = { alias: string; primaryProvider: GuardedProvider; revertPreset: MainPresetSelection; revertLabel: string };

/** Codex goes back to its first account; Claude goes back to the original model without an account pin. */
function revertTarget(provider: GuardedProvider, modelId: string): Pick<Applied, "revertPreset" | "revertLabel"> {
  if (provider === "openai-codex") return { revertPreset: mainPresetSelection(firstCodex), revertLabel: firstCodex.alias };
  const opus = /^claude-opus-(\d+)-(\d+)$/.exec(modelId);
  const alias = opus ? `Opus ${opus[1]}.${opus[2]}` : modelId;
  return { revertPreset: { alias, provider, modelId }, revertLabel: alias };
}

// ChatWindow is keyed by the draft/session, unlike the start area which can temporarily disappear.
export function useNewSessionQuotaGuard({ eligible, provider, modelId, automaticModel, usage, select }: Options) {
  const { t } = useI18n();
  const [enteredAt] = useState(Date.now);
  const [auto, setAuto] = useState(() => {
    try { return typeof window !== "undefined" && localStorage.getItem(key) === "1"; }
    catch { return false; }
  });
  const [closed, setClosed] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [applied, setApplied] = useState<Applied | null>(null);
  const primary = isQuotaGuardProvider(provider) && modelId ? provider : null;
  const reports = freshUsageReports(usage);
  // After a switch the displayed model is the target, so evaluating again would offer the way back.
  const offer = eligible && primary && !closed && !applied && reports
    ? evaluateNewSessionQuotaGuard(reports, Math.max(enteredAt, usage?.receivedAt ?? enteredAt), primary, modelId)
    : null;
  const decided = useRef(false);
  const manual = () => {
    decided.current = true;
    setClosed(true);
  };
  function preference(value: boolean) {
    decided.current = true;
    try {
      localStorage.setItem(key, value ? "1" : "0");
      setAuto(value);
      setSaveError(null);
    } catch (error) {
      setSaveError(String(error));
    }
  }
  useEffect(() => {
    if (decided.current || !eligible || !primary || !modelId || closed || !automaticModel || !reports) return;
    decided.current = true;
    if (auto && offer) {
      const next = { alias: offer.preset.alias, primaryProvider: primary, ...revertTarget(primary, modelId) };
      void select(offer.preset, true).then(ok => { if (ok) setApplied(next); });
    }
  }, [eligible, primary, modelId, closed, reports, automaticModel, auto, select, offer]);

  const choose = async (preset: MainPresetSelection) => {
    decided.current = true;
    if (await select(preset)) setClosed(true);
  };
  const banner = eligible && !closed && (applied || offer) ? (
    <div className={styles.guard}>
      {applied ? <>
        <span role="status">{t("quota.selected", { provider: labels[applied.primaryProvider], alias: applied.alias })}</span>
        <button type="button" onClick={() => void choose(applied.revertPreset)}>{t("quota.undo", { alias: applied.revertLabel })}</button>
        {auto && <button type="button" onClick={() => preference(false)}>{t("quota.off")}</button>}
      </> : offer && <>
        <span>{offer.count ? t("quota.blocked", { provider: labels[offer.primaryProvider], total: offer.total, count: offer.count }) :
          offer.max === null ? labels[offer.primaryProvider] : t("quota.weekly", { provider: labels[offer.primaryProvider], weekly: offer.max })}
          {" / "}{t("quota.target", { provider: labels[offer.targetProvider], alias: offer.preset.alias, left: offer.left })}</span>
        <button type="button" onClick={() => void choose(offer.preset)}>{t("quota.start", { alias: offer.preset.alias })}</button>
        <label><input type="checkbox" checked={auto} onChange={e => preference(e.target.checked)} />{t("quota.auto")}</label>
      </>}
      {saveError && <span role="alert">{t("credits.saveFailed", { reason: saveError })}</span>}
      <button type="button" aria-label={t("chat.close")} onClick={manual}>×</button>
    </div>
  ) : null;
  return { banner, manual };
}
