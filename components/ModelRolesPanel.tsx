"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { ModelRoleAssignment, ModelRoleScope } from "@/lib/api-types";
import { groupModelRoles } from "@/lib/model-role-groups";
import {
  formatModelRoleSelector,
  getModelRoleThinkingLevel,
  getModelRoleThinkingOptions,
  type ModelRoleThinkingLevel,
} from "@/lib/model-role-selection";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { SearchableSelect } from "./SearchableSelect";
import shared from "./SettingsConfig.module.css";

interface ModelEntry {
  id: string;
  name: string;
  provider: string;
}

interface ModelsResponse {
  modelList?: ModelEntry[];
  thinkingLevels?: Record<string, string[]>;
}

interface Props {
  /** Working directory the roles are resolved against (project layer + model scope). */
  cwd: string | null;
  /** Notifies the shell that a role changed so open sessions refresh their picker. */
  onRolesChanged?: () => void;
}

const SCOPES: ModelRoleScope[] = ["global", "project"];

function selectorFor(model: ModelEntry): string {
  return `${model.provider}/${model.id}`;
}

/**
 * Assign a model to each of omp's roles.
 *
 * omp routes work by role rather than by "the current model": `default` runs
 * ordinary turns, `smol` runs cheap subagent work, `slow` runs deep reasoning,
 * `plan` drives plan mode, `commit` writes changelogs. This panel writes the
 * same `modelRoles` record `omp`'s `/model` selector writes, so an assignment
 * made here is what the next terminal session uses too.
 */
