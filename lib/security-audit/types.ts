/** Shared by the audit engine and its screen; no server imports here. */

export const AUDIT_MODES = ["passive", "safe", "active"] as const;
export type AuditMode = (typeof AUDIT_MODES)[number];

export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const AUTH_METHODS = ["well_known", "dns_txt", "local_workspace", "manual"] as const;
export type AuthMethod = (typeof AUTH_METHODS)[number];

/** The checks in running order, with the least intrusive mode that includes each. */
export const CHECKS = [
  { id: "headers", label: "응답 헤더와 쿠키", mode: "passive" },
  { id: "tls", label: "HTTPS 인증서", mode: "passive" },
  { id: "exposed_files", label: "공개된 민감 파일", mode: "passive" },
  { id: "owasp_baseline", label: "CORS와 오류 화면", mode: "safe" },
  { id: "pii_exposure", label: "로그인 없는 개인정보 응답", mode: "safe" },
  { id: "secrets", label: "소스에 적힌 비밀키", mode: "safe" },
  { id: "deps", label: "의존성 취약점", mode: "safe" },
  { id: "access_control", label: "계정 간 접근 권한", mode: "active" },
] as const satisfies ReadonlyArray<{ id: string; label: string; mode: AuditMode }>;
export type CheckId = (typeof CHECKS)[number]["id"];

export function checksForMode(mode: AuditMode): CheckId[] {
  const level = AUDIT_MODES.indexOf(mode);
  return CHECKS.filter((check) => AUDIT_MODES.indexOf(check.mode) <= level).map((check) => check.id);
}

/** `cuelo-security.json`, the same format the web-security-audit skill's scope_check.py reads. */
export interface SecurityScope {
  project: string;
  owner: string;
  authorization: { method: AuthMethod; proof: string; verified_at: string | null };
  mode: AuditMode;
  targets: string[];
  include_subdomains: boolean;
  out_of_scope: string[];
  allowed_checks: string[];
  rate_limit_rps: number;
  allow_private: boolean;
  /** Extra paths the PII check reads without signing in. */
  pii_paths: string[];
}

export interface Finding {
  /** Stable across audits: the same rule at the same place has the same id. */
  id: string;
  check: CheckId;
  ruleId: string;
  severity: Severity;
  title: string;
  target: string;
  /** Always masked. */
  evidence: string;
  remediation: string;
  cwe?: string;
  isNew?: boolean;
}

export interface CheckResult {
  id: CheckId;
  state: "pending" | "running" | "done" | "skipped" | "error";
  note?: string;
}

export type AuditStatus = "running" | "completed" | "failed" | "cancelled" | "interrupted";

export interface AuditRecord {
  version: 1;
  id: string;
  project: string;
  mode: AuditMode;
  status: AuditStatus;
  startedAt: string;
  finishedAt: string | null;
  targets: string[];
  /** Hashes of the scope and of the active mode's addresses, so unlike audits are not compared. */
  coverage: { scope: string; access: string | null };
  requests: number;
  checks: CheckResult[];
  findings: Finding[];
  error?: string;
  /** Against the last completed audit, only for checks both of them finished. */
  comparison?: { previousId: string; resolved: Array<Pick<Finding, "id" | "severity" | "title" | "target">> };
}

export type AuditSummary = Pick<AuditRecord, "id" | "mode" | "status" | "startedAt" | "finishedAt"> & {
  counts: Record<Severity, number>;
  /** Checks that could not finish. */
  unfinished: number;
};

/** The two test accounts' sign-in headers. Held in memory for one run, never written to disk. */
export interface AccessControlInput {
  headerA: string;
  headerB: string;
  /** Resources that belong to account B. */
  urls: string[];
}

export interface ScopeResponse {
  cwd: string;
  exists: boolean;
  /** Hash of the file as read; a save must name it so another writer's change is not lost. */
  revision: string | null;
  scope: SecurityScope;
  error?: string;
}

export function countSeverities(findings: readonly Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  for (const finding of findings) counts[finding.severity] += 1;
  return counts;
}
