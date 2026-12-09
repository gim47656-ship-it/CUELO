/** A discovery complaint surfaced next to the resources it affected. */
export interface ResourceDiagnostic {
  type: "error" | "warning" | "info";
  message: string;
  path?: string;
}

export interface SkillSearchResult {
  package: string;
  installs: string;
  url: string;
}

export type SkillInstallScope = "global" | "project";

export interface SkillInstallInfo {
  package: string;
  scope: SkillInstallScope;
  source: string;
  sourceType?: string;
  skillsShUrl?: string;
  skillPath?: string;
  ref?: string;
  versionHash?: string;
  canCheckForUpdates: boolean;
}

export type SkillScanReason =
  | "not-installed"
  | "timed-out"
  | "scan-failed"
  | "unreadable-report"
  | "partial-analysis";

export interface SkillScanIssue {
  ruleId: string;
  severity: string;
  file: string;
  message: string;
}

/** Why an install or update stopped for confirmation instead of being applied. */
export interface SkillScanSummary {
  status: "risk" | "unavailable" | "incomplete";
  score?: number;
  recommendation?: string;
  reason?: SkillScanReason;
  issues: SkillScanIssue[];
}

export interface SkillScanConfirmation {
  needsConfirmation: true;
  /** Hash of every scanned skill folder; send it back with `confirmed: true`. */
  scanned: string;
  scan: SkillScanSummary;
}

export type SkillUpdateState =
  | "up-to-date"
  | "update-available"
  | "unsupported"
  | "error";

export interface SkillUpdateResult {
  package: string;
  scope: SkillInstallScope;
  state: SkillUpdateState;
  currentVersion?: string;
  latestVersion?: string;
  message?: string;
}

export interface SkillInfo {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  disableModelInvocation: boolean;
  sourceInfo: {
    source?: string;
    scope?: string;
  };
  install?: SkillInstallInfo;
}

export interface SkillsResponse {
  skills: SkillInfo[];
  diagnostics: ResourceDiagnostic[];
  projectResourcesLoaded: boolean;
}

export interface ProjectTrustStatus {
  requiresTrust: boolean;
  /** The stored approval new sessions load with — not what live sessions are running. */
  trusted: boolean;
}

export type ProjectTrustAction = "grant" | "revoke" | "cancel";

/**
 * `grant`: approved but not applied yet — the project stays restricted until
 * every session in it reaches a safe idle. `revoke`: the approval is already
 * withdrawn; only sessions that loaded project code before it are still running.
 */
export type ProjectTrustPending = "grant" | "revoke";

export interface ProjectTrustState extends ProjectTrustStatus {
  pending: ProjectTrustPending | null;
  /** What live sessions actually run with, separate from the stored approval. */
  runtime: { sessions: number; running: number; projectCodeLoaded: number };
  /** Why the last scheduled grant was not applied. Nothing was trusted. */
  error?: string;
}

export interface ProjectTrustEntry extends ProjectTrustState {
  cwd: string;
}

export type PluginScope = "global" | "project";
export type PluginResourceKind = "extension" | "skill" | "prompt" | "theme";

export interface PluginResourceCounts {
  extensions: number;
  skills: number;
  prompts: number;
  themes: number;
}

export interface PluginDiagnostic {
  type: "warning" | "error";
  message: string;
  source?: string;
  path?: string;
}

export interface PluginResourceInfo {
  kind: PluginResourceKind;
  name: string;
  path: string;
  relativePath: string;
}

export interface PluginPackageInfo {
  source: string;
  scope: PluginScope;
  filtered: boolean;
  disabled: boolean;
  installedPath?: string;
  packageName?: string;
  version?: string;
  configuredVersion?: string;
  counts: PluginResourceCounts;
  resources: PluginResourceInfo[];
  status: "loaded" | "installed" | "missing" | "disabled";
}

export interface PluginsResponse {
  packages: PluginPackageInfo[];
  totals: PluginResourceCounts;
  diagnostics: PluginDiagnostic[];
  projectResourcesLoaded: boolean;
  /** Global plugin install directory reported by the SDK (`getPluginsDir()`). */
  installDir?: string;
}

