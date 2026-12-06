"use client";

import type { ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { BODY_DENSITIES, setBodyDensity, useBodyDensity } from "@/lib/body-density";
import { COMPOSER_DISPLAY_LEVELS, setComposerDisplayLevel, useComposerDisplayLevel } from "@/lib/composer-display";
import {
  setInterimNotesMode,
  setToolRunsDefault,
  useInterimNotesMode,
  useToolRunsDefault,
} from "@/lib/transcript-display";
import styles from "./SettingsConfig.module.css";

function Choice<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div className={styles.seg} role="group" aria-label={label}>
      {options.map((option) => (
        <button key={option.value} type="button" aria-pressed={value === option.value} onClick={() => onChange(option.value)}>
          {option.label}
        </button>
      ))}
    </div>
  );
}

function Row({ name, description, children }: { name: string; description: string; children: ReactNode }) {
  return (
    <div className={styles.settingRow}>
      <div>
        <div className={styles.settingLabel}>{name}</div>
        <div className={styles.settingDescription}>{description}</div>
      </div>
      <div className={styles.settingControl}>{children}</div>
    </div>
  );
}

/** Settings section 입력창·대화: composer detail, tool history, interim notes and body text size. */
export function DisplaySettings() {
  const { t } = useI18n();
  const level = useComposerDisplayLevel();
  const toolRuns = useToolRunsDefault();
  const interim = useInterimNotesMode();
  const density = useBodyDensity();
  return (
    <div className={styles.scrollContent}>
      <h2 className={styles.contentTitle}>{t("displaySettings.title")}</h2>
      <section className={styles.group}>
        <Row name={t("displaySettings.level")} description={t("displaySettings.levelDesc")}>
          <Choice
            label={t("displaySettings.level")}
            value={level}
            options={COMPOSER_DISPLAY_LEVELS.map((value) => ({ value, label: t(`displaySettings.level.${value}`) }))}
            onChange={setComposerDisplayLevel}
          />
        </Row>
        <Row name={t("displaySettings.toolRuns")} description={t("displaySettings.toolRunsDesc")}>
          <Choice
            label={t("displaySettings.toolRuns")}
            value={toolRuns}
            options={[
              { value: "collapsed", label: t("displaySettings.toolRuns.collapsed") },
              { value: "open", label: t("displaySettings.toolRuns.open") },
            ]}
            onChange={setToolRunsDefault}
          />
        </Row>
        <Row name={t("displaySettings.interim")} description={t("displaySettings.interimDesc")}>
          <Choice
            label={t("displaySettings.interim")}
            value={interim}
            options={[
              { value: "fold", label: t("displaySettings.interim.fold") },
              { value: "show", label: t("displaySettings.interim.show") },
            ]}
            onChange={setInterimNotesMode}
          />
        </Row>
        <Row name={t("displaySettings.density")} description={t("displaySettings.densityDesc")}>
          <Choice
            label={t("displaySettings.density")}
            value={density}
            options={BODY_DENSITIES.map((value) => ({ value, label: `${value}px` }))}
            onChange={setBodyDensity}
          />
        </Row>
      </section>
    </div>
  );
}
