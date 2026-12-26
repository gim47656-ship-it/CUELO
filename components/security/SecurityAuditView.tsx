"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { getFileName } from "@/lib/file-paths";
import { useDialogFocus } from "../app-shell/dialog-focus";
import { MarkdownBody } from "../MarkdownBody";
import { CHECK_LABELS, MODE_GUIDE, RISK_LABELS, RISK_LEVELS, defaultFixTargets } from "@/lib/security-audit/guide";
import { SEVERITY_LABELS, STATE_LABELS, STATUS_LABELS } from "@/lib/security-audit/labels";
import type { AuditMode, AuditSummary, AuditView, FixPromptResponse, RiskLevel, SafetyLevel, ScopeResponse, SecurityScope, TargetCandidate, TargetsResponse } from "@/lib/security-audit/types";
import type { SessionInfo } from "@/lib/types";
import { ScopeForm } from "./ScopeForm";
import { emptyApproval, formFromScope, withTargets, type FormState } from "./form-plan";
import { SelfCheck } from "./SelfCheck";

const POLL_MS = 1000;
/** 좁은 화면(상세 칸이 아래로 내려간 배치)에서만 고른 항목으로 화면을 옮긴다. */
const STACKED_QUERY = "(max-width: 1231px)";
/** 상태 글자색은 보수 화면의 네 단계를 그대로 쓴다. */
const RISK_TONE: Record<RiskLevel, string> = { fix_now: "problem", review: "watch", note: "unknown" };
const LEVEL_TONE: Record<SafetyLevel, string> = { danger: "problem", caution: "watch", safe: "ok", unknown: "unknown", running: "unknown" };
/** 신호등에서 켜지는 자리. 판단을 보류했거나 점검 중이면 아무것도 켜지 않는다. */
const LIGHTS = ["danger", "caution", "safe"] as const satisfies readonly SafetyLevel[];

