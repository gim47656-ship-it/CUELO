"use client";

import { useI18n } from "@/hooks/useI18n";
import shared from "../SettingsConfig.module.css";
import { navGroupLabelStyle } from "./AddProviderPicker";
import { ProviderIcon } from "./LazyProviderIcon";
import type { ApiKeyProvider, OAuthProvider, ProviderEntry, Selection } from "./types";

/** Left-panel tree: model roles, signed-in accounts and custom providers with their models. */
export function ModelsNavList({ selection, select, activeOAuth, activeApiKey, providers, loading, addModel }: {
  selection: Selection | null;
  select: (next: Selection | null) => void;
  activeOAuth: OAuthProvider[];
  activeApiKey: ApiKeyProvider[];
  providers: [string, ProviderEntry][];
  loading: boolean;
  addModel: (providerName: string) => void;
}) {
  const { t } = useI18n();
  return (
    <>
      {/* omp routes work by role; keep that the first thing in the panel. */}
      <div role="group" aria-labelledby="models-nav-roles">
      <div id="models-nav-roles" style={navGroupLabelStyle}>{t("models.navGroupRoles")}</div>
      <button
        type="button"
        className={`models-nav-row ${shared.navRow}`}
        aria-current={selection?.type === "roles" ? "true" : undefined}
        onClick={() => select({ type: "roles" })}
        style={{ gap: 7, padding: "5px 8px" }}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" style={{ color: "var(--text-muted)", flexShrink: 0 }}>
          <line x1="4" y1="7" x2="20" y2="7" /><circle cx="9" cy="7" r="2.2" />
          <line x1="4" y1="17" x2="20" y2="17" /><circle cx="15" cy="17" r="2.2" />
        </svg>
        <span style={{ fontSize: 12, color: "var(--text)", flex: 1 }}>{t("roles.title")}</span>
      </button>
      </div>
      <div style={{ height: 8 }} />

      {(activeOAuth.length > 0 || activeApiKey.length > 0) && (
        <div id="models-nav-accounts" style={navGroupLabelStyle}>{t("models.navGroupAccounts")}</div>
      )}

      {/* Active OAuth subscriptions */}
      {activeOAuth.map((p) => {
        const isSelected = selection?.type === "oauth" && selection.providerId === p.id;
        return (
          <button
            type="button"
            className={`models-nav-row ${shared.navRow}`}
            key={p.id}
            aria-current={isSelected ? "true" : undefined}
            onClick={() => select({ type: "oauth", providerId: p.id })}
            style={{ gap: 7, padding: "5px 8px" }}
          >
            <ProviderIcon id={p.id} size={16} />
            <span style={{ fontSize: 12, color: "var(--text)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</span>
          </button>
        );
      })}

      {/* Active API key providers */}
      {activeApiKey.map((p) => {
        const isSelected = selection?.type === "apikey" && selection.providerId === p.id;
        return (
          <button
            type="button"
            className={`models-nav-row ${shared.navRow}`}
            key={p.id}
            aria-current={isSelected ? "true" : undefined}
            onClick={() => select({ type: "apikey", providerId: p.id })}
            style={{ gap: 7, padding: "5px 8px" }}
          >
            <ProviderIcon id={p.id} size={16} />
            <span style={{ fontSize: 12, color: "var(--text)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.displayName}</span>
          </button>
        );
      })}

      {/* Divider before custom providers, only when there are active managed providers */}
      {(activeOAuth.length > 0 || activeApiKey.length > 0) && providers.length > 0 && (
        <div style={{ height: 8 }} />
      )}

      {!loading && providers.length > 0 && (
        <div style={navGroupLabelStyle}>{t("models.navGroupCustom")}</div>
      )}
      {/* Custom providers */}
      {loading ? (
         <div style={{ padding: "10px 8px", fontSize: 12, color: "var(--text-muted)" }}>{t("i18n.loading")}</div>
      ) : providers.map(([pName, pData]) => {
        const isProviderSelected = selection?.type === "provider" && selection.name === pName;
        const models = pData.models ?? [];
        return (
          <div key={pName} style={{ marginBottom: 2 }}>
            {/* Provider row */}
            <button
              type="button"
              className={`models-nav-row ${shared.navRow}`}
              aria-current={isProviderSelected ? "true" : undefined}
              onClick={() => select({ type: "provider", name: pName })}
              style={{ gap: 6, padding: "7px 8px" }}
            >
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ color: "var(--text-dim)", flexShrink: 0 }}>
                <rect x="4" y="4" width="16" height="16" rx="2" /><rect x="9" y="9" width="6" height="6" />
                <line x1="9" y1="1" x2="9" y2="4" /><line x1="15" y1="1" x2="15" y2="4" />
                <line x1="9" y1="20" x2="9" y2="23" /><line x1="15" y1="20" x2="15" y2="23" />
                <line x1="20" y1="9" x2="23" y2="9" /><line x1="20" y1="14" x2="23" y2="14" />
                <line x1="1" y1="9" x2="4" y2="9" /><line x1="1" y1="14" x2="4" y2="14" />
              </svg>
              <span style={{ fontSize: 12, fontWeight: isProviderSelected ? 600 : 400, color: "var(--text)", fontFamily: "var(--font-mono)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {pName}
              </span>
            </button>

            {/* Model rows */}
            {models.map((m, i) => {
              const isModelSelected = selection?.type === "model" && selection.providerName === pName && selection.index === i;
              return (
                <button
                  type="button"
                  className={`models-nav-row ${shared.navRow}`}
                  key={i}
                  aria-current={isModelSelected ? "true" : undefined}
                  onClick={() => select({ type: "model", providerName: pName, index: i })}
                  style={{ gap: 6, padding: "5px 8px 5px 26px" }}
                >
                  <span style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: m.id ? "var(--text-muted)" : "var(--text-dim)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                     {m.id || t("i18n.newModel")}
                  </span>
                  {m.reasoning && (
                    <span className={`${shared.badge} ${shared.badgeInfo}`} style={{ fontSize: 9, flexShrink: 0 }}>T</span>
                  )}
                </button>
              );
            })}

            {/* Add model button */}
            <button
              type="button"
              className={shared.navRow}
              onClick={(e) => { e.stopPropagation(); addModel(pName); }}
              style={{ gap: 4, padding: "4px 8px 4px 26px", color: "var(--text-dim)" }}
            >
               <span style={{ fontSize: 11 }}>+ {t("i18n.model")}</span>
            </button>
          </div>
        );
      })}
    </>
  );
}