export function ModelRolesPanel({ cwd, onRolesChanged }: Props) {
  const { locale, t } = useI18n();
  const [search, setSearch] = useState("");
  const ko = locale === "ko";
  const isMobile = useIsMobile();
  const [roles, setRoles] = useState<ModelRoleAssignment[]>([]);
  const [models, setModels] = useState<ModelEntry[]>([]);
  const [thinkingLevels, setThinkingLevels] = useState<Record<string, string[]>>({});
  const [scope, setScope] = useState<ModelRoleScope>("global");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pendingRole, setPendingRole] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!cwd) {
      setRoles([]);
      setModels([]);
      setThinkingLevels({});
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const query = `?cwd=${encodeURIComponent(cwd)}`;
      const [rolesRes, modelsRes] = await Promise.all([
        fetch(`/api/model-roles${query}`, signal ? { signal } : undefined),
        fetch(`/api/models${query}`, signal ? { signal } : undefined),
      ]);
      if (!rolesRes.ok) throw new Error(`HTTP ${rolesRes.status}`);
      const rolesData = await rolesRes.json() as { roles?: ModelRoleAssignment[]; error?: string };
      if (rolesData.error) throw new Error(rolesData.error);
      if (!modelsRes.ok) throw new Error(`HTTP ${modelsRes.status}`);
      const modelsData = await modelsRes.json() as ModelsResponse;
      setRoles(rolesData.roles ?? []);
      setModels(modelsData.modelList ?? []);
      setThinkingLevels(modelsData.thinkingLevels ?? {});
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [cwd]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const assign = useCallback(async (role: string, selector: string | null) => {
    if (!cwd) return;
    setPendingRole(role);
    setError(null);
    try {
      const res = await fetch("/api/model-roles", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, role, selector, scope }),
      });
      const data = await res.json() as { roles?: ModelRoleAssignment[]; error?: string };
      if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
      setRoles(data.roles ?? []);
      onRolesChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPendingRole(null);
    }
  }, [cwd, scope, onRolesChanged]);

  const groups = useMemo(() => groupModelRoles(roles, ko, search), [roles, ko, search]);
  const harnessUnset = roles.some((role) => !role.hidden && role.harness && !role.selector);
  const searchLabel = ko ? "역할 또는 모델 검색" : "Search roles or models";

  if (!cwd) {
    return <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("roles.needsProject")}</div>;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div>
        <div style={{ fontSize: 13, fontWeight: 700, color: "var(--text)", marginBottom: 4 }}>
          {t("roles.title")}
        </div>
        <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
          {t("roles.description")}
        </div>
        {!loading && harnessUnset && (
          <div style={{ fontSize: 11, color: "var(--text-dim)", lineHeight: 1.5, marginTop: 4 }}>
            {t("roles.harnessNote")}
          </div>
        )}
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>{t("roles.scope")}</span>
        <div className={shared.seg} role="group" aria-label={t("roles.scope")} style={{ flexShrink: 0 }}>
          {SCOPES.map((option) => (
            <button
              key={option}
              type="button"
              aria-pressed={scope === option}
              onClick={() => setScope(option)}
              style={{ fontSize: 11 }}
            >
              {option === "global" ? t("roles.scopeGlobal") : t("roles.scopeProject")}
            </button>
          ))}
        </div>
        <span style={{ fontSize: 11, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
          {scope === "global" ? "~/.omp/agent/config.yml" : ".omp/config.yml"}
        </span>
      </div>

      {error && (
        <div style={{ fontSize: 12, color: "var(--danger)" }}>{error}</div>
      )}

      {loading ? (
        <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("i18n.loading")}</div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, overflowWrap: "anywhere" }}>
          <input className={shared.search} type="search" aria-label={searchLabel} placeholder={searchLabel}
            value={search} onChange={(event) => setSearch(event.target.value)}
            style={{ paddingLeft: 10, minHeight: isMobile ? 44 : 32, boxSizing: "border-box" }} />
          {!groups.length && !error && <span role="status">{t("i18n.noResults")}</span>}
          {groups.map(({ title, note, rows, advanced }, index) => {
            const editors = rows.map((role, rowIndex) => {
            // A saved selector the current model list cannot resolve must still
            // read as that selector instead of as "not set". Only the effort
            // suffix is dropped here: the picker lists models, and the thinking
            // strip below owns the effort.
            const current = role.resolved
              ? `${role.resolved.provider}/${role.resolved.modelId}`
              : formatModelRoleSelector(role.selector ?? "", "inherit");
            const currentThinkingLevel = getModelRoleThinkingLevel(role.selector);
            const thinkingKey = role.resolved ? `${role.resolved.provider}:${role.resolved.modelId}` : "";
            const thinkingOptions = getModelRoleThinkingOptions(thinkingLevels[thinkingKey]);
            const harness = role.harness;
            return (
              <div
                key={role.role}
                className={rowIndex % 2 === 0 ? shared.panel : undefined}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  padding: "8px 10px",
                  borderRadius: "var(--radius-surface)",
                }}
              >
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, rowGap: 6 }}>
                  <span className={shared.badge} style={{
                    maxWidth: "100%",
                    whiteSpace: "normal",
                    minWidth: 62,
                    justifyContent: "center",
                    padding: "2px 6px",
                    color: "var(--accent)",
                    fontFamily: "var(--font-mono)",
                    fontSize: 9.5,
                    fontWeight: 700,
                    letterSpacing: "0.06em",
                    textAlign: "center",
                  }}>
                    {role.tag ?? role.role.toUpperCase()}
                  </span>

                  <div style={{ minWidth: 0, flex: "0 1 128px" }}>
                    <div style={{ fontSize: 12, color: "var(--text)", fontWeight: 600 }}>{role.name}</div>
                    {harness && (
                      <div style={{ fontSize: 10, color: "var(--text-muted)", lineHeight: 1.35 }}>
                        {t(`roles.harness.${role.role}`)}
                      </div>
                    )}
                    <div style={{ fontSize: 10, color: "var(--text-dim)" }}>
                      {harness && !role.selector ? t("roles.harnessUnset") : t(`roles.source.${role.source}`)}
                    </div>
                  </div>

                  <SearchableSelect
                    value={current}
                    disabled={pendingRole === role.role}
                    ariaLabel={role.name}
                    style={{ flex: "1 1 160px", minWidth: 0 }}
                    onChange={(value) => {
                      if (!value) {
                        void assign(role.role, null);
                        return;
                      }
                      const selectedModel = models.find((model) => selectorFor(model) === value);
                      const supported = selectedModel
                        ? thinkingLevels[`${selectedModel.provider}:${selectedModel.id}`]
                        : undefined;
                      const preservedLevel = getModelRoleThinkingLevel(role.selector);
                      const nextLevel = getModelRoleThinkingOptions(supported).includes(preservedLevel)
                        ? preservedLevel
                        : "inherit";
                      void assign(role.role, formatModelRoleSelector(value, nextLevel));
                    }}
                    options={[
                      { value: "", label: t("roles.unset") },
                      ...models.map((model) => ({
                        value: selectorFor(model),
                        label: `${model.name} — ${model.provider}`,
                        searchText: selectorFor(model),
                      })),
                      ...current && !models.some((model) => selectorFor(model) === current)
                        ? [{ value: current, label: current }]
                        : [],
                    ]}
                  />

                  {role.warning && (
                    <span title={role.warning} style={{ color: "var(--warning)", fontSize: 12 }}>!</span>
                  )}
                </div>

                {role.resolved && (
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", paddingLeft: isMobile ? 0 : 72 }}>
                    <span style={{ color: "var(--text-dim)", fontSize: 10, whiteSpace: "nowrap" }}>
                      {t("roles.thinking")}
                    </span>
                    <div
                      role="group"
                      aria-label={`${role.name} ${t("roles.thinking")}`}
                      className={shared.seg}
                      style={{ flexWrap: "wrap", minWidth: 0 }}
                    >
                      {thinkingOptions.map((level: ModelRoleThinkingLevel) => {
                        const active = currentThinkingLevel === level;
                        return (
                          <button
                            key={level}
                            type="button"
                            aria-pressed={active}
                            disabled={pendingRole === role.role}
                            title={level === "inherit" ? t("roles.thinkingInherit") : level}
                            onClick={() => {
                              if (active) return;
                              void assign(role.role, formatModelRoleSelector(current, level));
                            }}
                            style={{
                              // 휴대폰에서는 손가락 표적(44px). 인라인 값이라 설정 창의 44px 규칙이 닿지 않았다.
                              minHeight: isMobile ? 44 : 24,
                              padding: "0 7px",
                              fontFamily: "var(--font-mono)",
                              fontSize: 10,
                              cursor: pendingRole === role.role ? "not-allowed" : "pointer",
                            }}
                          >
                            {level}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
            });
            const heading = { fontSize: 13, color: "var(--text)", fontWeight: 600, margin: "4px 0" };
            if (advanced) {
              return (
                <React.Fragment key={title}>
                  {!groups[index - 1]?.advanced && <h3 style={heading}>{ko ? "고급 설정" : "Advanced"}</h3>}
                  <details open={Boolean(search.trim())}>
                    <summary style={{ ...heading, cursor: "pointer", lineHeight: isMobile ? "44px" : "32px" }}>
                      {title} ({rows.length})
                    </summary>
                    {editors}
                  </details>
                </React.Fragment>
              );
            }
            return (
              <section key={title} aria-label={title}>
                <h3 style={heading}>{title}</h3>
                {note && <div style={{ fontSize: 12, color: "var(--text-muted)", marginBottom: 4 }}>{note}</div>}
                {editors}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
