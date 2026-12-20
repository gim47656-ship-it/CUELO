"use client";

import { useRef, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import { sendAgentCommand } from "@/lib/agent-client";
import { getContextIndicator } from "@/lib/context-usage";
import type { ContextUsage } from "@/lib/omp-types";
import type { WorkCard } from "@/lib/rpc/work-card";
import styles from "../UnansweredQuestionsDialog.module.css";

const copy = {
  ko: { title: "작업 인계", resume: "새 세션에서 이어가기", fresh: "다른 작업 시작", error: "인계 실패", unknown: "미확인",
    hint: "같은 폴더의 새 세션에서 이어갑니다. 원래 대화는 남고 이전 승인과 검수 통과는 이어지지 않습니다.",
    fields: ["목표", "단계", "사용자 근거", "기준 SHA", "변경 파일", "검사", "검수", "결과물", "남은 일"] },
  en: { title: "Task handoff", resume: "Continue in a new session", fresh: "New task", error: "Handoff failed", unknown: "Unverified",
    hint: "Continue in a new session in the same folder. The original conversation stays. Prior approvals and review passes do not carry over.",
    fields: ["Goal", "Step", "User references", "Base SHA", "Changed files", "Checks", "Review", "Outputs", "Remaining"] },
};

interface Props {
  sessionId: string;
  usage?: ContextUsage | null;
  onContinue: (id: string) => void;
  onNewTask: () => void;
}

export function WorkHandoff({ sessionId, usage, onContinue, onNewTask }: Props) {
  const { locale, t } = useI18n();
  const text = copy[locale];
  const dialog = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<{ card: WorkCard | null; leaf: string }>();
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const request = useRef(0);
  const open = async () => {
    const turn = ++request.current;
    setPreview(undefined);
    setFailed(false);
    dialog.current?.showModal();
    try {
      const data = await sendAgentCommand<{ card: WorkCard | null; leaf: string }>(sessionId, { type: "get_work_card" });
      if (turn === request.current) setPreview(data);
    } catch { if (turn === request.current) setFailed(true); }
  };
  const resume = async () => {
    setSaving(true);
    try {
      const data = await sendAgentCommand<{ newSessionId: string }>(sessionId, { type: "continue_work", leaf: preview?.leaf });
      if (dialog.current?.open) onContinue(data.newSessionId);
    } catch { setFailed(true); }
    finally { setSaving(false); }
  };
  const card = preview?.card;
  const rows = card && [[card.objective, card.goal].filter(Boolean).join(" / "), card.phase, card.users.map(u => `${u.entry} ${u.signals.join(", ")}`).join("\n"), card.base,
    card.files.join("\n"), card.checks.map(c => `${c.command ?? c.entry}: ${c.state} ${c.exit ?? ""}`).join("\n"),
    card.reviews.map(r => `${r.review ?? r.entry}: ${r.open === null ? text.unknown : r.open.join(", ") || "0"}`).join("\n"), card.outputs.join("\n"),
    [card.next, ...card.blockers].filter(Boolean).join("\n")];
  return <>
    <div style={{ float: "right", fontSize: 12, lineHeight: 1.5, color: "var(--accent)" }}>
      {getContextIndicator(usage).level !== "normal" && <button type="button" style={{ marginInlineEnd: 12 }} onClick={onNewTask}>{text.fresh}</button>}
      <button type="button" onClick={open} aria-haspopup="dialog">{text.title}</button>
    </div>
    <dialog ref={dialog} className={styles.dialog} aria-label={text.title} onCancel={e => { if (saving) e.preventDefault(); }}>
      <header><h2>{text.title}</h2><button type="button" disabled={saving} onClick={() => dialog.current?.close()}>{t("chat.close")}</button></header>
      <p className={styles.hint}>{text.hint}</p>
      {failed ? <p role="alert">{text.error}</p> : rows ? <dl style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "8px 16px", fontSize: 13 }}>
        {rows.map((row, i) => <div key={text.fields[i]} style={{ display: "contents" }}>
          <dt className={styles.hint} style={{ margin: 0 }}>{text.fields[i]}</dt><dd style={{ margin: 0, whiteSpace: "pre-wrap" }}>{row || text.unknown}</dd>
        </div>)}
      </dl> : <p>{preview ? text.unknown : t("chat.loadingSession")}</p>}
      <div className={styles.row} style={{ marginTop: 16 }}>
        <button type="button" disabled={saving} onClick={onNewTask}>{text.fresh}</button>
        <button type="button" disabled={!card || failed || saving} style={{ color: "var(--accent)" }} onClick={resume}>{text.resume}</button>
      </div>
    </dialog>
  </>;
}
