"use client";

import { useState, type ReactNode } from "react";
import { copyText } from "@/lib/clipboard";
import { CHECK_LABELS, MODE_GUIDE, RECOMMENDED_MODE } from "@/lib/security-audit/guide";
import {
  AUDIT_MODES,
  CHECKS,
  checksForMode,
  type AccessControlInput,
  type AuthMethod,
  type SecurityScope,
  type TargetCandidate,
} from "@/lib/security-audit/types";

const METHODS: Record<AuthMethod, string> = {
  manual: "내 사이트라고 직접 확인",
  local_workspace: "이 PC의 개발 서버",
  well_known: "사이트에 확인 파일 올리기",
  dns_txt: "도메인 설정(DNS)에 확인 값 넣기",
};

export interface FormState {
  scope: SecurityScope;
  /** Lists are edited as text so a half-typed line is not dropped. */
  targets: string;
  outOfScope: string;
  piiPaths: string;
  rate: string;
  /** Set once a method was saved or picked by hand; until then it follows the address. */
  methodChosen: boolean;
  attested: boolean;
  approved: boolean;
  headerA: string;
  headerB: string;
  urls: string;
}

export const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

export function formFromScope(scope: SecurityScope, exists: boolean): FormState {
  return {
    scope,
    targets: scope.targets.join("\n"),
    outOfScope: scope.out_of_scope.join("\n"),
    piiPaths: scope.pii_paths.join("\n"),
    rate: String(scope.rate_limit_rps),
    methodChosen: exists,
    attested: false,
    approved: false,
    headerA: "",
    headerB: "",
    urls: "",
  };
}

/** New addresses, with the easiest ownership check that fits them unless the user has picked one. */
export function withTargets(form: FormState, targets: string): FormState {
  const { scope } = form;
  const { method } = scope.authorization;
  const list = lines(targets);
  const isLocal = list.length > 0 && list.every(isLocalTarget);
  const follows = !form.methodChosen || method === "local_workspace" || (isLocal && method === "well_known");
  return {
    ...form,
    targets,
    attested: false,
    approved: false,
    scope: {
      ...scope,
      allow_private: scope.allow_private || list.some(isLocalTarget),
      authorization: { ...scope.authorization, method: follows ? (isLocal ? "local_workspace" : "manual") : method },
    },
  };
}

export function scopeFromForm(form: FormState): SecurityScope {
  return {
    ...form.scope,
    targets: lines(form.targets),
    out_of_scope: lines(form.outOfScope),
    pii_paths: lines(form.piiPaths),
    rate_limit_rps: Number(form.rate),
  };
}

export const accessControlFromForm = (form: FormState): AccessControlInput => ({ headerA: form.headerA, headerB: form.headerB, urls: lines(form.urls) });

