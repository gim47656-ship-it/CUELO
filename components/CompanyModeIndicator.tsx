"use client";

import { useCompanyMode } from "@/hooks/useCompanyMode";
import { useI18n } from "@/hooks/useI18n";

/** A mark beside the composer while company mode is on. The composer cannot open settings, so it is not a button. */
export function CompanyModeIndicator() {
  const { t } = useI18n();
  if (!useCompanyMode()) return null;
  const label = t("company.indicator");
  return (
    <span
      role="img"
      aria-label={label}
      title={label}
      style={{ flexShrink: 0, display: "inline-flex", alignItems: "center", justifyContent: "center", width: 24, height: 32, color: "var(--accent)" }}
    >
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 3 5 6v5c0 4.5 3 8.3 7 10 4-1.7 7-5.5 7-10V6l-7-3Z" /><path d="m9 12 2 2 4-4" />
      </svg>
    </span>
  );
}
