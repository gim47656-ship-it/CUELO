"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { getFileName } from "@/lib/file-paths";
import { useDialogFocus } from "../app-shell/dialog-focus";
import { MarkdownBody } from "../MarkdownBody";
import { SEVERITY_LABELS, STATE_LABELS, STATUS_LABELS } from "@/lib/security-audit/labels";
import { CHECKS, SEVERITIES, countSeverities, type AuditMode, type AuditRecord, type AuditSummary, type Finding, type ScopeResponse, type Severity } from "@/lib/security-audit/types";
import type { SessionInfo } from "@/lib/types";
import { ScopeForm, accessControlFromForm, formFromScope, scopeFromForm, type FormState } from "./ScopeForm";

const POLL_MS = 1000;
/** 좁은 화면(상세 칸이 아래로 내려간 배치)에서만 고른 항목으로 화면을 옮긴다. */
const STACKED_QUERY = "(max-width: 1231px)";
/** 상태 글자색은 보수 화면의 네 단계를 그대로 쓴다. */
const SEVERITY_TONE: Record<Severity, string> = { critical: "problem", high: "problem", medium: "watch", low: "unknown", info: "unknown" };

const dateTime = (iso: string) => new Date(iso).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, { cache: "no-store", ...init });
  const body = await response.json().catch(() => null) as (T & { error?: string }) | null;
  if (!response.ok || !body) throw new Error(body?.error ?? `HTTP ${response.status}`);
  return body;
}
const sendJson = <T,>(url: string, method: string, body: unknown) => request<T>(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function describeCounts(summary: AuditSummary): string {
  if (summary.status === "running") return STATUS_LABELS.running;
  const serious = summary.counts.critical + summary.counts.high;
  const total = SEVERITIES.reduce((sum, severity) => sum + summary.counts[severity], 0);
  if (summary.status !== "completed") return STATUS_LABELS[summary.status];
  if (serious) return `심각·높음 ${serious}건`;
  if (total) return `${total}건`;
  return summary.unfinished ? "일부 미확인" : "발견 없음";
}

function FindingDetail({ finding }: { finding: Finding }) {
  return (
    <div className="upkeep-detail" data-finding-detail={finding.id}>
      <h3 className="upkeep-detail-title">{finding.title}</h3>
      <p className="upkeep-detail-state">
        <span className="upkeep-status" data-status={SEVERITY_TONE[finding.severity]}>{SEVERITY_LABELS[finding.severity]}</span>
        <span className="upkeep-line">{[finding.isNew ? "새로 발견" : null, finding.cwe].filter(Boolean).join(" · ")}</span>
      </p>
      <div className="upkeep-block"><h4>대상</h4><p className="upkeep-line security-target">{finding.target}</p></div>
      <div className="upkeep-block"><h4>증거</h4><pre className="upkeep-quote">{finding.evidence}</pre></div>
      <div className="upkeep-block"><h4>수정안</h4><MarkdownBody className="security-remediation">{finding.remediation}</MarkdownBody></div>
    </div>
  );
}

function AuditResult({ audit, report, busy, pick, onPick, onRerun, onCancel }: {
  audit: AuditRecord;
  report: string | null;
  busy: boolean;
  pick: string | null;
  onPick: (id: string) => void;
  onRerun: () => void;
  onCancel: () => void;
}) {
  const [filter, setFilter] = useState<Severity | null>(null);
  const [showReport, setShowReport] = useState(false);
  const running = audit.status === "running";
  const counts = countSeverities(audit.findings);
  const shown = filter ? audit.findings.filter((finding) => finding.severity === filter) : audit.findings;
  const settled = audit.checks.filter((check) => check.state !== "pending" && check.state !== "running").length;
  const unfinished = audit.checks.filter((check) => check.state === "error").length;
  const current = audit.checks.find((check) => check.state === "running");
  const labelOf = (id: string) => CHECKS.find((check) => check.id === id)?.label ?? id;

  return (
    <section className="upkeep-section" aria-labelledby="security-result-title">
      <div className="upkeep-section-head">
        <div className="upkeep-section-title">
          <h3 id="security-result-title">{dateTime(audit.startedAt)} 점검</h3>
          <span className="upkeep-status" data-status={audit.status === "completed" ? "ok" : running ? "unknown" : "watch"} data-audit-status={audit.status}>{STATUS_LABELS[audit.status]}</span>
        </div>
        <div className="upkeep-actions">
          {report ? (
            <button type="button" className="upkeep-button" aria-pressed={showReport} data-variant={showReport ? "chosen" : undefined} onClick={() => setShowReport((value) => !value)}>
              {showReport ? "목록 보기" : "보고서 보기"}
            </button>
          ) : null}
          {running
            ? <button type="button" className="upkeep-button" disabled={busy} onClick={onCancel}>점검 중지</button>
            : <button type="button" className="upkeep-button" data-variant="primary" disabled={busy} onClick={onRerun}>다시 점검</button>}
        </div>
      </div>
      <p className="upkeep-summary">{audit.mode} · {audit.targets.join(", ")} · 요청 {audit.requests}회</p>

      {running ? (
        <div className="security-progress">
          <progress max={audit.checks.length} value={settled} aria-label="점검 진행" />
          <p role="status">{current ? `${labelOf(current.id)} 확인 중` : "소유 확인 중"} ({settled}/{audit.checks.length})</p>
        </div>
      ) : null}
      {audit.error ? <p className="upkeep-banner" role="alert">{audit.error}</p> : null}
      {!running && unfinished ? <p className="upkeep-banner">점검 항목 {unfinished}개를 끝내지 못했습니다. 발견한 문제가 없어도 안전하다는 뜻은 아닙니다.</p> : null}
      {audit.comparison ? (
        <p className="upkeep-summary">
          지난 점검보다 새로 나온 문제 {audit.findings.filter((finding) => finding.isNew).length}건, 더는 나오지 않는 문제 {audit.comparison.resolved.length}건
        </p>
      ) : null}

      {showReport && report ? <MarkdownBody className="security-report">{report}</MarkdownBody> : (
        <>
          <div className="upkeep-actions" role="group" aria-label="심각도 필터">
            <button type="button" className="upkeep-button" data-variant={filter === null ? "chosen" : undefined} aria-pressed={filter === null} onClick={() => setFilter(null)}>전체 {audit.findings.length}</button>
            {SEVERITIES.map((severity) => (
              <button
                key={severity}
                type="button"
                className="upkeep-button"
                data-variant={filter === severity ? "chosen" : undefined}
                aria-pressed={filter === severity}
                onClick={() => setFilter(severity)}
              >
                {SEVERITY_LABELS[severity]} {counts[severity]}
              </button>
            ))}
          </div>
          {shown.length ? (
            <table className="upkeep-table" data-kind="findings">
              <thead><tr><th scope="col">심각도</th><th scope="col">문제</th><th scope="col">대상</th></tr></thead>
              <tbody>
                {shown.map((finding) => (
                  <tr key={finding.id} className="upkeep-row" aria-selected={finding.id === pick} data-finding={finding.ruleId}>
                    <td className="upkeep-cell-status"><span className="upkeep-status" data-status={SEVERITY_TONE[finding.severity]}>{SEVERITY_LABELS[finding.severity]}</span></td>
                    <th scope="row" className="upkeep-cell-label">
                      <button type="button" className="upkeep-row-select" aria-pressed={finding.id === pick} onClick={() => onPick(finding.id)}>{finding.title}</button>
                      {finding.isNew ? <span className="upkeep-cell-sub">새로 발견</span> : null}
                    </th>
                    <td className="security-cell-target">{finding.target}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="upkeep-empty">
              {audit.findings.length ? "이 심각도의 문제는 없습니다." : running ? "아직 발견한 문제가 없습니다." : audit.status === "completed" ? "끝낸 점검 항목에서 발견한 문제가 없습니다." : "점검을 끝내지 못해 결과가 없습니다."}
            </p>
          )}
          <h4 className="security-subtitle">점검 항목</h4>
          <ul className="security-check-list">
            {audit.checks.map((check) => (
              <li key={check.id} data-check={check.id} data-state={check.state}>
                <span>{labelOf(check.id)}</span>
                <span className="upkeep-status" data-status={check.state === "done" ? "ok" : check.state === "error" ? "watch" : "unknown"}>{STATE_LABELS[check.state]}</span>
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
function ProjectAudits({ cwd, open }: { cwd: string; open: boolean }) {
  const query = `cwd=${encodeURIComponent(cwd)}`;
  const [saved, setSaved] = useState<ScopeResponse | null>(null);
  const [form, setForm] = useState<FormState | null>(null);
  const [audits, setAudits] = useState<AuditSummary[]>([]);
  /** null이면 새 점검 설정을 보인다. */
  const [auditId, setAuditId] = useState<string | null>(null);
  const [result, setResult] = useState<{ audit: AuditRecord; report: string | null } | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const inspectorRef = useRef<HTMLElement>(null);

  const loadScope = useCallback(async () => {
    try {
      const response = await request<ScopeResponse>(`/api/security/scope?${query}`);
      setSaved(response);
      setForm(formFromScope(response.scope));
      setError(response.error ?? null);
    } catch (failure) {
      setError(messageOf(failure));
    }
  }, [query]);
  const loadAudits = useCallback(async () => {
    const { audits: list } = await request<{ audits: AuditSummary[] }>(`/api/security/audits?${query}`);
    setAudits(list);
    return list;
  }, [query]);

  useEffect(() => { void loadScope(); }, [loadScope]);
  useEffect(() => {
    if (!open) return;
    let ignore = false;
    loadAudits().then((list) => {
      // A run started earlier (or on another device) is shown right away.
      const running = list.find((audit) => audit.status === "running");
      if (!ignore && running) setAuditId((current) => current ?? running.id);
    }, (failure: unknown) => { if (!ignore) setError(messageOf(failure)); });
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
        const next = await request<{ audit: AuditRecord; report: string | null }>(`/api/security/audits/${auditId}?${query}`);
        if (ignore) return;
        setResult(next);
        setError(null);
        if (next.audit.status === "running") {
          wasRunning = true;
          timer = setTimeout(() => void poll(), POLL_MS);
        } else if (wasRunning) await loadAudits();
      } catch (failure) {
        if (ignore) return;
        setError(`점검 상태를 읽지 못했습니다: ${messageOf(failure)}`);
        if (wasRunning) timer = setTimeout(() => void poll(), POLL_MS * 3);
      }
    };
    void poll();
    return () => { ignore = true; clearTimeout(timer); };
  }, [auditId, loadAudits, open, query]);

  const show = (id: string | null) => {
    // 이미 보고 있는 점검을 다시 누르면 결과를 지우지 않는다.
    if (id !== null && id === auditId) return;
    setAuditId(id);
    setResult(null);
    setPick(null);
    setError(id === null ? saved?.error ?? null : null);
    setNotice(null);
  };

  const run = async (work: () => Promise<void>) => {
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

  const save = async (current: FormState) => {
    const response = await sendJson<ScopeResponse>("/api/security/scope", "PUT", { cwd, scope: scopeFromForm(current), revision: saved?.revision ?? null, attested: current.attested });
    setSaved(response);
  };
  const begin = async (mode: AuditMode, extra: object = {}) => {
    const { audit } = await sendJson<{ audit: AuditRecord }>("/api/security/audits", "POST", { cwd, mode, ...extra });
    show(audit.id);
    setResult({ audit, report: null });
    await loadAudits();
  };

  const audit = result?.audit.id === auditId ? result?.audit ?? null : null;
  const finding = audit?.findings.find((item) => item.id === pick) ?? audit?.findings[0] ?? null;

  return (
    <>
      <nav className="upkeep-list security-history" aria-label="점검 기록">
        <button type="button" className="upkeep-section-item" aria-pressed={auditId === null} onClick={() => show(null)}>
          <span className="upkeep-section-name">새 점검</span>
        </button>
        <h3 className="upkeep-group-title">점검 기록</h3>
        {audits.length ? audits.map((item) => (
          <button key={item.id} type="button" className="upkeep-section-item" aria-pressed={auditId === item.id} data-audit={item.id} onClick={() => show(item.id)}>
            <span className="upkeep-section-name">{dateTime(item.startedAt)}</span>
            <span className="upkeep-status" data-status={item.counts.critical + item.counts.high > 0 ? "problem" : item.status === "completed" && !item.unfinished ? "ok" : "unknown"}>{describeCounts(item)}</span>
          </button>
        )) : <p className="upkeep-note security-pad">아직 점검한 적이 없습니다.</p>}
      </nav>

      <div className="upkeep-main">
        {auditId === null ? (
          <section className="upkeep-section" aria-labelledby="security-new-title">
            <div className="upkeep-section-title"><h3 id="security-new-title">새 점검</h3></div>
            {notice ? <p className="upkeep-summary" role="status">{notice}</p> : null}
            {form ? (
              <ScopeForm
                form={form}
                exists={saved?.exists ?? false}
                busy={busy}
                error={error}
                onChange={setForm}
                onReload={() => void run(loadScope)}
                onSave={() => void run(async () => {
                  await save(form);
                  setNotice("점검 범위를 저장했습니다.");
                })}
                onStart={() => void run(async () => {
                  await save(form);
                  const isActive = form.scope.mode === "active";
                  await begin(form.scope.mode, isActive ? { approved: form.approved, accessControl: accessControlFromForm(form) } : {});
                  if (isActive) setForm({ ...form, approved: false, headerA: "", headerB: "" });
                })}
              />
            ) : error ? (
              <div className="upkeep-empty" role="alert">
                <p>{error}</p>
                <button type="button" className="upkeep-button" onClick={() => void run(loadScope)}>다시 시도</button>
              </div>
            ) : <p className="upkeep-empty" role="status">점검 범위를 읽는 중입니다.</p>}
          </section>
        ) : (
          <>
            {error ? <p className="upkeep-banner" role="alert">{error}</p> : null}
            {audit ? (
              <AuditResult
                key={audit.id}
                audit={audit}
                report={result?.report ?? null}
                busy={busy}
                pick={finding?.id ?? null}
                onPick={(id) => {
                  setPick(id);
                  if (window.matchMedia(STACKED_QUERY).matches) window.requestAnimationFrame(() => inspectorRef.current?.scrollIntoView({ block: "start" }));
                }}
                onCancel={() => void run(async () => { await request(`/api/security/audits/${audit.id}?${query}`, { method: "DELETE" }); })}
                onRerun={() => {
                  // 로그인 헤더는 저장하지 않으므로 active는 설정 화면에서 다시 받고 승인도 다시 받는다.
                  if (audit.mode !== "active") {
                    void run(() => begin(audit.mode, { rerunOf: audit.id }));
                    return;
                  }
                  show(null);
                  if (form) setForm({ ...form, scope: { ...form.scope, mode: "active" } });
                }}
              />
            ) : error ? null : <p className="upkeep-empty" role="status">점검 결과를 읽는 중입니다.</p>}
          </>
        )}
      </div>

      <aside ref={inspectorRef} className="upkeep-inspector" aria-label="자세히">
        {audit ? (
          finding ? <FindingDetail finding={finding} /> : <p className="upkeep-note">문제가 발견되면 증거와 수정안이 여기에 나옵니다.</p>
        ) : (
          <div className="upkeep-detail">
            <h3 className="upkeep-detail-title">점검이 하는 일</h3>
            <p className="upkeep-line">적어 둔 주소에만 읽기 요청을 천천히 보냅니다. 비밀번호 대입, 데이터 변경, 부하를 주는 요청은 보내지 않습니다.</p>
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
export function SecurityAuditView({ open, onClose, sessions, currentCwd }: {
  open: boolean;
  onClose: () => void;
  /** 세션이 있는 프로젝트가 점검 대상 목록이 된다. */
  sessions: SessionInfo[];
  /** 지금 보고 있는 대화의 프로젝트. 화면을 열 때 이 프로젝트를 고른다. */
  currentCwd: string | null;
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
      {cwd ? <ProjectAudits key={cwd} cwd={cwd} open={open} /> : (
        <div className="upkeep-main"><p className="upkeep-empty">점검할 프로젝트가 없습니다. 대화 화면에서 프로젝트 폴더를 먼저 열어 주세요.</p></div>
      )}
    </section>
  );
}
