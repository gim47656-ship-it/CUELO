"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { useI18n } from "@/hooks/useI18n";
import { renderMessageSlots } from "@/lib/i18n/slots";
import { openExternal } from "@/lib/open-external";
import { DisconnectAccounts } from "./DisconnectAccounts";
import { ProviderIcon } from "./LazyProviderIcon";
import shared from "../SettingsConfig.module.css";
import { SectionTitle } from "./fields";
import type { OAuthLoginState, OAuthProvider } from "./types";

// ── OAuth detail ──────────────────────────────────────────────────────────────

/**
 * 사이드바 사용량에서 「재로그인」을 눌러 열었을 때의 대상 계정. 계정 이름·가린 식별자로 어느
 * 계정으로 로그인해야 하는지 보여 주며, 원문 식별자나 토큰은 담지 않는다.
 */
export interface OAuthReloginTarget {
  provider: string;
  alias: string;
  masked: string;
  /** provider 안의 안정 identity. 로그인 뒤 같은 계정이 돌아왔는지 이 값으로만 확인한다. */
  accountKey?: string;
  /** 사용량 보고서가 준 사용자용 사유. */
  reason: string;
}

/** 로그인 뒤 사용량을 다시 읽어 확인한 대상 계정의 상태. */
export type OAuthReloginOutcome = "checking" | "recovered" | "still-failing" | "unknown";

const RELOGIN_OUTCOME_KEYS = {
  checking: "relogin.checking",
  recovered: "relogin.recovered",
  "still-failing": "relogin.stillFailing",
  unknown: "relogin.unknown",
} as const satisfies Record<OAuthReloginOutcome, string>;

export interface OAuthReloginContext {
  target: OAuthReloginTarget;
  outcome: OAuthReloginOutcome | null;
  onLoginSucceeded: () => void;
}

