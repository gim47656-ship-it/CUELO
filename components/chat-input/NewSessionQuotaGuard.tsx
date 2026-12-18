import { useEffect, useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useOfficeCharacters } from "@/hooks/useAccountFaces";
import { displayAlias, MAIN_PRESETS, mainPresetSelection, type MainPresetSelection, type UsageReport } from "@/lib/hanse-resource-client";
import { evaluateNewSessionQuotaGuard } from "@/lib/new-session-quota-guard";
import styles from "./NewSessionQuotaGuard.module.css";

const key = "omp-web:quota-guard-auto-opus";
const yuki = MAIN_PRESETS.find(p => p.provider === "openai-codex" && p.oauthPosition === 0)!;
type Options = {
  eligible: boolean;
  codex: boolean;
  automaticModel: boolean;
  reports?: readonly UsageReport[];
  receivedAt?: number;
  select: (preset: MainPresetSelection, automatic?: boolean) => Promise<boolean>;
};

// ChatWindow is keyed by the draft/session, unlike the start area which can temporarily disappear.
export function useNewSessionQuotaGuard({ eligible, codex, automaticModel, reports, receivedAt, select }: Options) {
  const { t } = useI18n();
  useOfficeCharacters();
  const [enteredAt] = useState(Date.now);
  const [auto, setAuto] = useState(() => {
    try { return typeof window !== "undefined" && localStorage.getItem(key) === "1"; }
    catch { return false; }
  });
  const [closed, setClosed] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [applied, setApplied] = useState<string | null>(null);
  const offer = eligible && codex && !closed && reports
    ? evaluateNewSessionQuotaGuard(reports, Math.max(enteredAt, receivedAt ?? enteredAt))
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
    if (decided.current || !eligible || !codex || closed || !automaticModel || !reports) return;
    decided.current = true;
    if (auto && offer) {
      void select(offer.preset, true).then(ok => { if (ok) setApplied(offer.preset.alias); });
    }
  }, [eligible, codex, closed, reports, automaticModel, auto, select, offer]);

  const choose = async (preset: MainPresetSelection) => {
    decided.current = true;
    if (await select(preset)) setClosed(true);
  };
  const banner = eligible && !closed && (applied || (codex && offer)) ? (
    <div className={styles.guard}>
      {applied ? <>
        <span role="status">{t("quota.selected", { alias: displayAlias(applied) })}</span>
        <button type="button" onClick={() => void choose(mainPresetSelection(yuki))}>{t("quota.undo", { alias: displayAlias(yuki.alias) })}</button>
        {auto && <button type="button" onClick={() => preference(false)}>{t("quota.off")}</button>}
      </> : offer && <>
        <span>{offer.count ? t("quota.blocked", { total: offer.total, count: offer.count }) :
          offer.max === null ? "Codex" : t("quota.weekly", { weekly: offer.max })}
          {" / "}{t("quota.claude", { alias: offer.displayAlias, left: offer.left })}</span>
        <button type="button" onClick={() => void choose(offer.preset)}>{t("quota.start", { alias: offer.displayAlias })}</button>
        <label><input type="checkbox" checked={auto} onChange={e => preference(e.target.checked)} />{t("quota.auto")}</label>
      </>}
      {saveError && <span role="alert">{t("credits.saveFailed", { reason: saveError })}</span>}
      <button type="button" aria-label={t("chat.close")} onClick={manual}>×</button>
    </div>
  ) : null;
  return { banner, manual };
}
