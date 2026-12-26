"use client";

import { useState, type ReactNode } from "react";
import { copyText } from "@/lib/clipboard";
import { getFileName } from "@/lib/file-paths";
import { CHECK_LABELS, MODE_GUIDE, RECOMMENDED_MODE } from "@/lib/security-audit/guide";
import { MAX_PAGES } from "@/lib/security-audit/site-walk";
import {
  AUDIT_MODES,
  CHECKS,
  type AccessControlInput,
  type AuthMethod,
  type SecurityScope,
  type TargetCandidate,
} from "@/lib/security-audit/types";
import { emptyApproval, formPlan, lines, withTargets, type FormState } from "./form-plan";
import { SelfCheck } from "./SelfCheck";

const METHODS: Record<AuthMethod, string> = {
  manual: "내 사이트라고 직접 확인",
  local_workspace: "CUELO 호스트의 개발 서버",
  well_known: "사이트에 확인 파일 올리기",
  dns_txt: "도메인 설정(DNS)에 확인 값 넣기",
};

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="security-field">
      <span className="security-field-label">{label}</span>
      {children}
      {hint ? <span className="upkeep-note">{hint}</span> : null}
    </label>
  );
}

function CopyValue({ value }: { value: string }) {
  const [state, setState] = useState("복사");
  return (
    <span className="security-copy">
      <code>{value}</code>
      <button type="button" className="upkeep-button" data-variant="ghost" onClick={() => copyText(value).then(() => setState("복사함"), () => setState("복사 실패"))}>
        <span aria-live="polite">{state}</span>
      </button>
    </span>
  );
}

/** The start flow's one line about ownership; how to set up a proof is under the advanced settings. */
function Ownership({ form, onChange }: { form: FormState; onChange: (form: FormState) => void }) {
  const { method } = form.scope.authorization;
  if (method === "manual") return (
    <label className="security-check">
      <input type="checkbox" checked={form.attested} onChange={(event) => onChange({ ...form, attested: event.target.checked })} />
      위 주소는 모두 내가 소유하거나 점검 허락을 받은 사이트입니다.
    </label>
  );
  return (
    <p className="upkeep-note">
      {method === "local_workspace"
        ? "CUELO가 실행되는 컴퓨터의 개발 서버만 이 방법으로 확인합니다."
        : "점검을 시작할 때 사이트에 넣어 둔 확인 값을 읽어 내 사이트인지 확인합니다. 넣는 방법은 고급 설정에 있습니다."}
    </p>
  );
}

function ProofHelp({ form }: { form: FormState }) {
  const { method, proof } = form.scope.authorization;
  if (method !== "well_known" && method !== "dns_txt") return null;
  return (
    <div className="upkeep-block">
      <p className="upkeep-note">
        {method === "well_known"
          ? <>점검할 사이트마다 <code>/.well-known/cuelo-verify.txt</code> 파일을 만들고 아래 값을 넣어 주세요.</>
          : "점검할 도메인마다 아래 값을 TXT 레코드로 추가해 주세요."}
      </p>
      <CopyValue value={proof} />
    </div>
  );
}

