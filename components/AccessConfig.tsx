"use client";

import { useCallback, useEffect, useState } from "react";
import type { WebAccessStatus } from "@/lib/api-types";
import { useI18n } from "@/hooks/useI18n";
import { renderMessageSlots } from "@/lib/i18n/slots";
import styles from "./SettingsConfig.module.css";

/**
 * The password lock, from the settings dialog.
 *
 * CUELO can drive a high-privilege agent, so the panel is deliberately blunt
 * about what the lock does and does not protect: it authenticates, it does not
 * encrypt, and the password itself is never readable back — which is why the
 * recovery paths are spelled out here rather than left to the documentation.
 */

type AccessAction = "set-password" | "enable" | "disable" | "clear";

const MIN_PASSWORD_LENGTH = 8;

function stateKey(status: WebAccessStatus): string {
  if (status.managedByEnvironment) return "access.stateEnvironment";
  if (status.unreadable) return "access.stateUnreadable";
  if (!status.configured) return "access.stateNone";
  return status.enabled ? "access.stateOn" : "access.stateOff";
}

export function AccessConfig() {
  const { t, locale } = useI18n();
  const [status, setStatus] = useState<WebAccessStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/web-access", { cache: "no-store" });
      const data = await response.json() as WebAccessStatus & { error?: string };
      if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
      setStatus(data);
      setLoadError(null);
    } catch (caught) {
      setLoadError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const send = useCallback(async (action: AccessAction, body: { password?: string } = {}) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch("/api/web-access", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, ...body }),
      });
      const data = await response.json() as WebAccessStatus & { error?: string };
      if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
      setStatus(data);
      return data;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return null;
    } finally {
      setBusy(false);
    }
  }, []);

  const savePassword = useCallback(async () => {
    if (password !== confirmation) {
      setError(t("access.mismatch"));
      return;
    }
    const updated = await send("set-password", { password });
    if (!updated) return;
    setPassword("");
    setConfirmation("");
    setNotice(t("access.savedNotice", { username: updated.username }));
  }, [confirmation, password, send, t]);

  const toggleEnabled = useCallback(async () => {
    if (!status) return;
    const updated = await send(status.enabled ? "disable" : "enable");
    if (!updated) return;
    setNotice(updated.enabled
      ? t("access.enabledNotice", { username: updated.username })
      : t("access.disabledNotice"));
  }, [send, status, t]);

  const clearPassword = useCallback(async () => {
    const updated = await send("clear");
    if (!updated) return;
    setNotice(t("access.clearedNotice"));
  }, [send, t]);

  if (!status) {
    return <div className={styles.empty}>{loadError ?? t("access.loading")}</div>;
  }

  const readOnly = status.managedByEnvironment;
  const canSave = !busy && !readOnly && password.length >= MIN_PASSWORD_LENGTH && password === confirmation;

  return (
    <div className={styles.scrollContent}>
      <header className={styles.contentHeader}>
        <h2 className={styles.contentTitle}>{t("access.title")}</h2>
        <p className={styles.contentDescription}>
          {renderMessageSlots(t("access.description"), {
            username: <code>{status.username}</code>,
            file: <code>{status.file}</code>,
          })}
        </p>
        {readOnly && (
          <div className={styles.readOnlyNotice}>
            {renderMessageSlots(t("access.readOnly"), { env: <code>CUELO_PASSWORD</code> })}
          </div>
        )}
        {notice && (
          <div className={styles.reloadNotice}><span>{notice}</span></div>
        )}
      </header>

      <div className={styles.settingsBody}>
        <section className={styles.group}>
          <h3 className={styles.groupTitle}>{t("access.groupLock")}</h3>
          <div className={styles.settingRow}>
            <div>
              <div className={styles.settingLabel}>{t("access.requireLabel")}</div>
              <div className={styles.settingDescription}>{t(stateKey(status))}</div>
              {!status.configured && !readOnly && (
                <div className={styles.settingDescription}>{t("access.setFirst")}</div>
              )}
              {error && <div className={styles.error}>{error}</div>}
            </div>
            <div className={styles.settingControl}>
              <button
                type="button"
                className={styles.switch}
                data-on={status.enabled}
                aria-pressed={status.enabled}
                aria-label={t("access.requireLabel")}
                disabled={busy || readOnly || (!status.enabled && !status.stored)}
                onClick={() => void toggleEnabled()}
              />
            </div>
          </div>
        </section>

        <section className={styles.group}>
          <h3 className={styles.groupTitle}>{t(status.stored ? "access.groupReplace" : "access.groupSet")}</h3>
          <div className={styles.settingRow}>
            <div>
              <div className={styles.settingLabel}>{t("access.newPassword")}</div>
              <div className={styles.settingDescription}>
                {t("access.newPasswordHint", { min: MIN_PASSWORD_LENGTH })}
              </div>
            </div>
            <div className={styles.settingControl}>
              <input
                className={styles.textInput}
                type="password"
                autoComplete="new-password"
                aria-label={t("access.newPassword")}
                value={password}
                disabled={busy || readOnly}
                onChange={(event) => setPassword(event.target.value)}
              />
            </div>
          </div>
          <div className={styles.settingRow}>
            <div>
              <div className={styles.settingLabel}>{t("access.confirmPassword")}</div>
              <div className={styles.settingDescription}>{t("access.confirmHint")}</div>
            </div>
            <div className={styles.settingControl}>
              <input
                className={styles.textInput}
                type="password"
                autoComplete="new-password"
                aria-label={t("access.confirmPassword")}
                value={confirmation}
                disabled={busy || readOnly}
                onChange={(event) => setConfirmation(event.target.value)}
                onKeyDown={(event) => { if (event.key === "Enter" && canSave) void savePassword(); }}
              />
            </div>
          </div>
          <div className={styles.editorActions}>
            <div>
              <div className={styles.saveState}>
                {status.stored && status.updatedAt
                  ? t("access.lastChanged", { time: new Date(status.updatedAt).toLocaleString(locale) })
                  : t("access.noneStored")}
              </div>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              {status.stored && !readOnly && (
                <button type="button" className={styles.dangerButton} disabled={busy} onClick={() => void clearPassword()}>
                  {t("access.remove")}
                </button>
              )}
              <button type="button" className={styles.primaryButton} disabled={!canSave} onClick={() => void savePassword()}>
                {busy ? t("access.saving") : t("access.save")}
              </button>
            </div>
          </div>
        </section>

        <section className={styles.group}>
          <h3 className={styles.groupTitle}>{t("access.groupForgot")}</h3>
          <div className={styles.settingRow}>
            <div>
              <div className={styles.settingLabel}>{t("access.recovery")}</div>
              <div className={styles.settingDescription}>
                {renderMessageSlots(t("access.recoveryHint"), {
                  command: <code>cuelo --reset-password</code>,
                  path: <code>/recover</code>,
                })}
              </div>
            </div>
            <div className={styles.settingControl}>
              <a className={styles.linkButton} href="/recover" target="_blank" rel="noreferrer">{t("access.openRecover")}</a>
            </div>
          </div>
          <div className={styles.settingRow}>
            <div>
              <div className={styles.settingLabel}>{t("access.notEncryption")}</div>
              <div className={styles.settingDescription}>
                {t("access.notEncryptionHint")}
              </div>
            </div>
            <div className={styles.settingControl} />
          </div>
        </section>
      </div>
    </div>
  );
}
