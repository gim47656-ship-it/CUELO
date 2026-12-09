"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { useIsMobile } from "@/hooks/useIsMobile";
import { ModelRolesPanel } from "./ModelRolesPanel";
import { useI18n } from "@/hooks/useI18n";
import type { DiscoveredModel } from "@/lib/model-discovery";
import shared from "./SettingsConfig.module.css";
import { AddProviderPicker } from "./models-config/AddProviderPicker";
import { ApiKeyDetail } from "./models-config/ApiKeySection";
import { ProviderDetail } from "./models-config/CustomProviderEditor";
import { ModelDetail } from "./models-config/ModelDetail";
import { ModelsNavList } from "./models-config/ModelsNavList";
import { OAuthDetail, type OAuthReloginContext } from "./models-config/OAuthLoginSection";
import type { ApiKeyProvider, ModelEntry, ModelsJson, OAuthProvider, ProviderEntry, Selection } from "./models-config/types";

export { PROVIDER_ICONS } from "./models-config/ProviderIcon";
export { API_OPTIONS } from "./models-config/types";
export type { OAuthReloginOutcome, OAuthReloginTarget } from "./models-config/OAuthLoginSection";

// ── Main component ────────────────────────────────────────────────────────────

export function ModelsConfig({ cwd, onClose, embedded = false, onModelsChanged, relogin }: {
  cwd?: string | null;
  onClose: () => void;
  embedded?: boolean;
  onModelsChanged?: () => void;
  /** 사이드바 사용량의 재로그인으로 열렸을 때: 그 provider의 OAuth 상세를 대상 계정 안내와 함께 연다. */
  relogin?: OAuthReloginContext;
}) {
  const isMobile = useIsMobile();
  const { t } = useI18n();
  const [config, setConfig] = useState<ModelsJson>({ providers: {} });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savedOk, setSavedOk] = useState(false);
  const [selection, setSelection] = useState<Selection | null>(
    relogin ? { type: "oauth", providerId: relogin.target.provider } : { type: "roles" },
  );
  // 휴대폰: 목록과 상세를 한 화면씩 보여 준다(사용자 결정 2026-11-15). 두 칸을 위아래로 쌓으면 각자 스크롤하는
  // 좁은 칸 둘이 되어 상세가 368px만 남았다. 데스크톱은 두 칸 그대로다.
  const [mobileView, setMobileView] = useState<"list" | "detail">(relogin ? "detail" : "list");
  const navTriggerRef = useRef<HTMLElement | null>(null);
  const navListRef = useRef<HTMLDivElement>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement>(null);
  const pendingFocusRef = useRef<"heading" | "trigger" | null>(null);
  const select = useCallback((next: Selection | null) => {
    setSelection(next);
    setMobileView(next ? "detail" : "list");
    pendingFocusRef.current = next ? "heading" : null;
  }, []);
  const backToList = useCallback(() => {
    setMobileView("list");
    pendingFocusRef.current = "trigger";
  }, []);
  useEffect(() => {
    const pending = pendingFocusRef.current;
    pendingFocusRef.current = null;
    if (!isMobile || !pending) return;
    if (pending === "heading") detailHeadingRef.current?.focus();
    // 누른 줄이 사라졌으면(제공자 이름을 바꾸면 줄이 새로 그려진다) 지금 고른 줄로 초점을 둔다.
    else (navTriggerRef.current?.isConnected ? navTriggerRef.current : navListRef.current?.querySelector<HTMLElement>('[aria-current="true"]'))?.focus();
  }, [isMobile, mobileView, selection]);
  const [oauthProviders, setOauthProviders] = useState<OAuthProvider[]>([]);
  const [apiKeyProviders, setApiKeyProviders] = useState<ApiKeyProvider[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);

  const loadOAuthProviders = useCallback(() => {
    fetch("/api/auth/providers")
      .then((r) => r.json())
      .then((d: { providers: OAuthProvider[] }) => setOauthProviders(d.providers))
      .catch(() => {});
  }, []);

  const loadApiKeyProviders = useCallback(() => {
    fetch("/api/auth/all-providers")
      .then((r) => r.json())
      .then((d: { providers: ApiKeyProvider[] }) => setApiKeyProviders(d.providers))
      .catch(() => {});
  }, []);

  // A dual-auth provider moves between the two lists when its credential type
  // changes, so any auth change has to reload both — refreshing only one leaves
  // the provider rendered twice, and disconnecting the stale row would delete
  // the credential that was just created (#309).
  const refreshAuthProviders = useCallback(() => {
    loadOAuthProviders();
    loadApiKeyProviders();
  }, [loadOAuthProviders, loadApiKeyProviders]);

  useEffect(() => {
    fetch("/api/models-config")
      .then(async (r) => {
        const d = await r.json().catch(() => null) as (ModelsJson & { error?: string }) | null;
        // The starting config is an empty placeholder; saving it after a failed read would erase
        // models.yml, so Save stays off until a real load succeeds.
        if (!r.ok || !d || d.error) throw new Error(d?.error ?? `HTTP ${r.status}`);
        setConfig(d.providers ? d : { ...d, providers: {} });
      })
      .catch((e) => setLoadError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
    refreshAuthProviders();
  }, [refreshAuthProviders]);

  const addCustomProvider = useCallback(() => {
    let finalName = "new-provider";
    let n = 1;
    while (config.providers?.[finalName]) finalName = `new-provider-${n++}`;
    setConfig((prev) => ({ ...prev, providers: { ...(prev.providers ?? {}), [finalName]: { api: "openai-completions" } } }));
    select({ type: "provider", name: finalName });
  }, [config.providers, select]);

  const updateProvider = useCallback((name: string, p: ProviderEntry) => {
    setConfig((prev) => ({ ...prev, providers: { ...(prev.providers ?? {}), [name]: p } }));
  }, []);

  const renameProvider = useCallback((oldName: string, newName: string) => {
    setConfig((prev) => {
      const entries = Object.entries(prev.providers ?? {});
      const idx = entries.findIndex(([k]) => k === oldName);
      if (idx === -1) return prev;
      entries[idx] = [newName, entries[idx][1]];
      return { ...prev, providers: Object.fromEntries(entries) };
    });
    setSelection((prev) => {
      if (!prev) return prev;
      if (prev.type === "provider" && prev.name === oldName) return { type: "provider", name: newName };
      if (prev.type === "model" && prev.providerName === oldName) return { ...prev, providerName: newName };
      return prev;
    });
  }, []);

  const deleteProvider = useCallback((name: string) => {
    setConfig((prev) => {
      const providers = { ...(prev.providers ?? {}) };
      delete providers[name];
      return { ...prev, providers };
    });
    setConfig((prev) => {
      const remaining = Object.keys(prev.providers ?? {});
      select(remaining.length > 0 ? { type: "provider", name: remaining[0] } : null);
      return prev;
    });
  }, [select]);

  const addModel = useCallback((providerName: string) => {
    setConfig((prev) => {
      const provider = prev.providers?.[providerName] ?? {};
      const models = [...(provider.models ?? []), { id: "" }];
      return { ...prev, providers: { ...(prev.providers ?? {}), [providerName]: { ...provider, models } } };
    });
    setConfig((prev) => {
      const idx = (prev.providers?.[providerName]?.models?.length ?? 1) - 1;
      select({ type: "model", providerName, index: idx });
      return prev;
    });
  }, [select]);

  const addDiscoveredModels = useCallback((providerName: string, discovered: DiscoveredModel[]) => {
    setConfig((prev) => {
      const provider = prev.providers?.[providerName] ?? {};
      const models = [...(provider.models ?? [])];
      const existingIds = new Set(models.map((model) => model.id));
      for (const discoveredModel of discovered) {
        if (existingIds.has(discoveredModel.id)) continue;
        existingIds.add(discoveredModel.id);
        models.push({ id: discoveredModel.id, name: discoveredModel.name });
      }
      return { ...prev, providers: { ...(prev.providers ?? {}), [providerName]: { ...provider, models } } };
    });
  }, []);

  const updateModel = useCallback((providerName: string, index: number, m: ModelEntry) => {
    setConfig((prev) => {
      const provider = prev.providers?.[providerName] ?? {};
      const models = [...(provider.models ?? [])];
      models[index] = m;
      return { ...prev, providers: { ...(prev.providers ?? {}), [providerName]: { ...provider, models } } };
    });
  }, []);

  const removeModel = useCallback((providerName: string, index: number) => {
    setConfig((prev) => {
      const provider = prev.providers?.[providerName] ?? {};
      const models = [...(provider.models ?? [])];
      models.splice(index, 1);
      return { ...prev, providers: { ...(prev.providers ?? {}), [providerName]: { ...provider, models: models.length ? models : undefined } } };
    });
    select({ type: "provider", name: providerName });
  }, [select]);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setSaveError(null);
    setSavedOk(false);
    try {
      const res = await fetch("/api/models-config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(config),
      });
      const d = await res.json() as { success?: boolean; error?: string };
      if (!res.ok || d.error) setSaveError(d.error ?? `HTTP ${res.status}`);
      else {
        setSavedOk(true);
        onModelsChanged?.();
        setTimeout(() => setSavedOk(false), 2000);
      }
    } catch (e) {
      setSaveError(String(e));
    } finally {
      setSaving(false);
    }
  }, [config, onModelsChanged]);

  const providers = Object.entries(config.providers ?? {});
  const activeOAuth = oauthProviders.filter((p) => p.loggedIn);
  const activeApiKey = apiKeyProviders.filter((p) => p.configured);
  const saveBlocked = loading || loadError !== null;

  // Resolve current detail
  const detailContent = (() => {
    if (!selection) return null;
    if (selection.type === "roles") {
      return <ModelRolesPanel cwd={cwd ?? null} onRolesChanged={onModelsChanged} />;
    }
    if (selection.type === "oauth") {
      const p = oauthProviders.find((p) => p.id === selection.providerId);
      if (!p) return null;
      return (
        <OAuthDetail
          key={p.id}
          provider={p}
          onRefresh={refreshAuthProviders}
          relogin={relogin?.target.provider === p.id ? relogin : undefined}
        />
      );
    }
    if (selection.type === "apikey") {
      const p = apiKeyProviders.find((p) => p.id === selection.providerId);
      if (!p) return null;
      return <ApiKeyDetail key={p.id} provider={p} onRefresh={refreshAuthProviders} />;
    }
    if (selection.type === "provider") {
      const provider = config.providers?.[selection.name];
      if (!provider) return null;
      return (
        <ProviderDetail
          key={selection.name}
          name={selection.name}
          provider={provider}
          onChange={(p) => updateProvider(selection.name, p)}
          onRename={(n) => renameProvider(selection.name, n)}
          onDelete={() => deleteProvider(selection.name)}
          onAddModels={(models) => addDiscoveredModels(selection.name, models)}
        />
      );
    }
    const provider = config.providers?.[selection.providerName];
    const model = provider?.models?.[selection.index];
    if (!model) return null;
    return (
      <ModelDetail
        key={`${selection.providerName}-${selection.index}`}
        providerName={selection.providerName}
        provider={provider}
        model={model}
        onChange={(m) => updateModel(selection.providerName, selection.index, m)}
        onDelete={() => removeModel(selection.providerName, selection.index)}
      />
    );
  })();
  // 휴대폰 상세 머리줄에 보이는 이름. 목록에서 누른 줄의 이름과 같다.
  const selectionLabel = (() => {
    if (!selection) return "";
    if (selection.type === "roles") return t("roles.title");
    if (selection.type === "oauth") return oauthProviders.find((p) => p.id === selection.providerId)?.name ?? selection.providerId;
    if (selection.type === "apikey") return apiKeyProviders.find((p) => p.id === selection.providerId)?.displayName ?? selection.providerId;
    if (selection.type === "provider") return selection.name;
    return config.providers?.[selection.providerName]?.models?.[selection.index]?.id || t("i18n.newModel");
  })();


  return (
    <>
    <div style={{ position: embedded ? "relative" : "fixed", inset: embedded ? undefined : 0, width: "100%", height: "100%", zIndex: embedded ? undefined : 1000, background: embedded ? "transparent" : "var(--scrim)", display: "flex", alignItems: "center", justifyContent: "center" }}
      onClick={(e) => { if (!embedded && e.target === e.currentTarget) onClose(); }}
      {...(embedded ? {} : {
        role: "dialog",
        "aria-modal": true,
        "aria-label": t("common.models"),
        // 앱의 전역 단축키는 이 대화상자가 열린 동안 꺼진다. 닫기는 여기서 직접 받는다.
        onKeyDown: (e: React.KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } },
      })}>
      <div style={{ width: embedded ? "100%" : isMobile ? "calc(100vw - 16px)" : 860, maxWidth: embedded ? "none" : "calc(100vw - 16px)", height: embedded ? "100%" : isMobile ? "calc(100dvh - 16px)" : "78vh", maxHeight: embedded ? "none" : "calc(100dvh - 16px)", background: "var(--bg)", borderRadius: embedded ? 0 : "var(--radius-surface)", display: "flex", flexDirection: "column", boxShadow: embedded ? "none" : "var(--shadow-float)", overflow: "hidden" }}>

        {/* Header */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 18px", flexShrink: 0 }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
             <span style={{ fontSize: 15, fontWeight: 700, color: "var(--text)" }}>{t("common.models")}</span>
            <code style={{ fontSize: 11, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>~/.omp/agent/models.yml</code>
          </div>
          <button onClick={onClose} aria-label={t("i18n.close")} className={shared.btnQuiet} style={{ fontSize: 20, lineHeight: 1 }}>×</button>
        </div>

        {/* Body */}
        <div style={{ flex: 1, display: "flex", flexDirection: isMobile ? "column" : "row", overflow: "hidden" }}>

          {/* Left: tree */}
          <div ref={navListRef} onClickCapture={(event) => {
            // 상세에서 목록으로 돌아올 때 누른 줄(또는 Provider 추가)로 초점을 되돌린다.
            const trigger = (event.target as Element).closest("button");
            if (trigger) navTriggerRef.current = trigger;
          }} style={{
            width: isMobile ? "100%" : 210,
            display: isMobile && mobileView === "detail" ? "none" : "flex",
            flexDirection: "column", flex: isMobile ? "1 1 auto" : "0 0 auto", minHeight: 0, borderRadius: 0,
          }} className={shared.panel}>
            <div style={{ flex: 1, overflowY: "auto", padding: "8px 6px 16px" }}>
              <ModelsNavList
                selection={selection}
                select={select}
                activeOAuth={activeOAuth}
                activeApiKey={activeApiKey}
                providers={providers}
                loading={loading}
                addModel={addModel}
              />
            </div>

            {/* Add provider */}
            <div style={{ padding: "8px 6px" }}>
              <button onClick={() => setPickerOpen(true)} className={shared.btn} style={{ width: "100%" }}>
                 + {t("i18n.addProvider")}
              </button>
            </div>
          </div>

          {/* 휴대폰 상세: 목록으로 돌아가는 단추와 지금 보는 항목 이름. 열리면 이 제목으로 초점이 온다. */}
          {isMobile && mobileView === "detail" && (
            <div className="models-detail-bar" style={{ display: "flex", alignItems: "center", gap: 4, padding: "4px 8px", flexShrink: 0 }}>
              <button type="button" onClick={backToList} className={shared.btnQuiet}
                style={{ minHeight: 44, minWidth: 44, gap: 4, fontSize: 13, color: "var(--text-muted)" }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m15 18-6-6 6-6" />
                </svg>
                {t("models.backToList")}
              </button>
              {/* 초점은 화면 읽기 프로그램이 새 화면을 알도록 옮기는 것이다. 누를 수 없는 제목이라 테두리는 그리지 않는다. */}
              <h3 ref={detailHeadingRef} tabIndex={-1} style={{ flex: 1, minWidth: 0, margin: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 14, fontWeight: 700, color: "var(--text)", outline: "none" }}>
                {selectionLabel}
              </h3>
            </div>
          )}

          {/* Right: detail */}
          <div style={{ flex: 1, overflowY: "auto", padding: 20, display: isMobile && mobileView === "list" ? "none" : undefined }}>
            {loading ? null : detailContent ?? (
              <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-dim)", fontSize: 13 }}>
                 {t("i18n.selectProviderModel")}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 10, padding: "10px 18px", flexShrink: 0 }}>
          {(loadError ?? saveError) && <span style={{ fontSize: 12, color: "var(--danger)", flex: 1 }}>{loadError ?? saveError}</span>}
          <button onClick={onClose} className={shared.btn} style={{ padding: "6px 14px", fontSize: 13 }}>
             {t("i18n.cancel")}
          </button>
          <button onClick={handleSave} disabled={saving || savedOk || saveBlocked}
            className={savedOk ? shared.btnOk : saving || saveBlocked ? shared.btn : shared.btnPrimary}
            style={{
              position: "relative",
              padding: "6px 16px",
              minWidth: 92,
              fontSize: 13,
              animation: savedOk ? "saved-pop 0.45s ease" : undefined,
            }}>
            {savedOk && (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"
                style={{ strokeDasharray: 18, animation: "saved-check-draw 0.35s ease forwards", flexShrink: 0 }}>
                <polyline points="20 6 9 17 4 12" />
              </svg>
            )}
             <span>{savedOk ? t("i18n.saved") : saving ? t("i18n.saving") : t("i18n.save")}</span>
          </button>
        </div>
      </div>
    </div>
    {pickerOpen && (
      <AddProviderPicker
        oauthProviders={oauthProviders}
        apiKeyProviders={apiKeyProviders}
        onSelectOAuth={(id) => select({ type: "oauth", providerId: id })}
        onSelectApiKey={(id) => select({ type: "apikey", providerId: id })}
        onAddCustom={addCustomProvider}
        onClose={() => setPickerOpen(false)}
      />
    )}
    </>
  );
}
