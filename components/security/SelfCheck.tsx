"use client";

import { useEffect, useId, useState } from "react";
import { ANSWERS, QUESTIONS, savedAnswers, tally, type Answer, type Answers } from "./self-check";

/** The browser already separates origins. Do not store the project or its addresses in the key. */
export function SelfCheck({ cwd, targets }: { cwd: string; targets: string[] }) {
  const identity = JSON.stringify([cwd, [...targets].sort()]);
  return <Questions key={identity} identity={identity} />;
}

function Questions({ identity }: { identity: string }) {
  const [saved, setSaved] = useState<{ key: string | null; answers: Answers } | null>(null);
  const name = useId();
  useEffect(() => {
    let ignore = false;
    const read = async () => {
      try {
        const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
        const key = `cuelo.security.answers.${Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
        return { key, answers: savedAnswers(localStorage, key) };
      } catch {
        // Non-secure LAN pages and browsers that disable storage can still answer in memory.
        return { key: null, answers: {} };
      }
    };
    void read().then((result) => { if (!ignore) setSaved(result); });
    return () => { ignore = true; };
  }, [identity]);
  const key = saved?.key;
  useEffect(() => {
    if (!key) return;
    const sync = (event: StorageEvent) => {
      if (event.key && !event.key.startsWith(key)) return;
      try {
        setSaved({ key, answers: savedAnswers(localStorage, key) });
      } catch {
        setSaved((old) => old && { ...old, key: null });
      }
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [key]);
  if (!saved) return null;
  const { answers } = saved;
  const counts = tally(answers);
  const first = QUESTIONS.find((question) => answers[question.id] === (counts.no ? "no" : "unsure"));
  const change = (edit: { id: string; value: Answer } | null) => {
    const next = edit ? { ...answers, [edit.id]: edit.value } : {};
    try {
      if (key && edit) localStorage.setItem(`${key}.${edit.id}`, edit.value);
      else if (key) {
        localStorage.removeItem(key);
        for (const { id } of QUESTIONS) localStorage.removeItem(`${key}.${id}`);
      }
      setSaved(key ? { key, answers: savedAnswers(localStorage, key) } : { key: null, answers: next });
    } catch {
      setSaved({ key: null, answers: next });
    }
  };
  return (
    <details className="upkeep-details security-self">
      <summary>
        <strong>직접 확인할 항목</strong>
        <span className="security-self-counts" role="status">
          {counts.no > 0 && <b className="upkeep-status" data-status="problem">조치 필요 {counts.no}</b>}
          {counts.unsure > 0 && <b className="upkeep-status" data-status="watch">확인 필요 {counts.unsure}</b>}
          {counts.open > 0 && <span>답하지 않음 {counts.open}</span>}
          {!counts.no && !counts.unsure && !counts.open && <span>모두 답함: 예 {counts.yes}, 해당 없음 {counts.na}</span>}
        </span>
        {first && <span className="security-self-preview"><b>{counts.no ? "먼저 할 일" : "확인 방법"}</b> {counts.no ? first.fix : first.find}</span>}
      </summary>
      <p className="upkeep-note">자동 점검으로 알 수 없는 운영 설정입니다. ‘모르겠음’을 고르면 확인 방법이 나옵니다.</p>
      {key ? <p className="upkeep-note">답은 이 브라우저에만 저장합니다.</p> : <p className="upkeep-note" role="status">이 브라우저에 답을 저장할 수 없습니다. 화면을 벗어나면 변경한 답이 사라질 수 있습니다.</p>}
      {QUESTIONS.map((question) => (
        <fieldset className="security-checks" key={question.id}>
          <legend className="security-field-label">{question.ask}</legend>
          <div className="security-self-answers">
            {ANSWERS.filter((answer) => answer.id !== "na" || question.na).map((answer) => (
              <label className="security-check" key={answer.id}>
                <input type="radio" name={`${name}${question.id}`} checked={answers[question.id] === answer.id}
                  onChange={() => change({ id: question.id, value: answer.id })} />
                {answer.label}
              </label>
            ))}
          </div>
          {question.na && <p className="upkeep-note">해당 없음: {question.na}</p>}
          {answers[question.id] === "no" && <p className="upkeep-line"><b>할 일</b> {question.fix}</p>}
          {answers[question.id] === "unsure" && <p className="upkeep-line"><b>확인 방법</b> {question.find}</p>}
        </fieldset>
      ))}
      <button type="button" className="upkeep-button" disabled={counts.open === QUESTIONS.length} onClick={() => change(null)}>답 모두 지우기</button>
    </details>
  );
}