export function OAuthDetail({ provider, onRefresh, relogin }: { provider: OAuthProvider; onRefresh: () => void; relogin?: OAuthReloginContext }) {
  const onLoginSucceeded = relogin?.onLoginSucceeded;
  const [loginState, setLoginState] = useState<OAuthLoginState>({ phase: "idle" });
  const { t } = useI18n();
  const [inputValue, setInputValue] = useState("");
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectNotice, setDisconnectNotice] = useState<{ text: string; failed: boolean } | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  // 같은 로그인의 성공을 SSE 와 붙여넣기 응답이 둘 다 알릴 수 있다. 한 번만 마무리한다.
  const loginSettledRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const loginButtonRef = useRef<HTMLButtonElement>(null);

  // 재로그인 대상으로 열렸으면 포커스를 그 계정의 로그인 버튼에 둔다. 로그인은 사용자가 누를 때만 시작한다.
  const reloginOpened = relogin !== undefined;
  useEffect(() => {
    if (reloginOpened) loginButtonRef.current?.focus();
  }, [reloginOpened]);

  useEffect(() => {
    if (loginState.phase === "auth" || loginState.phase === "prompt") {
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [loginState.phase]);

  // Reset state when provider changes
  const [loginProviderId, setLoginProviderId] = useState(provider.id);
  if (loginProviderId !== provider.id) {
    setLoginProviderId(provider.id);
    setLoginState({ phase: "idle" });
    setInputValue("");
    // 앞 공급자의 계정 목록이 남으면 그 목록을 보며 다른 공급자를 해제하게 된다.
    setDisconnecting(false);
    setDisconnectNotice(null);
  }
  useEffect(() => {
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
  }, [provider.id]);

  useEffect(() => {
    return () => { eventSourceRef.current?.close(); };
  }, []);

  const finishLoginSuccess = useCallback(() => {
    eventSourceRef.current?.close();
    if (loginSettledRef.current) return;
    loginSettledRef.current = true;
    setInputValue("");
    setLoginState({ phase: "success" });
    onRefresh();
    onLoginSucceeded?.();
  }, [onRefresh, onLoginSucceeded]);

  /** `loginId` 는 같은 자격증명 칸에 저장하는 다른 로그인(기기 코드)이다. 없으면 기본 로그인이다. */
  const handleLogin = useCallback((loginId?: string) => {
    eventSourceRef.current?.close();
    loginSettledRef.current = false;
    setLoginState({ phase: "connecting" });
    setInputValue("");
    setDisconnectNotice(null);

    const device = loginId !== undefined;
    const query = device ? `?login=${encodeURIComponent(loginId)}` : "";
    const es = new EventSource(`/api/auth/login/${encodeURIComponent(provider.id)}${query}`);
    eventSourceRef.current = es;

    es.onmessage = (e) => {
      const data = JSON.parse(e.data) as {
        type: string; url?: string; instructions?: string | null;
        token?: string; message?: string; placeholder?: string | null;
        userCode?: string; verificationUri?: string; intervalSeconds?: number | null; expiresInSeconds?: number | null;
        options?: { id: string; label: string }[];
      };
      if (data.type === "auth") {
        setLoginState({ phase: "auth", url: data.url!, instructions: data.instructions ?? null, token: data.token!, device, progress: null });
        openExternal(data.url!);
      } else if (data.type === "device_code") {
        setLoginState({
          phase: "device_code",
          userCode: data.userCode!,
          verificationUri: data.verificationUri!,
          intervalSeconds: data.intervalSeconds ?? null,
          expiresInSeconds: data.expiresInSeconds ?? null,
        });
        openExternal(data.verificationUri!);
      } else if (data.type === "prompt_request") {
        setLoginState({ phase: "prompt", message: data.message!, placeholder: data.placeholder ?? null, token: data.token! });
      } else if (data.type === "select_request") {
        setLoginState({ phase: "select", message: data.message!, options: data.options ?? [], token: data.token! });
      } else if (data.type === "progress") {
        const message = data.message!;
        // 브라우저 콜백을 기다린다는 진행 알림이 와도 붙여넣기 칸은 남긴다. 원격 서버에서는 콜백이 서버에 닿지 않아 그 칸이 유일한 길이다.
        setLoginState((prev) =>
          prev.phase === "auth" ? { ...prev, progress: message } : { phase: "progress", message });
      } else if (data.type === "success") {
        finishLoginSuccess();
      } else if (data.type === "error") {
        es.close();
        setLoginState({ phase: "error", message: data.message! });
      } else if (data.type === "cancelled") {
        es.close();
        setLoginState({ phase: "idle" });
      }
    };
    es.onerror = () => {
      es.close();
      // 휴대폰은 로그인하러 브라우저로 넘어가면 이 화면이 백그라운드로 가며 연결이 끊긴다. 서버는 입력을
      // 계속 기다리므로, 입력을 받는 중이면 붙여 넣을 칸을 그대로 둔다.
      setLoginState((prev) =>
        prev.phase === "success" || prev.phase === "auth" || prev.phase === "prompt" || prev.phase === "select"
          ? prev
          : { phase: "error", message: t("models.connectionLost") });
    };
  }, [provider.id, finishLoginSuccess, t]);

  const handleDisconnected = useCallback((notice: { text: string; failed: boolean }) => {
    setDisconnecting(false);
    setDisconnectNotice(notice);
    setLoginState({ phase: "idle" });
    onRefresh();
  }, [onRefresh]);

  /** 붙여 넣은 값·선택을 보내고, 서버가 돌려준 그다음 결과로 화면을 정한다. */
  const submitLoginInput = useCallback(async (token: string, value: string, progressMessage: string) => {
    setLoginState({ phase: "progress", message: progressMessage });
    try {
      const res = await fetch(`/api/auth/login/${encodeURIComponent(provider.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token, code: value }),
      });
      const d = await res.json().catch(() => ({})) as { error?: string; state?: string };
      if (!res.ok) {
        setLoginState({ phase: "error", message: d.error ?? t("models.serverError", { status: res.status }) });
        return;
      }
      setInputValue("");
      if (d.state === "success") {
        finishLoginSuccess();
        return;
      }
      // 다음 입력 요청·진행 상태는 SSE 로 온다. 연결이 끊긴 화면은 그것을 받을 수 없다.
      if (eventSourceRef.current?.readyState === EventSource.CLOSED) {
        setLoginState({ phase: "error", message: t("models.connectionLostRestart") });
      }
    } catch (e) {
      setLoginState({ phase: "error", message: e instanceof Error ? e.message : t("models.networkError") });
    }
  }, [provider.id, finishLoginSuccess, t]);

  const submitCode = useCallback(async (token: string, code: string) => {
    if (!code.trim()) return;
    await submitLoginInput(token, code.trim(), "Verifying…");
  }, [submitLoginInput]);

  const submitSelection = useCallback(async (token: string, value: string) => {
    await submitLoginInput(token, value, "Continuing…");
  }, [submitLoginInput]);

  const isWorking = loginState.phase === "connecting" || loginState.phase === "progress" ||
    loginState.phase === "auth" || loginState.phase === "device_code" ||
    loginState.phase === "prompt" || loginState.phase === "select";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
           <SectionTitle>{t("i18n.subscription")}</SectionTitle>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span className={`${shared.lamp} ${provider.loggedIn ? shared.lampOn : ""}`} />
          <span style={{ fontSize: 11, color: provider.loggedIn ? "var(--success)" : "var(--text-dim)" }}>
             {provider.loggedIn ? t("i18n.connected") : t("i18n.notConnected")}
          </span>
        </div>
      </div>

      {/* 재로그인 대상. 오류는 해결될 때까지 이 자리에 남고, 어느 계정으로 로그인해야 하는지를
          서비스 아이콘·계정 이름·가린 식별자로 보여 준다. */}
      {relogin && (
        <div
          role="note"
          aria-label={t("relogin.title")}
          className={shared.panel}
          style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "10px 12px" }}
        >
          <ProviderIcon id={relogin.target.provider} size={24} />
          <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
            <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{t("relogin.title")}</span>
            <span style={{ fontSize: 13, fontWeight: 600, color: "var(--text)", overflowWrap: "anywhere" }}>
              {relogin.target.alias}
              {relogin.target.masked && (
                <span style={{ marginLeft: 6, fontSize: 11, fontWeight: 400, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
                  {relogin.target.masked}
                </span>
              )}
            </span>
            {relogin.target.reason && (
              <span style={{ fontSize: 12, color: "var(--seed-color-fg-critical-contrast)", lineHeight: 1.5, overflowWrap: "anywhere" }}>{relogin.target.reason}</span>
            )}
          </div>
        </div>
      )}

      {/* Status */}
      <div style={{ minHeight: 48 }}>
        {loginState.phase === "idle" && (
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
             {relogin
               ? t("relogin.guide", { action: provider.loggedIn ? t("i18n.relogin") : t("i18n.login") })
               : provider.loggedIn ? t("models.oauthConnected") : t("models.oauthConnect", { provider: provider.name })}
          </p>
        )}
        {loginState.phase === "connecting" && (
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>{t("i18n.openingBrowser")}</p>
        )}
        {loginState.phase === "select" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
              {loginState.message}
            </p>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {loginState.options.map((option) => (
                <button
                  key={option.id}
                  onClick={() => submitSelection(loginState.token, option.id)}
                  className={shared.btn}
                  style={{ padding: "6px 9px", fontSize: 12, justifyContent: "flex-start", textAlign: "left", color: "var(--text)" }}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        )}
        {loginState.phase === "auth" && loginState.device && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
              {t("i18n.deviceLoginGuide")}
            </p>
            {loginState.instructions && (
              <div role="status" className={shared.panel} style={{ padding: "8px 10px", color: "var(--text)", fontSize: 16, fontWeight: 700, fontFamily: "var(--font-mono)", letterSpacing: 0, overflowWrap: "anywhere" }}>
                {loginState.instructions}
              </div>
            )}
            <a href={loginState.url} target="_blank" rel="noopener noreferrer" style={{ fontSize: 12, color: "var(--accent)", wordBreak: "break-all" }}>
              {loginState.url}
            </a>
            {loginState.progress && (
              <p style={{ margin: 0, fontSize: 11, color: "var(--text-dim)", lineHeight: 1.5 }}>{loginState.progress}</p>
            )}
          </div>
        )}
        {((loginState.phase === "auth" && !loginState.device) || loginState.phase === "prompt") && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
              {loginState.phase === "auth"
                ? t("models.oauthBrowserGuide")
                : loginState.message}
            </p>
            {loginState.phase === "auth" && (
              <p style={{ margin: 0, fontSize: 11, color: "var(--text-dim)", lineHeight: 1.5 }}>
                {renderMessageSlots(t("models.oauthOpenFallback"), {
                  link: (
                    <a href={loginState.url} target="_blank" rel="noopener noreferrer" style={{ color: "var(--accent)", wordBreak: "break-all" }}>
                      {t("models.oauthOpenLink")}
                    </a>
                  ),
                })}
              </p>
            )}
            <div style={{ display: "flex", gap: 6 }}>
              <input
                ref={inputRef}
                value={inputValue}
                onChange={(e) => setInputValue(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") submitCode(loginState.token, inputValue); }}
                placeholder={loginState.phase === "auth" ? t("models.oauthPastePlaceholder") : (loginState.placeholder ?? t("models.oauthValuePlaceholder"))}
                className={shared.field}
                style={{ flex: 1, padding: "6px 9px", fontFamily: "var(--font-mono)" }}
              />
              <button
                onClick={() => submitCode(loginState.token, inputValue)}
                disabled={!inputValue.trim()}
                className={inputValue.trim() ? shared.btnPrimary : shared.btn}
                style={{ flexShrink: 0 }}
              >
                 {t("i18n.submit")}
              </button>
            </div>
            {loginState.phase === "auth" && loginState.progress && (
              <p style={{ margin: 0, fontSize: 11, color: "var(--text-dim)", lineHeight: 1.5 }}>{loginState.progress}</p>
            )}
          </div>
        )}
        {loginState.phase === "device_code" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
              {t("models.deviceCodePrompt")}
            </p>
            <div className={shared.panel} style={{ padding: "8px 10px", color: "var(--text)", fontSize: 16, fontWeight: 700, fontFamily: "var(--font-mono)", letterSpacing: 0 }}>
              {loginState.userCode}
            </div>
            <p style={{ margin: 0, fontSize: 11, color: "var(--text-dim)", lineHeight: 1.5 }}>
              <a href={loginState.verificationUri} target="_blank" rel="noopener noreferrer" style={{ color: "var(--accent)", wordBreak: "break-all" }}>
                {loginState.verificationUri}
              </a>
              {loginState.expiresInSeconds ? ` ${t("models.deviceCodeExpires", { minutes: Math.ceil(loginState.expiresInSeconds / 60) })}` : ""}
            </p>
          </div>
        )}
        {loginState.phase === "progress" && (
          <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>{loginState.message}</p>
        )}
        {loginState.phase === "success" && (relogin ? (
          // 로그인 성공은 대상 계정의 복구가 아니다. 다른 계정으로 로그인했을 수 있으므로 사용량을
          // 다시 읽어 같은 계정이 돌아왔을 때만 복구라고 말한다.
          <div role="status" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <p style={{ margin: 0, fontSize: 12, color: "var(--text-muted)" }}>{t("relogin.done")}</p>
            {relogin.outcome && (
              <p style={{ margin: 0, fontSize: 12, lineHeight: 1.5, color: relogin.outcome === "recovered" ? "var(--seed-color-fg-positive-contrast)" : relogin.outcome === "still-failing" ? "var(--seed-color-fg-critical-contrast)" : "var(--text-muted)" }}>
                {t(RELOGIN_OUTCOME_KEYS[relogin.outcome], { account: relogin.target.alias })}
              </p>
            )}
          </div>
        ) : (
             <p style={{ margin: 0, fontSize: 12, color: "var(--success)" }}>{t("i18n.connectedSuccessfully")}</p>
        ))}
        {loginState.phase === "error" && (
          <p style={{ margin: 0, fontSize: 12, color: "var(--danger)" }}>{loginState.message}</p>
        )}
      </div>

      {disconnectNotice && (
        <p role="status" style={{ margin: 0, fontSize: 12, lineHeight: 1.5, color: disconnectNotice.failed ? "var(--danger)" : "var(--success)", overflowWrap: "anywhere" }}>{disconnectNotice.text}</p>
      )}

      {/* Actions */}
      {disconnecting ? (
        <DisconnectAccounts provider={provider} onDone={handleDisconnected} onCancel={() => setDisconnecting(false)} />
      ) : <div style={{ display: "flex", gap: 8 }}>
        {isWorking ? (
          <button
            onClick={() => { eventSourceRef.current?.close(); setLoginState({ phase: "idle" }); }}
            className={shared.btn}
          >
             {t("i18n.cancel")}
          </button>
        ) : (
          <>
            <button
              ref={loginButtonRef}
              onClick={() => handleLogin()}
              className={shared.btnPrimary}
            >
               {provider.loggedIn ? t("i18n.relogin") : t("i18n.login")}
            </button>
            {provider.deviceLoginId && (
              <button
                onClick={() => handleLogin(provider.deviceLoginId)}
                className={shared.btn}
              >
                {t("i18n.deviceLogin")}
              </button>
            )}
            {provider.loggedIn && !relogin && (
              <button
                onClick={() => { setDisconnectNotice(null); setDisconnecting(true); }}
                className={shared.btnDanger}
              >
                 {t("i18n.disconnect")}
              </button>
            )}
          </>
        )}
      </div>}
    </div>
  );
}
