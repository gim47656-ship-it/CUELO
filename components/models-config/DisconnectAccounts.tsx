"use client";

import { useEffect, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import type { OAuthAccount } from "@/lib/oauth-accounts";
import shared from "../SettingsConfig.module.css";
import type { OAuthProvider } from "./types";

type Answer = { ok?: unknown; error?: string; accounts?: OAuthAccount[]; signOutFailed?: boolean };

/** 본문을 읽지 못한 200 응답은 `null` 이다. 부르는 쪽이 성공으로 보지 않도록 확인한다. */
async function readAnswer(res: Response): Promise<Answer | null> {
  const body = await res.json().catch(() => null) as Answer | null;
  if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
  return body;
}

/** 「연결 해제」를 누르면 열리는 계정 선택. 고른 계정만 해제하고, 전체 해제는 따로 고를 때만 한다. */
export function DisconnectAccounts({ provider, onDone, onCancel }: {
  provider: OAuthProvider;
  /** `failed` 는 이 서버에서는 지웠지만 공급자 쪽 해제가 실패했다는 뜻이다. */
  onDone: (notice: { text: string; failed: boolean }) => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const [accounts, setAccounts] = useState<OAuthAccount[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const id = encodeURIComponent(provider.id);

  useEffect(() => {
    let current = true;
    fetch(`/api/auth/accounts/${id}`).then(readAnswer).then((body) => {
      if (!Array.isArray(body?.accounts)) throw new Error(t("models.disconnectListFailed"));
      if (current) setAccounts(body.accounts);
    }).catch((e) => { if (current) setError(e instanceof Error ? e.message : String(e)); });
    return () => { current = false; };
  }, [id, attempt, t]);

  const send = async (path: string, method: string, text: string) => {
    setBusy(true);
    setError(null);
    try {
      const answer = await readAnswer(await fetch(path, { method }));
      if (answer?.ok !== true) throw new Error(t("models.disconnectUnconfirmed"));
      onDone(answer.signOutFailed === true
        ? { text: `${text} ${t("models.disconnectRemoteFailed")}`, failed: true }
        : { text, failed: false });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
      // 다른 화면에서 이미 해제했을 수 있으므로 목록을 다시 읽는다.
      setAttempt((n) => n + 1);
    }
  };

  return (
    <div role="group" aria-label={t("models.disconnectChoose")} className={shared.panel} style={{ display: "flex", flexDirection: "column", gap: 10, padding: "10px 12px" }}>
      <span style={{ fontSize: 12, color: "var(--text)" }}>{t("models.disconnectChoose")}</span>
      {!accounts && !error && <span role="status" style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("models.disconnectLoading")}</span>}
      {accounts?.length === 0 && <span role="status" style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("models.disconnectNone")}</span>}
      {accounts && accounts.length > 0 && (
        <ul style={{ display: "flex", flexDirection: "column", gap: 6, margin: 0, padding: 0, listStyle: "none" }}>
          {accounts.map((account) => (
            <li key={account.credentialId} style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <span style={{ flex: 1, minWidth: 0, fontSize: 12, color: "var(--text)", overflowWrap: "anywhere" }}>{account.label}</span>
              <button
                type="button"
                disabled={busy}
                aria-label={t("models.disconnectOne", { account: account.label })}
                onClick={() => void send(`/api/auth/accounts/${id}/${account.credentialId}`, "DELETE", t("models.disconnected", { account: account.label }))}
                className={shared.btnDanger}
                style={{ flexShrink: 0 }}
              >
                {t("i18n.disconnect")}
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p role="alert" style={{ margin: 0, fontSize: 12, color: "var(--danger)", overflowWrap: "anywhere" }}>{error}</p>}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        <button type="button" autoFocus disabled={busy} onClick={onCancel} className={shared.btn}>{t("i18n.cancel")}</button>
        {accounts && accounts.length > 1 && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void send(`/api/auth/logout/${id}`, "POST", t("models.disconnectedAll", { provider: provider.name }))}
            className={shared.btnDanger}
          >
            {t("models.disconnectAll", { count: accounts.length })}
          </button>
        )}
      </div>
    </div>
  );
}
