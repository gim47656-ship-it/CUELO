"use client";

import type { ReactNode } from "react";
import { useI18n } from "@/hooks/useI18n";
import { composerStatusParts, type ComposerDisplayLevel } from "@/lib/composer-display";
import { ComposerUsageItemView, type ComposerUsageItem } from "../ComposerUsageBand";

/*
 * The one line under the input. Left: the todo summary, then (normal) context use and (detailed) limits, cache hit
 * and output speed. Right: (normal) the `model · effort` chip, (detailed) the Main preset and the Fast state. An
 * unknown number shows nothing. On a narrow line the lowest-priority items drop first (see 10-composer.css).
 */

export interface FastStatus {
  label: string;
  title: string;
  pressed: boolean | undefined;
  disabled: boolean;
  onToggle: () => void;
}

export function ComposerStatusLine({ level, todoSummary, usageItems, modelControl, presetControl, fast }: {
  level: ComposerDisplayLevel;
  todoSummary: ReactNode;
  usageItems: readonly ComposerUsageItem[];
  /** The model picker chip, or null when this level leaves it off the line. */
  modelControl: ReactNode;
  /** The Main preset chip, or null when this level leaves it off the line. */
  presetControl: ReactNode;
  fast: FastStatus | null;
}) {
  const { t } = useI18n();
  const parts = composerStatusParts(level);
  const usage = usageItems.filter((item) => (item.key === "context" ? parts.context : parts.metrics));
  return (
    <div className="composer-status-line" role="group" aria-label={t("composerBar.status")} data-level={level}>
      {todoSummary}
      {usage.map((item) => (
        <ComposerUsageItemView key={item.key} item={item} className={item.key === "context" ? "composer-status-p1" : "composer-status-p3"} />
      ))}
      <span className="composer-status-spacer" />
      {modelControl}
      {presetControl}
      {parts.fastChip && fast && (
        <button
          type="button"
          className="composer-status-chip composer-status-p2"
          aria-pressed={fast.pressed}
          disabled={fast.disabled}
          title={fast.title}
          onClick={fast.onToggle}
        >
          {fast.label}
        </button>
      )}
    </div>
  );
}