export function ScopeForm({ cwd, form, exists, candidates, lookupFailed, busy, error, onChange: commit, onSave, onStart, onReload, onDetect }: {
  cwd: string;
  form: FormState;
  exists: boolean;
  /** Null while the project is still being searched. */
  candidates: TargetCandidate[] | null;
  lookupFailed: boolean;
  busy: boolean;
  error: string | null;
  onChange: (form: FormState) => void;
  onSave: (scope: SecurityScope) => void;
  onStart: (scope: SecurityScope, accessControl?: AccessControlInput) => void;
  onReload: () => void;
  onDetect: () => void;
}) {
  const { scope } = form;
  const targets = lines(form.targets);
  const [addressOpen, setAddressOpen] = useState<boolean | null>(null);
  const manual = targets.filter((url) => !candidates?.some((item) => item.url === url));
  const expanded = addressOpen ?? (candidates !== null && (!candidates.length || manual.length > 0));
  const onChange = (next: FormState) => commit({ ...next, approved: false });
  const toggleTarget = (url: string) => onChange(withTargets(form, (targets.includes(url) ? targets.filter((item) => item !== url) : [...targets, url]).join("\n")));
  const { available, allowed, selected, local, toSave, needsAccounts, urls, cannotApprove, missing, accessControl } =
    formPlan(form, typeof window === "undefined" ? "" : window.location.origin);

  const controls = (
    <form className="security-form" inert={busy} onSubmit={(event) => {
      event.preventDefault();
      if (!busy && toSave && !missing) onStart(toSave, accessControl);
    }}>
      {error ? <p className="upkeep-banner" role="alert">{error}</p> : null}

      {exists && !error ? <p className="upkeep-note">이 프로젝트에 저장해 둔 점검 설정을 불러왔습니다.</p> : null}

      <fieldset className="security-modes">
        <legend className="security-field-label">점검할 서비스 주소</legend>
        {candidates?.map((candidate) => (
          <label key={candidate.url} className="security-mode" data-selected={targets.includes(candidate.url) || undefined} data-candidate={candidate.source}>
            <input type="checkbox" checked={targets.includes(candidate.url)} onChange={() => toggleTarget(candidate.url)} />
            <span>
              <strong>{candidate.url}</strong>
              <span className="upkeep-note">{candidate.label}</span>
            </span>
          </label>
        ))}
        <p className="upkeep-note security-detect" role="status">
          {candidates === null ? "이 프로젝트의 주소를 찾는 중입니다."
            : lookupFailed ? "주소를 찾는 중에 오류가 났습니다. 다시 찾거나 직접 입력하세요."
            : candidates.length ? "점검할 주소가 맞는지 확인하세요."
            : "실행 중인 개발 서버를 찾지 못했습니다. 개발 서버를 켜고 다시 찾거나 주소를 직접 적어 주세요."}
          {candidates ? <button type="button" className="upkeep-button" data-variant="ghost" disabled={busy} onClick={onDetect}>다시 찾기</button> : null}
        </p>
        <details className="upkeep-details security-address" open={expanded}>
          <summary onClick={(event) => { event.preventDefault(); setAddressOpen(!expanded); }}>
            주소 직접 입력{!expanded && manual.length > 0 ? ` (${manual.length}개)` : ""}
          </summary>
          <Field label="내가 운영하는 사이트만 한 줄에 하나씩 적어 주세요.">
            <textarea rows={2} spellCheck={false} placeholder="https://my-shop.example" value={form.targets}
              onFocus={() => setAddressOpen(true)} onChange={(event) => onChange(withTargets(form, event.target.value))} />
          </Field>
        </details>
        {!expanded && manual.length > 0 && toSave && <p className="upkeep-note security-plan">{manual.join(", ")}</p>}
      </fieldset>

      {targets.length ? <Ownership form={form} onChange={onChange} /> : null}
      <section className="security-plan">
        <h4>{MODE_GUIDE[scope.mode].label}: {selected.length}개 항목</h4>
        <p className="upkeep-line">{selected.map((id) => CHECK_LABELS[id]).join(", ")}</p>
        {targets.length > 0 && (selected.includes("deps") || selected.includes("secrets")) && (
          <p className="upkeep-note">사이트와 함께 <strong>{getFileName(cwd) || cwd}</strong> 폴더의 파일도 확인합니다. 이 폴더가 위 사이트의 소스인지 확인하세요.</p>
        )}
        {selected.includes("deps") && <p className="upkeep-note">패키지 이름과 버전을 npm 공식 서버(registry.npmjs.org)에 보냅니다. 원하지 않으면 고급 설정에서 해당 항목을 끄세요.</p>}
      </section>
      <details className="upkeep-details">
        <summary>점검 방식 변경</summary>
        <fieldset className="security-modes" aria-label="점검 방식">
        {AUDIT_MODES.map((mode) => (
          <label key={mode} className="security-mode" data-selected={scope.mode === mode || undefined}>
            <input type="radio" name="security-mode" value={mode} checked={scope.mode === mode} onChange={() => onChange({ ...form, ...emptyApproval, scope: { ...scope, mode } })} />
            <span>
              <strong>
                {MODE_GUIDE[mode].label}
                {mode === RECOMMENDED_MODE ? <span className="security-tag" data-tone="ok">추천</span> : null}
                {MODE_GUIDE[mode].needsApproval ? <span className="security-tag">승인 필요</span> : null}
              </strong>
              <span className="security-mode-summary">{MODE_GUIDE[mode].summary}</span>
              <span className="upkeep-note">{MODE_GUIDE[mode].detail}</span>
            </span>
          </label>
        ))}
        </fieldset>
      </details>

      {scope.mode === "active" ? (
        <section className="security-group" aria-labelledby="security-accounts">
          <h4 id="security-accounts">{needsAccounts ? "테스트 계정" : "심층 점검 승인"}</h4>
          {needsAccounts && <>
          <p className="upkeep-note">테스트 계정의 로그인 헤더를 이 CUELO 서버에 보냅니다. 이번 점검에만 쓰고 저장하지 않습니다. 직원이나 관리자의 실제 계정은 넣지 마세요.</p>
          <Field label="A 계정의 로그인 헤더" hint="이 계정으로 로그인한 화면을 읽습니다.">
            <input type="password" autoComplete="off" placeholder="Cookie: session=…" value={form.headerA} onChange={(event) => onChange({ ...form, headerA: event.target.value })} />
          </Field>
          <Field label="B 계정의 로그인 헤더 (선택)" hint="A 계정이 B 계정의 자료를 볼 수 있는지 확인할 때만 넣습니다.">
            <input type="password" autoComplete="off" placeholder="Authorization: Bearer …" value={form.headerB} onChange={(event) => onChange({ ...form, headerB: event.target.value })} />
          </Field>
          <Field label="B 계정만 볼 수 있어야 하는 주소 (선택)" hint="열어도 데이터가 바뀌지 않는 조회 주소만 적습니다.">
            <textarea rows={3} spellCheck={false} autoComplete="off" placeholder="https://my-shop.example/api/orders/1024" value={form.urls} onChange={(event) => onChange({ ...form, urls: event.target.value })} />
          </Field>
          {!cannotApprove ? (
            <div className="upkeep-block">
              <p className="upkeep-note">
                A 계정으로 첫 화면에서 링크를 따라 화면을 최대 {MAX_PAGES}개 열고, 같은 화면을 로그인 없이 다시 열어 봅니다. 모두 GET 요청입니다.
                주소에 삭제, 로그아웃, 저장처럼 무언가를 바꾸는 말이 있으면 열지 않습니다. 그래도 여는 것만으로 데이터가 바뀌는 화면이 있다면 고급 설정의 제외할 주소에 적어 주세요.
              </p>
              {urls.length ? <>
                <p className="upkeep-note">아래 주소마다 B 계정, 로그인 없음, A 계정 순서로 GET 요청을 최대 {urls.length * 3}번 보냅니다.</p>
                <ul className="security-requests">{urls.map((url) => <li key={url}><code>GET {url}</code></li>)}</ul>
              </> : null}
            </div>
          ) : null}
          </>}
          <label className="security-check">
            <input type="checkbox" checked={form.approved} disabled={!!cannotApprove} onChange={(event) => commit({ ...form, approved: event.target.checked })} />
            위 요청을 확인했고 이번 점검에서 보내는 것을 승인합니다.
          </label>
        </section>
      ) : null}

      <div className="upkeep-actions">
        <button type="submit" className="upkeep-button security-start" data-variant="primary" disabled={busy || !!missing}>{busy ? "처리 중" : scope.mode === "active" ? "심층 점검 시작" : "간편 점검 시작"}</button>
        {missing ? <span className="upkeep-note" role="status">{missing}</span> : null}
      </div>

      <details className="upkeep-details">
        <summary>고급 설정</summary>
        <div className="security-group">
          <Field label="내 사이트인지 확인하는 방법">
            <select
              value={scope.authorization.method}
              onChange={(event) => {
                const method = event.target.value as AuthMethod;
                onChange({
                  ...form,
                  methodChosen: true,
                  attested: false,
                  scope: { ...scope, allow_private: scope.allow_private || method === "local_workspace", authorization: { ...scope.authorization, method } },
                });
              }}
            >
              {(Object.keys(METHODS) as AuthMethod[]).map((method) => <option key={method} value={method} disabled={method === "local_workspace" && !local}>{METHODS[method]}</option>)}
            </select>
          </Field>
          <ProofHelp form={form} />
          <Field label="제외할 주소" hint="이 주소와 그 아래 경로에는 요청을 보내지 않습니다.">
            <textarea rows={2} spellCheck={false} placeholder="https://my-shop.example/admin/delete" value={form.outOfScope} onChange={(event) => onChange({ ...form, outOfScope: event.target.value })} />
          </Field>
          <Field label="개인정보를 확인할 경로" hint="로그인 없이 열리면 안 되는 조회 경로입니다. 흔히 쓰는 경로 10개는 자동으로 확인합니다.">
            <textarea rows={2} spellCheck={false} placeholder="/api/my-members" value={form.piiPaths} onChange={(event) => onChange({ ...form, piiPaths: event.target.value })} />
          </Field>
          <Field label="초당 요청 수">
            <input type="number" min={0.1} max={20} step="any" value={form.rate} onChange={(event) => onChange({ ...form, rate: event.target.value })} />
          </Field>
          <label className="security-check">
            <input type="checkbox" checked={scope.allow_private} onChange={(event) => onChange({
              ...form, privateGranted: event.target.checked, scope: { ...scope, allow_private: event.target.checked },
            })} />
            내부망 주소 허용
          </label>
          <fieldset className="security-checks">
            <legend className="security-field-label">점검 항목 {available.length}개 중 {selected.length}개 선택</legend>
            {CHECKS.filter((check) => available.includes(check.id)).map((check) => (
              <label key={check.id} className="security-check">
                <input
                  type="checkbox"
                  checked={allowed.includes(check.id)}
                  onChange={(event) => {
                    onChange({
                      ...form, ...(check.id === "access_control" ? emptyApproval : {}),
                      editedChecks: event.target.checked ? [...allowed, check.id] : allowed.filter((id) => id !== check.id),
                    });
                  }}
                />
                {CHECK_LABELS[check.id]}
              </label>
            ))}
          </fieldset>
          <div className="upkeep-actions">
            <button type="button" className="upkeep-button" disabled={busy || !toSave} onClick={() => toSave && onSave(toSave)}>점검하지 않고 설정만 저장</button>
            {exists || error ? <button type="button" className="upkeep-button" data-variant="ghost" disabled={busy} onClick={onReload}>파일에서 다시 불러오기</button> : null}
          </div>
          <p className="upkeep-note">설정은 프로젝트의 <code>cuelo-security.json</code>에 저장합니다. 파일을 직접 고쳤다면 다시 불러오세요.</p>
        </div>
      </details>

    </form>
  );
  return <>{controls}{toSave && <SelfCheck cwd={cwd} targets={toSave.targets} />}</>;
}
