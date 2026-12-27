"use client";

import { useLayoutEffect, useRef } from "react";
import { useI18n } from "@/hooks/useI18n";
import { SavedPromptMenu } from "../SavedPromptMenu";
import type { useStudioController } from "./Workspace";

type Props = NonNullable<ReturnType<typeof useStudioController>["manager"]>;

export function PromptManager({ prompt, replace, close, cwd, title }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useI18n();
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog ref={ref} onCancel={close} aria-label={t("savedPrompts.title")}
    style={{ width: "min(90vw, 36rem)", padding: 0, margin: "auto", color: "var(--text)", background: "var(--bg)", borderRadius: "var(--radius-surface)" }}>
    <button type="button" style={{ float: "right", padding: 10 }} onClick={close}>{t("chat.close")}</button>
    <SavedPromptMenu value={prompt.value} token={{ ...prompt.token, query: "" }} cwd={cwd} sessionTitle={title}
      style={{ position: "relative", clear: "both" }} maxHeight={Math.max(200, Math.floor(window.innerHeight * 0.65))}
      onReplace={(expected, next, cursor, saved) => { if (expected === prompt.value) replace(prompt, next, cursor, saved); }}
      onClose={close} />
  </dialog>;
}