/** How a model role's value is scoped when written back to config. */
export type ModelRoleScope = "global" | "project";

export interface ModelRoleModelRef {
  provider: string;
  modelId: string;
  name?: string;
  /** Thinking level pinned by a `:level` suffix on the role's selector. */
  thinkingLevel?: string;
}

/**
 * One of omp's model roles as the browser sees it.
 *
 * omp assigns a model per scope of work — `default` for ordinary turns, `smol`
 * for cheap subagent work, `slow` for deep reasoning, `plan` for plan mode,
 * `commit` for changelogs, and so on — all stored in the `modelRoles` record in
 * `~/.omp/agent/config.yml`.
 */
export interface ModelRoleAssignment {
  /** Role id, e.g. `smol`. */
  role: string;
  /** Short uppercase chip omp renders next to the model name, e.g. `SMOL`. */
  tag?: string;
  /** Human label, e.g. `Fast`. */
  name: string;
  /** omp theme color name for the role chip. */
  color?: string;
  /** Built-in roles come from omp; anything else was added in config. */
  builtin: boolean;
  /** A CUELO harness slot (harness policy `harnessModelRoles`) that omp does not define itself. */
  harness: boolean;
  /** Functional but hidden from omp's own selector UI. */
  hidden: boolean;
  /** Raw configured selector, e.g. `anthropic/claude-sonnet-4-6:high`. */
  selector?: string;
  /** Which persisted layer supplies the effective value. */
  source: ModelRoleScope | "default";
  /** Full merge provenance, including runtime and config-overlay layers. */
  provenance: "env" | "runtime" | "overlay" | "project" | "global" | "default";
  /** The model the selector currently resolves to, when it resolves at all. */
  resolved?: ModelRoleModelRef;
  /** Resolver complaint, e.g. a selector that matches nothing available. */
  warning?: string;
}
export interface CueloReleaseInfo {
  version: string;
  tagName: string;
  name: string;
  body: string;
  htmlUrl: string;
  publishedAt: string | null;
}

/**
 * `GET /api/updates`. Announces a newer CUELO GitHub release; installing it is a separate
 * action (`POST /api/updates/apply`), never part of this check.
 * `latestRelease` is null while the repository has no published release.
 */
export interface CueloUpdateResponse {
  currentAppVersion: string;
  latestRelease: CueloReleaseInfo | null;
  updateAvailable: boolean;
  checkedAt: string;
}

/** How the running CUELO was installed; `null` when the server could not recognise it. */
export type CueloUpdateMode = "npm" | "source" | "wsl" | "cloud";

export type CueloUpdatePhase =
  | "starting"
  | "fetching"
  | "installing"
  | "building"
  | "restarting"
  | "done"
  | "handed-off"
  | "restart-required"
  | "failed";

/** One self-update run, as the detached worker reports it. */
export interface CueloUpdateJob {
  mode: CueloUpdateMode;
  phase: CueloUpdatePhase;
  currentVersion: string;
  targetVersion: string;
  /** The release tag that was checked out, or the npm spec that was installed. */
  targetRef: string | null;
  startedAt: string;
  updatedAt: string;
  error: string | null;
  logPath: string;
}

/**
 * `GET/POST /api/updates/apply`. `supported` is false for an install the server cannot update by
 * itself; the panel then keeps the manual command. `job` is the newest run, running or finished.
 */
export interface CueloUpdateApplyState {
  mode: CueloUpdateMode | null;
  supported: boolean;
  reason: string | null;
  running: boolean;
  /** The version the server answering this request runs; it changes once the update lands. */
  runningVersion: string;
  job: CueloUpdateJob | null;
}


/**
 * State of CUELO's password lock, as served by `GET /api/web-access`.
 *
 * Re-exported from the credential store so the settings panel and the store
 * cannot drift; the import is type-only, so nothing from `bin/` reaches the
 * browser bundle.
 */
export type { WebAuthStatus as WebAccessStatus } from "@/bin/web-auth-store.js";
