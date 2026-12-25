"use client";

import { useState, type ReactNode } from "react";
import { copyText } from "@/lib/clipboard";
import {
  AUDIT_MODES,
  CHECKS,
  checksForMode,
  type AccessControlInput,
  type AuditMode,
  type AuthMethod,
  type SecurityScope,
} from "@/lib/security-audit/types";

const MODES: Record<AuditMode, { label: string; description: string }> = {
  passive: { label: "가볍게 (passive)", description: "첫 화면의 헤더와 인증서, 대표적인 공개 파일 두 개만 봅니다. 운영 중인 사이트에 먼저 쓰기 좋습니다." },
  safe: { label: "기본 (safe)", description: "로그인 없이 열리는 개인정보, 백업 파일, CORS를 더 보고 프로젝트 소스의 비밀키와 취약한 패키지를 찾습니다. 읽기 요청만 보냅니다." },
  active: { label: "계정 권한까지 (active)", description: "기본 점검에 더해, A 계정으로 B 계정의 자료가 열리는지 확인합니다. 내가 만든 테스트 계정 두 개가 필요합니다." },
};

const METHODS: Record<AuthMethod, string> = {
  well_known: "사이트에 확인 파일 올리기",
  dns_txt: "DNS TXT 레코드 추가하기",
  local_workspace: "이 PC의 개발 서버 (localhost)",
  manual: "내가 직접 확인함",
};

export interface FormState {
  scope: SecurityScope;
  /** Lists are edited as text so a half-typed line is not dropped. */
  targets: string;
  outOfScope: string;
  piiPaths: string;
  rate: string;
  attested: boolean;
  approved: boolean;
  headerA: string;
  headerB: string;
  urls: string;
}

export const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

export function formFromScope(scope: SecurityScope): FormState {
  return {
    scope,
    targets: scope.targets.join("\n"),
    outOfScope: scope.out_of_scope.join("\n"),
    piiPaths: scope.pii_paths.join("\n"),
    rate: String(scope.rate_limit_rps),
    attested: false,
    approved: false,
    headerA: "",
    headerB: "",
    urls: "",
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

function OwnershipHelp({ form, onChange }: { form: FormState; onChange: (form: FormState) => void }) {
  const { method, proof } = form.scope.authorization;
  if (method === "local_workspace") return <p className="upkeep-note">이 PC에서 도는 서버만 점검합니다. 다른 컴퓨터의 주소에는 쓸 수 없습니다.</p>;
  if (method === "manual") return (
    <label className="security-check">
      <input type="checkbox" checked={form.attested} onChange={(event) => onChange({ ...form, attested: event.target.checked })} />
      위 주소는 모두 내가 소유하거나 운영하는 사이트입니다.
    </label>
  );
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

export function ScopeForm({ form, exists, busy, error, onChange, onSave, onStart, onReload }: {
  form: FormState;
  exists: boolean;
  busy: boolean;
  error: string | null;
  onChange: (form: FormState) => void;
  onSave: () => void;
  onStart: () => void;
  onReload: () => void;
}) {
  const { scope } = form;
  const setScope = (change: Partial<SecurityScope>) => onChange({ ...form, scope: { ...scope, ...change } });
  const setTargets = (targets: string) => {
    const list = lines(targets);
    const isLocal = list.length > 0 && list.every(isLocalTarget);
    onChange({
      ...form,
      targets,
      attested: false,
      approved: false,
      scope: isLocal && scope.authorization.method === "well_known"
        ? { ...scope, allow_private: true, authorization: { ...scope.authorization, method: "local_workspace" } }
        : scope,
    });
  };
  const available = checksForMode(scope.mode);
  const isAllowed = (id: string) => scope.allowed_checks.length === 0 || scope.allowed_checks.includes(id);
  const urls = lines(form.urls);
  const ready = lines(form.targets).length > 0
    && (scope.authorization.method !== "manual" || form.attested)
    && (scope.mode !== "active" || !isAllowed("access_control") || (form.headerA.trim() && form.headerB.trim() && urls.length > 0))
    && (scope.mode !== "active" || form.approved);

  return (
    <form className="security-form" onSubmit={(event) => { event.preventDefault(); onStart(); }}>
      {error ? <p className="upkeep-banner" role="alert">{error}</p> : null}

      <Field label="점검할 주소" hint="내가 소유하거나 운영하는 사이트만 한 줄에 하나씩 적습니다. 경로까지 적으면 그 아래만 점검합니다.">
        <textarea rows={3} spellCheck={false} placeholder={"https://my-shop.example\nhttp://localhost:3000"} value={form.targets} onChange={(event) => setTargets(event.target.value)} />
      </Field>

      <fieldset className="security-modes">
        <legend className="security-field-label">점검 모드</legend>
        {AUDIT_MODES.map((mode) => (
          <label key={mode} className="security-mode" data-selected={scope.mode === mode || undefined}>
            <input type="radio" name="security-mode" value={mode} checked={scope.mode === mode} onChange={() => onChange({ ...form, approved: false, scope: { ...scope, mode } })} />
            <span>
              <strong>{MODES[mode].label}</strong>
              <span className="upkeep-note">{MODES[mode].description}</span>
            </span>
          </label>
        ))}
      </fieldset>

      {scope.mode === "active" ? (
        <section className="security-group" aria-labelledby="security-accounts">
          <h4 id="security-accounts">테스트 계정</h4>
          <p className="upkeep-note">로그인 헤더는 이번 점검에만 쓰고 파일에 저장하지 않습니다.</p>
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

      <section className="security-group" aria-labelledby="security-ownership">
        <h4 id="security-ownership">소유 확인</h4>
        <Field label="확인 방법">
          <select
            value={scope.authorization.method}
            onChange={(event) => {
              const method = event.target.value as AuthMethod;
              onChange({
                ...form,
                attested: false,
                scope: { ...scope, allow_private: scope.allow_private || method === "local_workspace", authorization: { ...scope.authorization, method } },
              });
            }}
          >
            {(Object.keys(METHODS) as AuthMethod[]).map((method) => <option key={method} value={method}>{METHODS[method]}</option>)}
          </select>
        </Field>
        <OwnershipHelp form={form} onChange={onChange} />
      </section>

      <details className="upkeep-details">
        <summary>세부 설정</summary>
        <div className="security-group">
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
                {check.label}
              </label>
            ))}
          </fieldset>
        </div>
      </details>

      {available.includes("deps") && isAllowed("deps") ? <p className="upkeep-note">의존성 점검은 프로젝트의 패키지 이름과 버전을 npm 공식 레지스트리(registry.npmjs.org)에 보냅니다. 원하지 않으면 세부 설정에서 끄세요.</p> : null}
      <div className="upkeep-actions">
        <button type="submit" className="upkeep-button" data-variant="primary" disabled={busy || !ready}>{busy ? "시작하는 중…" : "점검 시작"}</button>
        <button type="button" className="upkeep-button" disabled={busy || !lines(form.targets).length} onClick={onSave}>범위만 저장</button>
        {exists ? <button type="button" className="upkeep-button" data-variant="ghost" disabled={busy} onClick={onReload}>파일에서 다시 불러오기</button> : null}
      </div>
      <p className="upkeep-note">설정은 프로젝트의 <code>cuelo-security.json</code>에 저장합니다.</p>
    </form>
  );
}
