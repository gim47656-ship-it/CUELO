/** Shared by the audit engine and its screen; no server imports here. */

export const AUDIT_MODES = ["passive", "safe", "active"] as const;
export type AuditMode = (typeof AUDIT_MODES)[number];

export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const AUTH_METHODS = ["well_known", "dns_txt", "local_workspace", "manual"] as const;
export type AuthMethod = (typeof AUTH_METHODS)[number];

/** The checks in running order, with the least intrusive mode that includes each. Their names are in `guide.ts`. */
export const CHECKS = [
  { id: "headers", mode: "passive" },
  { id: "tls", mode: "passive" },
  { id: "exposed_files", mode: "passive" },
  { id: "owasp_baseline", mode: "safe" },
  { id: "pii_exposure", mode: "safe" },
  { id: "secrets", mode: "safe" },
  { id: "deps", mode: "safe" },
  { id: "access_control", mode: "active" },
] as const satisfies ReadonlyArray<{ id: string; mode: AuditMode }>;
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
  comparison?: { previousId: string; resolved: ResolvedFinding[] };
  /** Name of the audited folder; `project` is a label the user can change. Absent in records saved before 0.10.689. */
  folder?: string;
  /** How far the audit got into the site. Absent in records saved before 0.10.689. */
  reach?: SiteReach;
  /** Public targets whose address no file of the project names: the folder and the site may be unrelated. */
  unlinkedTargets?: string[];
}

export interface SiteReach {
  /** Pages read without signing in. */
  pages: number;
  /** Pages read with test account A. */
  signedInPages: number;
  /** Hosts with a page that asks to sign in. */
  signIn: string[];
  /** More pages were linked than one audit reads. */
  isPartial: boolean;
}

/** `ruleId` is absent in records saved before 0.10.657. */
export type ResolvedFinding = Pick<Finding, "id" | "severity" | "title" | "target"> & { ruleId?: string };

/** How soon a finding needs attention, in place of the five severities. */
export type RiskLevel = "fix_now" | "review" | "note";

export interface FindingGuide {
  risk: RiskLevel;
  riskLabel: string;
  /** Plain title, without security terms. */
  title: string;
  why: string;
  fix: string;
  /** Whether the audited site or a file in the project folder has the problem. */
  foundIn: "site" | "project";
  foundInLabel: string;
}

export type SafetyLevel = "danger" | "caution" | "safe" | "unknown" | "running";

export interface AuditOverview {
  level: SafetyLevel;
  levelLabel: string;
  headline: string;
  /** The one thing to do first. */
  nextStep: string;
  topFindingId: string | null;
  /** `fixNow` and `later` count findings; `safe` and `unfinished` count checks. */
  counts: { fixNow: number; later: number; safe: number; unfinished: number };
  /** Null when no earlier audit of the same scope exists. `notCompared` findings are in none of the other three. */
  changes: { previousId: string; resolved: number; added: number; unchanged: number; notCompared: number } | null;
  /** What the result does and does not cover, in the order to show. `unlinked` is a warning. */
  notices: Array<{ id: "unlinked" | "sign_in" | "reach" | "source"; text: string }>;
}

/** An `AuditRecord` as the API returns it. */
export type AuditView = Omit<AuditRecord, "findings" | "comparison"> & {
  overview: AuditOverview;
  findings: Array<Finding & { guide: FindingGuide }>;
  comparison?: { previousId: string; resolved: Array<ResolvedFinding & { easyTitle: string }> };
};

export interface SecurityGuide {
  recommendedMode: AuditMode;
  modes: Array<{ id: AuditMode; label: string; summary: string; detail: string; needsApproval: boolean; recommended: boolean }>;
  risks: Array<{ id: RiskLevel; label: string }>;
  levels: Array<{ id: SafetyLevel; label: string }>;
  checks: Array<{ id: CheckId; label: string; mode: AuditMode }>;
}

/** An address found in the project or on this computer. A suggestion only: nothing is audited until it is saved. */
export interface TargetCandidate {
  url: string;
  /** `local` is a server on this computer; a `public` address still needs proof of ownership. */
  kind: "local" | "public";
  source: "dev_server" | "package_json" | "cname" | "env";
  label: string;
}

export interface TargetsResponse {
  cwd: string;
  candidates: TargetCandidate[];
}

export interface FixPromptResponse {
  cwd: string;
  auditId: string;
  findingIds: string[];
  prompt: string;
}

export type AuditSummary = Pick<AuditRecord, "id" | "mode" | "status" | "startedAt" | "finishedAt"> & {
  counts: Record<Severity, number>;
  /** Checks that could not finish. */
  unfinished: number;
  overview: AuditOverview;
};

/** The test accounts' sign-in headers. Held in memory for one run, never written to disk. */
export interface AccessControlInput {
  headerA: string;
  /** Empty when only account A's pages are read. */
  headerB: string;
  /** Resources that belong to account B. */
  urls: string[];
  /** Also read the pages account A sees after signing in. The user must have approved these extra requests. */
  walkSignedIn?: boolean;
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