function isLocalTarget(value: string): boolean {
  const url = value.includes("://") ? value : `http://${value}`;
  return URL.canParse(url) && /^(?:localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(new URL(url).hostname);
}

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
      위 주소는 모두 내가 소유하거나 운영하는 사이트입니다.
    </label>
  );
  return (
    <p className="upkeep-note">
      {method === "local_workspace"
        ? "이 PC에서 실행 중인 서버라 소유 확인이 따로 필요 없습니다."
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

export function ScopeForm({ form, exists, candidates, busy, error, onChange, onSave, onStart, onReload, onDetect }: {
  form: FormState;
  exists: boolean;
  /** Null while the project is still being searched. */
  candidates: TargetCandidate[] | null;
  busy: boolean;
  error: string | null;
  onChange: (form: FormState) => void;
  onSave: () => void;
  onStart: () => void;
  onReload: () => void;
  onDetect: () => void;
}) {
  const { scope } = form;
  const targets = lines(form.targets);
  const setScope = (change: Partial<SecurityScope>) => onChange({ ...form, scope: { ...scope, ...change } });
  const toggleTarget = (url: string) => onChange(withTargets(form, (targets.includes(url) ? targets.filter((item) => item !== url) : [...targets, url]).join("\n")));
  const available = checksForMode(scope.mode);
  const isAllowed = (id: string) => scope.allowed_checks.length === 0 || scope.allowed_checks.includes(id);
  const urls = lines(form.urls);
  const needsAccounts = scope.mode === "active" && isAllowed("access_control");
  const missing = !targets.length ? "점검할 주소를 고르거나 적어 주세요."
    : needsAccounts && !(form.headerA.trim() && form.headerB.trim() && urls.length) ? "테스트 계정 두 개의 정보와 확인할 주소를 채워 주세요."
    : scope.mode === "active" && !form.approved ? "보낼 요청을 확인하고 승인해 주세요."
    : scope.authorization.method === "manual" && !form.attested ? "내 사이트가 맞는지 확인 표시를 해 주세요."
    : null;

  return (
    <form className="security-form" onSubmit={(event) => { event.preventDefault(); onStart(); }}>
      {error ? <p className="upkeep-banner" role="alert">{error}</p> : null}

      {exists && !error ? <p className="upkeep-note">이 프로젝트에 저장해 둔 점검 설정을 불러왔습니다.</p> : null}

      <fieldset className="security-modes">
        <legend className="security-field-label">1. 점검할 주소</legend>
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
            : candidates.length ? "프로젝트에서 찾은 주소입니다. 점검할 주소가 맞는지 확인하세요."
            : "실행 중인 개발 서버를 찾지 못했습니다. 개발 서버를 켜고 다시 찾거나 주소를 직접 적어 주세요."}
          {candidates ? <button type="button" className="upkeep-button" data-variant="ghost" disabled={busy} onClick={onDetect}>다시 찾기</button> : null}
        </p>
        <Field label="주소 직접 입력" hint="내가 운영하는 사이트만 한 줄에 하나씩 적습니다.">
          <textarea rows={2} spellCheck={false} placeholder="https://my-shop.example" value={form.targets} onChange={(event) => onChange(withTargets(form, event.target.value))} />
        </Field>
      </fieldset>

      <fieldset className="security-modes">
        <legend className="security-field-label">2. 점검 방식</legend>
        {AUDIT_MODES.map((mode) => (
          <label key={mode} className="security-mode" data-selected={scope.mode === mode || undefined}>
            <input type="radio" name="security-mode" value={mode} checked={scope.mode === mode} onChange={() => onChange({ ...form, approved: false, scope: { ...scope, mode } })} />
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

      {scope.mode === "active" ? (
        <section className="security-group" aria-labelledby="security-accounts">
          <h4 id="security-accounts">테스트 계정</h4>
          <p className="upkeep-note">브라우저 개발자 도구의 네트워크 화면에서 로그인한 요청의 Cookie나 Authorization 줄을 복사해 넣으세요. 이번 점검에만 쓰고 파일에 저장하지 않습니다.</p>
          <Field label="A 계정의 로그인 헤더">
            <input type="password" autoComplete="off" placeholder="Cookie: session=…" value={form.headerA} onChange={(event) => onChange({ ...form, headerA: event.target.value })} />
          </Field>
          <Field label="B 계정의 로그인 헤더">
            <input type="password" autoComplete="off" placeholder="Authorization: Bearer …" value={form.headerB} onChange={(event) => onChange({ ...form, headerB: event.target.value })} />
          </Field>
          <Field label="B 계정만 볼 수 있어야 하는 주소" hint="열어도 데이터가 바뀌지 않는 조회 주소만 적습니다.">
            <textarea rows={3} spellCheck={false} placeholder="https://my-shop.example/api/orders/1024" value={form.urls} onChange={(event) => onChange({ ...form, urls: event.target.value, approved: false })} />
          </Field>
          {urls.length ? (
            <div className="upkeep-block">
              <p className="upkeep-note">주소마다 B 계정, 로그인 없음, A 계정 순서로 GET 요청을 최대 {urls.length * 3}번 보냅니다.</p>
              <ul className="security-requests">{urls.map((url) => <li key={url}><code>GET {url}</code></li>)}</ul>
            </div>
          ) : null}
          <label className="security-check">
            <input type="checkbox" checked={form.approved} onChange={(event) => onChange({ ...form, approved: event.target.checked })} />
            위 요청을 확인했고 이번 점검에서 보내는 것을 승인합니다.
          </label>
        </section>
      ) : null}

      {targets.length ? <Ownership form={form} onChange={onChange} /> : null}

      <div className="upkeep-actions">
        <button type="submit" className="upkeep-button security-start" data-variant="primary" disabled={busy || missing !== null}>{busy ? "시작하는 중…" : "점검 시작"}</button>
        {missing ? <span className="upkeep-note">{missing}</span> : null}
      </div>
      {available.includes("deps") && isAllowed("deps") ? <p className="upkeep-note">외부 패키지를 확인하려고 패키지 이름과 버전을 npm 공식 서버(registry.npmjs.org)에 보냅니다. 원하지 않으면 고급 설정에서 끄세요.</p> : null}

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
              {(Object.keys(METHODS) as AuthMethod[]).map((method) => <option key={method} value={method}>{METHODS[method]}</option>)}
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
            <input type="checkbox" checked={scope.allow_private} onChange={(event) => setScope({ allow_private: event.target.checked })} />
            내부망 주소 허용
          </label>
          <fieldset className="security-checks">
            <legend className="security-field-label">점검 항목</legend>
            {CHECKS.filter((check) => available.includes(check.id)).map((check) => (
              <label key={check.id} className="security-check">
                <input
                  type="checkbox"
                  checked={isAllowed(check.id)}
                  onChange={(event) => {
                    const current = scope.allowed_checks.length ? scope.allowed_checks : checksForMode("active");
                    setScope({ allowed_checks: event.target.checked ? [...current, check.id] : current.filter((id) => id !== check.id) });
                  }}
                />
                {CHECK_LABELS[check.id]}
              </label>
            ))}
          </fieldset>
          <div className="upkeep-actions">
            <button type="button" className="upkeep-button" disabled={busy || !targets.length} onClick={onSave}>점검하지 않고 설정만 저장</button>
            {exists ? <button type="button" className="upkeep-button" data-variant="ghost" disabled={busy} onClick={onReload}>파일에서 다시 불러오기</button> : null}
          </div>
          <p className="upkeep-note">설정은 프로젝트의 <code>cuelo-security.json</code>에 저장합니다. 파일을 직접 고쳤다면 다시 불러오세요.</p>
        </div>
      </details>

    </form>
  );
}
