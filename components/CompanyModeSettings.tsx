"use client";

import { useEffect, useId, useRef, useState } from "react";
import { publishCompanyMode } from "@/hooks/useCompanyMode";
import { useI18n } from "@/hooks/useI18n";
import {
  MAX_COMPANY_WORDS,
  MAX_COMPANY_WORD_LENGTH,
  fetchCompanyMode,
  saveCompanyMode,
  type CompanyModeSettings as CompanyModeValue,
} from "@/lib/company-mode";
import styles from "./SettingsConfig.module.css";

const wordLines = (text: string): string[] => text.split("\n").map((line) => line.trim()).filter(Boolean);
const wordsAccepted = (words: string[]): boolean => (
  words.length <= MAX_COMPANY_WORDS && words.every((word) => word.length >= 2 && word.length <= MAX_COMPANY_WORD_LENGTH)
);

// Word saves go one at a time, in the order typed, also across closing and reopening the dialog.
let wordsQueue: Promise<unknown> = Promise.resolve();

/** The settings-dialog section for company mode: the switch and the names to hide, each saved on its own. */
export function CompanyModeSettings() {
  const { t } = useI18n();
  const switchId = useId();
  const wordsId = useId();
  const helpId = useId();
  const [settings, setSettings] = useState<CompanyModeValue | null>(null);
  const [text, setText] = useState("");
  const [loadError, setLoadError] = useState<string | null>(null);
  // Each control keeps its own failure, so saving one never hides the other's.
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [wordsError, setWordsError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [saved, setSaved] = useState(false);
  // Words typed but not yet sent. Closing the dialog with Escape or the backdrop fires no blur.
  const unsavedRef = useRef<string | null>(null);
  // The newest word save of this dialog: only its failure rolls the list back.
  const latestSaveRef = useRef(0);
  const requestedWordsRef = useRef("");
  const savedWordsRef = useRef("");

  useEffect(() => {
    const controller = new AbortController();
    wordsQueue
      .then(() => fetchCompanyMode({ signal: controller.signal }))
      .then((loaded) => {
        publishCompanyMode(loaded.enabled);
        requestedWordsRef.current = savedWordsRef.current = loaded.words.join("\n");
        setSettings(loaded);
        setText(loaded.words.join("\n"));
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => controller.abort();
  }, []);

  useEffect(() => () => {
    if (unsavedRef.current === null) return;
    const words = wordLines(unsavedRef.current);
    if (wordsAccepted(words)) wordsQueue = wordsQueue.then(() => saveCompanyMode({ words })).catch(() => {});
  }, []);

  if (!settings) {
    return (
      <div className={styles.empty}>
        {loadError ? `${t("company.loadFailed")}: ${loadError}` : "…"}
      </div>
    );
  }

  const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

  // Only the field that was saved is taken from an answer: the other one may be older than the screen.
  const toggle = async () => {
    setSwitching(true);
    setSwitchError(null);
    setSaved(false);
    try {
      const next = await saveCompanyMode({ enabled: !settings.enabled });
      publishCompanyMode(next.enabled);
      setSettings((current) => current && { ...current, enabled: next.enabled });
      setSaved(true);
    } catch (error) {
      setSwitchError(errorText(error));
    } finally {
      setSwitching(false);
    }
  };

  const commitWords = () => {
    const submitted = text;
    const words = wordLines(submitted);
    const key = words.join("\n");
    if (key === requestedWordsRef.current) {
      unsavedRef.current = null;
      setWordsError(null);
      return;
    }
    if (!wordsAccepted(words)) {
      setSaved(false);
      setWordsError(t("company.wordsInvalid", { count: MAX_COMPANY_WORDS, length: MAX_COMPANY_WORD_LENGTH }));
      return;
    }
    requestedWordsRef.current = key;
    unsavedRef.current = null;
    setWordsError(null);
    setSaved(false);
    const save = ++latestSaveRef.current;
    wordsQueue = wordsQueue.then(async () => {
      try {
        const next = await saveCompanyMode({ words });
        savedWordsRef.current = next.words.join("\n");
        setSettings((current) => current && { ...current, words: next.words });
        setText((current) => (current === submitted ? next.words.join("\n") : current));
        setSaved(true);
      } catch (error) {
        // A newer save replaces this list anyway.
        if (save !== latestSaveRef.current) return;
        requestedWordsRef.current = savedWordsRef.current;
        unsavedRef.current ??= submitted;
        setWordsError(errorText(error));
      }
    });
  };

  return (
    <div className={styles.scrollContent}>
      <header className={styles.contentHeader}>
        <h2 className={styles.contentTitle}>{t("company.title")}</h2>
        <p className={styles.contentDescription}>{t("company.description")}</p>
      </header>
      <div className={styles.settingsBody}>
        <section className={styles.group}>
          <div className={styles.settingRow}>
            <div id={switchId} className={styles.settingLabel}>{t("company.title")}</div>
            <div className={styles.settingControl}>
              <button
                type="button"
                role="switch"
                className={styles.switch}
                data-on={settings.enabled}
                aria-checked={settings.enabled}
                aria-labelledby={switchId}
                disabled={switching}
                onClick={() => void toggle()}
              />
            </div>
          </div>
          <div className={styles.settingRow} style={{ display: "block" }}>
            <label htmlFor={wordsId} className={styles.settingLabel} style={{ display: "block" }}>{t("company.words")}</label>
            <div id={helpId} className={styles.settingDescription}>{t("company.wordsHelp")}</div>
            <textarea
              id={wordsId}
              aria-describedby={helpId}
              className={styles.jsonEditor}
              style={{ width: "100%", minHeight: 120, marginTop: 8 }}
              spellCheck={false}
              value={text}
              onChange={(event) => {
                unsavedRef.current = event.target.value;
                setText(event.target.value);
              }}
              onBlur={commitWords}
            />
          </div>
          {[switchError, wordsError].map((error) => error && <div key={error} className={styles.error} role="alert" style={{ overflowWrap: "anywhere" }}>{error}</div>)}
          {saved && !switchError && !wordsError && <div className={styles.saveState} role="status">{t("company.saved")}</div>}
        </section>
      </div>
    </div>
  );
}