const dateTime = (iso: string) => new Date(iso).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", redirect: "error", ...init });
  const body = await response.json().catch(() => null) as (T & { error?: string }) | null;
  if (!response.ok || !body) throw new Error(body?.error ?? `HTTP ${response.status}`);
  return body;
}
const sendJson = <T,>(url: string, method: string, body: unknown) => request<T>(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function describeSummary({ status, overview: { counts, level, levelLabel } }: AuditSummary): string {
  if (status !== "completed") return level === "danger" || level === "caution" ? `${levelLabel} · ${STATUS_LABELS[status]}` : STATUS_LABELS[status];
  if (counts.fixNow) return `${RISK_LABELS.fix_now} ${counts.fixNow}건`;
  if (level === "unknown") return levelLabel;
  return counts.later ? `살펴볼 항목 ${counts.later}건` : levelLabel;
}

function FindingDetail({ finding, compared, busy, onFix }: { finding: AuditView["findings"][number]; compared: boolean; busy: boolean; onFix: () => void }) {
  const { guide } = finding;
  return (
    <div className="upkeep-detail" data-finding-detail={finding.id}>
      <h3 className="upkeep-detail-title">{guide.title}</h3>
      <p className="upkeep-detail-state">
        <span className="upkeep-status" data-status={RISK_TONE[guide.risk]}>{guide.riskLabel}</span>
        <span className="upkeep-line">찾은 곳: {guide.foundInLabel}</span>
        {compared && <span className="upkeep-line">{finding.isNew === undefined ? "비교 못 함" : finding.isNew ? "새로 발견됨" : "지난 점검에도 있던 문제"}</span>}
      </p>
      <div className="upkeep-block security-explain"><h4>왜 위험한가요?</h4><p>{guide.why}</p></div>
      <div className="upkeep-block security-explain"><h4>어떻게 고치나요?</h4><p>{guide.fix}</p></div>
      <div className="upkeep-actions">
        <button type="button" className="upkeep-button" disabled={busy} onClick={onFix}>CUELO에게 고치기 맡기기</button>
      </div>
      <details className="upkeep-details">
        <summary>기술 상세·증거 보기</summary>
        <div className="upkeep-detail security-technical">
          <div className="upkeep-block"><h4>기술 이름</h4><p className="upkeep-line">{finding.title}</p></div>
          <div className="upkeep-block"><h4>심각도와 규칙</h4><p className="upkeep-line">{[SEVERITY_LABELS[finding.severity], finding.ruleId, finding.cwe].filter(Boolean).join(", ")}</p></div>
          <div className="upkeep-block"><h4>위치</h4><p className="upkeep-line security-target">{finding.target}</p></div>
          <div className="upkeep-block"><h4>증거</h4><pre className="upkeep-quote">{finding.evidence}</pre></div>
          <div className="upkeep-block"><h4>기술 조치</h4><MarkdownBody className="security-remediation">{finding.remediation}</MarkdownBody></div>
        </div>
      </details>
    </div>
  );
}

/** 결과 맨 위의 결론: 신호등, 건수, 먼저 할 일, 가장 급한 묶음 맡기기. */
function Overview({ audit, busy, onFix }: { audit: AuditView; busy: boolean; onFix: () => void }) {
  const { level, levelLabel, headline, nextStep, counts, notices } = audit.overview;
  const group = defaultFixTargets(audit.findings);
  return (
    <section className="security-overview" data-level={level} aria-labelledby="security-overview-title">
      <div className="security-overview-head">
        <span className="security-lights" aria-hidden="true">{LIGHTS.map((light) => <i key={light} data-light={light} data-on={light === level || undefined} />)}</span>
        <div>
          <span className="upkeep-status" data-status={LEVEL_TONE[level]}>{levelLabel}</span>
          <h4 id="security-overview-title">{headline}</h4>
        </div>
      </div>
      <dl className="upkeep-values security-tally">
        <div data-status={counts.fixNow ? "problem" : undefined}><dt>지금 바로 고칠 문제</dt><dd>{counts.fixNow}건</dd></div>
        <div><dt>여유 있을 때 볼 항목</dt><dd>{counts.later}건</dd></div>
        <div><dt>이상 없는 항목</dt><dd>{counts.safe}개</dd></div>
        {counts.unfinished ? <div data-status="watch"><dt>확인하지 못함</dt><dd>{counts.unfinished}개</dd></div> : null}
      </dl>
      <p className="security-next"><strong>{level === "running" ? "안내" : "지금 가장 먼저 할 일"}</strong> {nextStep}</p>
      {notices.map((notice) => <p key={notice.id} className={notice.id === "unlinked" ? "upkeep-banner" : "upkeep-note"} data-notice={notice.id}>{notice.text}</p>)}
      {audit.status !== "running" && group.length && audit.findings[0].guide.risk !== "note" ? (
        <div className="upkeep-actions">
          <button type="button" className="upkeep-button" data-variant="primary" disabled={busy} onClick={onFix}>CUELO에게 고치기 맡기기 ({group.length}건)</button>
          <span className="upkeep-note">새 대화에 수정 요청을 채워 드립니다. 확인하고 보내면 시작합니다.</span>
        </div>
      ) : null}
    </section>
  );
}

function Changes({ audit }: { audit: AuditView }) {
  const { changes } = audit.overview;
  if (!changes) return audit.status === "completed"
    ? <p className="upkeep-summary">비교할 이전 점검이 없습니다. 같은 주소를 다시 점검하면 달라진 점을 여기에 보여 줍니다.</p>
    : null;
  return (
    <div className="security-changes">
      <p>
        <span>지난 점검과 비교</span>
        <strong data-tone={changes.resolved ? "ok" : undefined}>해결됨 {changes.resolved}건</strong>
        <strong data-tone={changes.added ? "problem" : undefined}>새로 발견됨 {changes.added}건</strong>
        <strong>그대로 {changes.unchanged}건</strong>
      </p>
      {changes.notCompared ? <p className="upkeep-note">지난번에 확인하지 않은 항목에서 나온 {changes.notCompared}건은 비교에서 뺐습니다.</p> : null}
      {audit.comparison?.resolved.length ? (
        <details className="upkeep-details">
          <summary>해결된 문제 보기</summary>
          <ul className="upkeep-evidence">{audit.comparison.resolved.map((item) => <li key={item.id}>{item.easyTitle}<span className="security-target">{item.target}</span></li>)}</ul>
        </details>
      ) : null}
    </div>
  );
}

function AuditResult({ cwd, audit, report, busy, pick, onPick, onRerun, onCancel, onFix }: {
  cwd: string;
  audit: AuditView;
  report: string | null;
  busy: boolean;
  pick: string | null;
  onPick: (id: string) => void;
  onRerun: () => void;
  onCancel: () => void;
  /** 가장 급한 묶음을 맡긴다. */
  onFix: () => void;
}) {
  const [filter, setFilter] = useState<RiskLevel | null>(null);
  const [showReport, setShowReport] = useState(false);
  const running = audit.status === "running";
  const ofRisk = (risk: RiskLevel) => audit.findings.filter((finding) => finding.guide.risk === risk);
  const shown = filter ? ofRisk(filter) : audit.findings;
  const settled = audit.checks.filter((check) => check.state !== "pending" && check.state !== "running").length;
  const current = audit.checks.find((check) => check.state === "running");
  const found = new Set(audit.findings.map((finding) => finding.check));

  return (
    <section className="upkeep-section" aria-labelledby="security-result-title">
      <div className="upkeep-section-head">
        <div className="upkeep-section-title">
          <h3 id="security-result-title">{dateTime(audit.startedAt)} 점검</h3>
          <span className="upkeep-status" data-status={LEVEL_TONE[audit.overview.level]} data-audit-status={audit.status}>{STATUS_LABELS[audit.status]}</span>
        </div>
        <div className="upkeep-actions">
          {report ? (
            <button type="button" className="upkeep-button" aria-pressed={showReport} data-variant={showReport ? "chosen" : undefined} onClick={() => setShowReport((value) => !value)}>
              {showReport ? "목록 보기" : "보고서 보기"}
            </button>
          ) : null}
          {running
            ? <button type="button" className="upkeep-button" disabled={busy} onClick={onCancel}>점검 중지</button>
            : <button type="button" className="upkeep-button" disabled={busy} onClick={onRerun}>다시 점검</button>}
        </div>
      </div>
      <p className="upkeep-summary"><strong>{audit.targets.join(", ")}</strong> {MODE_GUIDE[audit.mode].label}</p>

      <Overview audit={audit} busy={busy} onFix={onFix} />
      {running ? (
        <div className="security-progress">
          <progress max={audit.checks.length || 1} value={settled} aria-label="점검 진행" />
          <p role="status">{current ? `${CHECK_LABELS[current.id]} 확인 중` : "점검 중"} (전체 {audit.checks.length}개 중 {audit.checks.filter((check) => check.state === "done").length}개 확인)</p>
        </div>
      ) : null}
      {audit.error ? <p className="upkeep-banner" role="alert">{audit.error}</p> : null}
      {!running && audit.overview.counts.unfinished > 0 && (
        <p className="upkeep-banner">확인하지 못한 항목: {audit.checks.filter((check) => check.state !== "done").map((check) => CHECK_LABELS[check.id]).join(", ")}</p>
      )}
      {!running && <SelfCheck cwd={cwd} targets={audit.targets} />}
      <Changes audit={audit} />

      {showReport && report ? <MarkdownBody className="security-report">{report}</MarkdownBody> : (
        <>
          {audit.findings.length ? (
            <div className="upkeep-actions" role="group" aria-label="위험도로 골라 보기">
              <button type="button" className="upkeep-button" data-variant={filter === null ? "chosen" : undefined} aria-pressed={filter === null} onClick={() => setFilter(null)}>전체 {audit.findings.length}</button>
              {RISK_LEVELS.map((risk) => (
                <button
                  key={risk}
                  type="button"
                  className="upkeep-button"
                  data-variant={filter === risk ? "chosen" : undefined}
                  aria-pressed={filter === risk}
                  onClick={() => setFilter(risk)}
                >
                  {RISK_LABELS[risk]} {ofRisk(risk).length}
                </button>
              ))}
            </div>
          ) : null}
          {shown.length ? (
            <table className="upkeep-table" data-kind="findings">
              <thead><tr><th scope="col">위험도</th><th scope="col">문제</th><th scope="col">위치</th></tr></thead>
              <tbody>
                {shown.map((finding) => (
                  <tr key={finding.id} className="upkeep-row" aria-selected={finding.id === pick} data-finding={finding.ruleId}>
                    <td className="upkeep-cell-status"><span className="upkeep-status" data-status={RISK_TONE[finding.guide.risk]}>{finding.guide.riskLabel}</span></td>
                    <th scope="row" className="upkeep-cell-label">
                      <button type="button" className="upkeep-row-select" aria-pressed={finding.id === pick} onClick={() => onPick(finding.id)}>{finding.guide.title}</button>
                      {audit.comparison && <span className="upkeep-cell-sub">{finding.isNew === undefined ? "비교 못 함" : finding.isNew ? "새로 발견됨" : "그대로"}</span>}
                    </th>
                    <td className="security-cell-target">{finding.target}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="upkeep-empty">
              {audit.findings.length ? "이 위험도의 문제는 없습니다." : running ? "아직 발견한 문제가 없습니다." : audit.overview.level === "safe" ? "끝낸 점검 항목에서 발견한 문제가 없습니다." : "점검하지 못한 부분은 안전한지 알 수 없습니다."}
            </p>
          )}
          <h4 className="security-subtitle">무엇을 확인했나요?</h4>
          <ul className="security-check-list">
            {audit.checks.map((check) => (
              <li key={check.id} data-check={check.id} data-state={check.state}>
                <span>{CHECK_LABELS[check.id]}</span>
                {check.state === "done"
                  ? <span className="upkeep-status" data-status={found.has(check.id) ? "watch" : "ok"}>{found.has(check.id) ? "문제 발견" : "이상 없음"}</span>
                  : <span className="upkeep-status" data-status={check.state === "error" ? "watch" : "unknown"}>{!running && (check.state === "pending" || check.state === "running") ? "확인 못 함" : STATE_LABELS[check.state]}</span>}
                {check.note ? <span className="upkeep-note">{check.note}</span> : null}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** 한 프로젝트의 범위 설정과 점검 기록. 프로젝트를 바꾸면 새로 마운트돼 앞 프로젝트의 응답이 섞이지 않는다. */
function ProjectAudits({ cwd, open, onStartFix }: { cwd: string; open: boolean; onStartFix: (prompt: string, cwd: string) => void }) {
  const query = `cwd=${encodeURIComponent(cwd)}`;
  const [saved, setSaved] = useState<ScopeResponse | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  /** 프로젝트에서 찾은 주소. null이면 아직 찾는 중이다. */
  const [candidates, setCandidates] = useState<TargetCandidate[] | null>(null);
  const [lookupFailed, setLookupFailed] = useState(false);
  const [audits, setAudits] = useState<AuditSummary[]>([]);
  const [historyState, setHistoryState] = useState<"loading" | "ready" | "failed">("loading");
  const historyRequest = useRef(0);
  /** null이면 새 점검 설정을 보인다. */
  const [auditId, setAuditId] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [readError, setReadError] = useState<string | null>(null);
  const [result, setResult] = useState<{ audit: AuditView; report: string | null } | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inspectorRef = useRef<HTMLElement>(null);

  const loadScope = useCallback(async () => {
    try {
      const response = await request<ScopeResponse>(`/api/security/scope?${query}`);
      setSaved(response);
      setForm(formFromScope(response.scope, response.exists));
      setError(response.error ?? null);
    } catch (failure) {
      setError(messageOf(failure));
    }
  }, [query]);
  const loadCandidates = useCallback(async () => {
    try {
      const { candidates: found } = await request<TargetsResponse>(`/api/security/targets?${query}`);
      if (!Array.isArray(found)) throw new Error("주소 목록이 없습니다.");
      setLookupFailed(false);
      setCandidates(found);
      return found;
    } catch {
      setLookupFailed(true);
      setCandidates([]);
      return [];
    }
  }, [query]);
  const loadAudits = useCallback(async () => {
    const id = ++historyRequest.current;
    setHistoryState("loading");
    try {
      const { audits: list } = await request<{ audits: AuditSummary[] }>(`/api/security/audits?${query}`);
      if (id !== historyRequest.current) return [];
      if (!Array.isArray(list)) throw new Error("점검 기록을 읽을 수 없습니다.");
      setAudits(list);
      setHistoryState("ready");
      return list;
    } catch {
      if (id === historyRequest.current) setHistoryState("failed");
      return [];
    }
  }, [query]);

  useEffect(() => {
    let ignore = false;
    void Promise.all([loadCandidates(), loadScope()]).then(([found]) => {
      if (!ignore && found.length === 1) setForm((current) => (current && !current.methodChosen && !current.targets.trim() ? withTargets(current, found[0].url) : current));
    });
    return () => { ignore = true; };
  }, [loadCandidates, loadScope]);
  useEffect(() => {
    if (!open || auditId) setForm((current) => current && { ...current, ...emptyApproval });
  }, [open, auditId]);
  useEffect(() => {
    if (!open) return;
    let ignore = false;
    loadAudits().then((list) => {
      // A run started earlier (or on another device) is shown right away.
      const running = list.find((audit) => audit.status === "running");
      if (!ignore && running) setAuditId((current) => current ?? running.id);
    });
    return () => { ignore = true; };
  }, [loadAudits, open]);

  // 고른 점검을 읽고, 진행 중이면 끝날 때까지 1초마다 다시 읽는다. 화면을 닫으면 멈추고 점검은 서버에서 계속된다.
  useEffect(() => {
    if (!auditId || !open) return;
    let ignore = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wasRunning = false;
    const poll = async () => {
      try {
        const next = await request<{ audit: AuditView; report: string | null }>(`/api/security/audits/${auditId}?${query}`);
        if (ignore) return;
        setResult(next);
        setAudits((list) => list.map((item) => item.id === auditId ? {
          ...item, status: next.audit.status, overview: next.audit.overview,
        } : item));
        setReadError(null);
        if (next.audit.status === "running") {
          wasRunning = true;
          timer = setTimeout(() => void poll(), POLL_MS);
        } else if (wasRunning) await loadAudits();
      } catch (failure) {
        if (ignore) return;
        setReadError(`점검 상태를 읽지 못했습니다: ${messageOf(failure)}`);
        if (wasRunning) timer = setTimeout(() => void poll(), POLL_MS * 3);
      }
    };
    void poll();
    return () => { ignore = true; clearTimeout(timer); };
  }, [auditId, loadAudits, open, query, retry]);

  const show = (id: string | null) => {
    // 이미 보고 있는 점검을 다시 누르면 결과를 지우지 않는다.
    if (id !== null && id === auditId) return;
    setAuditId(id);
    setReadError(null);
    setResult(null);
    setPick(null);
    setError(id === null ? saved?.error ?? (!form ? "점검 설정을 다시 읽어 주세요." : null) : null);
    setNotice(null);
  };

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  };

  const save = async (scope: SecurityScope, attested: boolean) => {
    setForm((current) => current && { ...current, ...emptyApproval });
    const response = await sendJson<ScopeResponse>("/api/security/scope", "PUT", { cwd, scope, revision: saved?.revision ?? null, attested });
    if (response.error) throw new Error(response.error);
    if (!response.revision) throw new Error("설정 버전을 확인할 수 없습니다. 파일을 다시 불러와 주세요.");
    setSaved(response);
    return response.revision;
  };
  const begin = async (mode: AuditMode, extra: object = {}) => {
    const { audit } = await sendJson<{ audit: AuditView }>("/api/security/audits", "POST", { cwd, mode, ...extra });
    show(audit.id);
    setResult({ audit, report: null });
    await loadAudits();
  };
  /** 고칠 문제를 적은 초안을 받아 새 대화를 연다. `findingId`가 없으면 가장 급한 묶음이다. */
  const fix = (id: string, findingId?: string) => void run(async () => {
    const { prompt } = await request<FixPromptResponse>(`/api/security/audits/${id}/fix-prompt?${query}${findingId ? `&finding=${encodeURIComponent(findingId)}` : ""}`);
    onStartFix(prompt, cwd);
  });

  const audit = result?.audit.id === auditId ? result?.audit ?? null : null;
  const finding = audit?.findings.find((item) => item.id === pick) ?? audit?.findings[0] ?? null;

  const historyLabel = historyState === "loading" ? "점검 기록 읽는 중" : historyState === "failed" ? "기록 확인 못 함"
    : audits.length ? `점검 기록 ${audits.length}건` : "점검 기록 없음";
  return (
    <>
      <nav className="upkeep-list security-history" aria-label="점검 기록">
        <button type="button" className="upkeep-section-item" disabled={busy} aria-pressed={auditId === null} onClick={() => show(null)}>
          <span className="upkeep-section-name">새 점검</span>
        </button>
        <label className="security-field security-history-picker">
          <select aria-label="점검 기록 선택" value={auditId ?? ""} disabled={busy || !audits.length} onChange={(event) => show(event.target.value || null)}>
            <option value="">{historyLabel}</option>
            {audits.map((item) => <option key={item.id} value={item.id}>{dateTime(item.startedAt)} · {describeSummary(item)}</option>)}
          </select>
        </label>
        <h3 className="upkeep-group-title">점검 기록</h3>
        {historyState === "failed" && <div className="security-history-error" role="alert">
          <p className="upkeep-note">점검 기록을 불러오지 못했습니다.</p>
          <button type="button" className="upkeep-button" disabled={busy} onClick={() => void loadAudits()}>기록 다시 읽기</button>
        </div>}
        {audits.length ? audits.map((item) => (
          <button key={item.id} type="button" className="upkeep-section-item" disabled={busy} aria-pressed={auditId === item.id} data-audit={item.id} onClick={() => show(item.id)}>
            <span className="upkeep-section-name">{dateTime(item.startedAt)}</span>
            <span className="upkeep-status" data-status={LEVEL_TONE[item.overview.level]}>{describeSummary(item)}</span>
          </button>
        )) : historyState !== "failed" && <p className="upkeep-note security-pad">{historyLabel}</p>}
      </nav>

      <div className="upkeep-main">
        {auditId === null ? (
          <section className="upkeep-section" aria-labelledby="security-new-title">
            <div className="upkeep-section-title"><h3 id="security-new-title">내 서비스 간편 점검</h3></div>
            {notice ? <p className="upkeep-summary" role="status">{notice}</p> : null}
            {form ? (
              <ScopeForm
                cwd={cwd}
                form={form}
                exists={saved?.exists ?? false}
                candidates={candidates}
                lookupFailed={lookupFailed}
                busy={busy}
                error={error}
                onChange={(next) => { setForm(next); setNotice(null); }}
                onReload={() => { setForm({ ...form, ...emptyApproval }); void run(loadScope); }}
                onDetect={() => {
                  setCandidates(null);
                  void loadCandidates();
                }}
                onSave={(scope) => void run(async () => {
                  await save(scope, form.attested);
                  setNotice("점검 설정을 저장했습니다.");
                })}
                onStart={(scope, accessControl) => void run(async () => {
                  const revision = await save(scope, form.attested);
                  await begin(scope.mode, { revision, ...(scope.mode === "active" && { approved: form.approved, accessControl }) });
                })}
              />
            ) : error ? (
              <div className="upkeep-empty" role="alert">
                <p>{error}</p>
                <button type="button" className="upkeep-button" onClick={() => void run(loadScope)}>다시 시도</button>
              </div>
            ) : <p className="upkeep-empty" role="status">점검 설정을 읽는 중입니다.</p>}
          </section>
        ) : (
          <>
            {error ? <p className="upkeep-banner" role="alert">{error}</p> : null}
            {readError && <div className="upkeep-banner" role="alert">
              {readError} <button type="button" className="upkeep-button" onClick={() => { setReadError(null); setRetry((n) => n + 1); }}>결과 다시 읽기</button>
            </div>}
            {audit ? (
              <AuditResult
                key={audit.id}
                cwd={cwd}
                audit={audit}
                report={result?.report ?? null}
                busy={busy}
                pick={finding?.id ?? null}
                onPick={(id) => {
                  setPick(id);
                  if (window.matchMedia(STACKED_QUERY).matches) window.requestAnimationFrame(() => inspectorRef.current?.scrollIntoView({ block: "start" }));
                }}
                onFix={() => fix(audit.id)}
                onCancel={() => void run(async () => { await request(`/api/security/audits/${audit.id}?${query}`, { method: "DELETE" }); })}
                onRerun={() => {
                  // 로그인 헤더는 저장하지 않으므로 active는 설정 화면에서 다시 받고 승인도 다시 받는다.
                  if (audit.mode !== "active" && audit.status === "completed") {
                    void run(() => begin(audit.mode, { rerunOf: audit.id }));
                    return;
                  }
                  show(null);
                  if (form) setForm({ ...form, ...emptyApproval, scope: { ...form.scope, mode: audit.mode } });
                }}
              />
            ) : !readError && <p className="upkeep-empty" role="status">점검 결과를 읽는 중입니다.</p>}
          </>
        )}
      </div>

      <aside ref={inspectorRef} className="upkeep-inspector" aria-label="자세히">
        {audit ? (
          finding
            ? <FindingDetail key={finding.id} finding={finding} compared={!!audit.comparison} busy={busy} onFix={() => fix(audit.id, finding.id)} />
            : <p className="upkeep-note">문제가 발견되면 왜 위험한지와 고치는 방법이 여기에 나옵니다.</p>
        ) : (
          <div className="upkeep-detail">
            <h3 className="upkeep-detail-title">점검이 하는 일</h3>
            <p className="upkeep-line">내 서비스의 주소와 프로젝트 파일을 확인합니다. 자동 점검 결과는 선택한 항목에만 해당합니다. 관리자 권한이나 계정 보호 설정은 직접 확인하세요.</p>
            <p className="upkeep-line">개인정보와 비밀키는 가린 뒤 저장합니다. 결과는 프로젝트의 <code>.cuelo-security</code> 폴더에만 남고 Git에는 올라가지 않습니다.</p>
          </div>
        )}
      </aside>
    </>
  );
}

/**
 * 보안점검. 사이드바 「보안점검」이나 `/?view=security`로 열리고 보수 화면처럼 작업 화면 위를 덮는다.
 * 닫아도 마운트된 채 남아 입력하던 설정이 그대로다.
 */
export function SecurityAuditView({ open, onClose, sessions, currentCwd, onStartFix }: {
  open: boolean;
  onClose: () => void;
  /** 세션이 있는 프로젝트가 점검 대상 목록이 된다. */
  sessions: SessionInfo[];
  /** 지금 보고 있는 대화의 프로젝트. 화면을 열 때 이 프로젝트를 고른다. */
  currentCwd: string | null;
  /** 수정 지시 초안을 그 프로젝트의 새 대화 입력창에 넣고 연다. */
  onStartFix: (prompt: string, cwd: string) => void;
}) {
  const rootRef = useRef<HTMLElement>(null);
  const [chosen, setChosen] = useState<{ from: string | null; cwd: string } | null>(null);
  useDialogFocus(rootRef, open);
  const projects = useMemo(() => {
    const roots = new Set(sessions.map((session) => session.projectRoot ?? session.cwd).filter(Boolean));
    if (currentCwd) roots.add(currentCwd);
    return [...roots].map((cwd) => ({ cwd, name: getFileName(cwd) || cwd })).sort((a, b) => a.name.localeCompare(b.name, "ko"));
  }, [currentCwd, sessions]);
  // 직접 고른 프로젝트는 대화의 프로젝트가 바뀌기 전까지 유지한다.
  const cwd = (chosen?.from === currentCwd ? chosen.cwd : null) ?? currentCwd ?? projects[0]?.cwd ?? null;

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };

  return (
    <section ref={rootRef} className="upkeep-view security-view" role="dialog" aria-modal="true" aria-labelledby="security-title" tabIndex={-1} hidden={!open} onKeyDown={onKeyDown}>
      <header className="upkeep-list security-list-head">
        <div className="upkeep-list-bar">
          <button type="button" className="upkeep-back" onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m12 19-7-7 7-7" />
              <path d="M19 12H5" />
            </svg>
            대화로
          </button>
        </div>
        <h2 id="security-title">보안점검</h2>
        {cwd ? (
          <label className="security-field security-pad">
            <span className="security-field-label">프로젝트</span>
            <select value={cwd} title={cwd} onChange={(event) => setChosen({ from: currentCwd, cwd: event.target.value })}>
              {projects.map((project) => <option key={project.cwd} value={project.cwd}>{project.name}</option>)}
            </select>
          </label>
        ) : null}
      </header>
      {cwd ? <ProjectAudits key={cwd} cwd={cwd} open={open} onStartFix={onStartFix} /> : (
        <div className="upkeep-main"><p className="upkeep-empty">점검할 프로젝트가 없습니다. 대화 화면에서 프로젝트 폴더를 먼저 열어 주세요.</p></div>
      )}
    </section>
  );
}
