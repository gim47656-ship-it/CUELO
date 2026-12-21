"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useI18n } from "@/hooks/useI18n";
import shared from "./SettingsConfig.module.css";
import type {
  SkillInfo as Skill,
  SkillInstallScope,
  SkillSearchResult,
  SkillsResponse,
  SkillScanReason,
  SkillScanSummary,
  SkillUpdateResult,
} from "@/lib/api-types";

function shortenPath(p: string): string {
  // Match common home dir patterns: /Users/xxx, /home/xxx
  return p.replace(/^\/(?:Users|home)\/[^/]+/, "~");
}

function sourceLabel(skill: Skill): string {
  const src = skill.sourceInfo?.source;
  const scope = skill.sourceInfo?.scope;
  if (scope === "user" || src === "user") return "global";
  if (scope === "project" || src === "project") return "project";
  return "path";
}

function skillGroupLabel(skill: Skill): string {
  const source = sourceLabel(skill);
  if (source === "path") return source;
  return skill.install?.skillsShUrl ? `${source} / skills.sh` : source;
}

function updateKey(skill: Skill): string | null {
  return skill.install
    ? `${skill.install.scope}\0${skill.install.package}`
    : null;
}

function shortVersion(version?: string): string {
  return version ? version.slice(0, 8) : "unknown";
}

function Toggle({
  enabled,
  loading,
  onToggle,
}: {
  enabled: boolean;
  loading: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={shared.switch}
      data-on={enabled}
      aria-pressed={enabled}
      onClick={onToggle}
      disabled={loading}
      title={
        enabled
          ? t("i18n.visibleInPrompt")
          : t("i18n.hiddenFromPrompt")
      }
      style={{ flexShrink: 0 }}
    />
  );
}

function ScanConfirm({
  scan,
  actionLabel,
  onConfirm,
  onCancel,
}: {
  scan: SkillScanSummary;
  actionLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { t } = useI18n();
  const reasonText: Record<SkillScanReason, string> = {
    "not-installed": t("skillScan.reason.not-installed"),
    "timed-out": t("skillScan.reason.timed-out"),
    "scan-failed": t("skillScan.reason.scan-failed"),
    "unreadable-report": t("skillScan.reason.unreadable-report"),
    "partial-analysis": t("skillScan.reason.partial-analysis"),
  };
  const title =
    scan.status === "risk"
      ? t("skillScan.titleRisk", { recommendation: scan.recommendation ?? "?", score: scan.score ?? "?" })
      : scan.status === "unavailable"
        ? t("skillScan.titleUnavailable")
        : t("skillScan.titleIncomplete");
  return (
    <div role="alert" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <span style={{ fontSize: 12, fontWeight: 600, color: "var(--warning)" }}>{title}</span>
      {scan.status !== "risk" && scan.reason && (
        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{reasonText[scan.reason]}</span>
      )}
      {scan.status === "incomplete" && (scan.recommendation || scan.score !== undefined) && (
        <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
          {t("skillScan.titleRisk", { recommendation: scan.recommendation ?? "?", score: scan.score ?? "?" })}
        </span>
      )}
      {scan.issues.map((issue, index) => (
        <span
          key={`${issue.ruleId}-${issue.file}-${index}`}
          style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: "var(--text-muted)", wordBreak: "break-word" }}
        >
          {issue.severity} {issue.ruleId} {issue.file}
          {issue.message ? ` — ${issue.message}` : ""}
        </span>
      ))}
      <span style={{ fontSize: 12, color: "var(--text-dim)" }}>{t("skillScan.notApplied")}</span>
      <div style={{ display: "flex", gap: 8 }}>
        <button
          type="button"
          onClick={onConfirm}
          className={scan.status === "risk" ? shared.btnDanger : shared.btn}
          style={{ fontSize: 11 }}
        >
          {actionLabel}
        </button>
        <button type="button" onClick={onCancel} className={shared.btn} style={{ fontSize: 11 }}>
          {t("i18n.cancel")}
        </button>
      </div>
    </div>
  );
}

function SkillDetail({
  skill,
  cwd,
  onToggle,
  toggling,
  saveError,
  updateStatus,
  checkingUpdate,
  updating,
  updateError,
  updateScanning,
  updateConfirm,
  onCheckUpdate,
  onUpdate,
  onConfirmUpdate,
  onCancelUpdate,
}: {
  skill: Skill;
  cwd: string;
  onToggle: (skill: Skill) => void;
  toggling: boolean;
  saveError: string | null;
  updateStatus?: SkillUpdateResult;
  checkingUpdate: boolean;
  updating: boolean;
  updateError: string | null;
  updateScanning: boolean;
  updateConfirm: SkillScanSummary | null;
  onCheckUpdate: () => void;
  onUpdate: () => void;
  onConfirmUpdate: () => void;
  onCancelUpdate: () => void;
}) {
  const { t } = useI18n();
  const label = sourceLabel(skill);
  const enabled = !skill.disableModelInvocation;

  function displayPath(p: string): string {
    if (label === "project" && p.startsWith(cwd)) {
      const rel = p.slice(cwd.length).replace(/^[/\\]/, "");
      return `./${rel}`;
    }
    return shortenPath(p);
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      {/* Path + tag + toggle, with a stable status row below. */}
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
          <span
            className={`${shared.badge} ${label === "project" ? shared.badgeInfo : ""}`}
            style={{ flexShrink: 0 }}
          >
            {label}
          </span>
          <span
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: 11,
              color: "var(--text-dim)",
              flex: 1,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            {displayPath(skill.filePath)}
          </span>
          <Toggle
            enabled={enabled}
            loading={toggling}
            onToggle={() => onToggle(skill)}
          />
        </div>
        <div
          style={{
            minHeight: 16,
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-end",
            gap: 8,
            flexWrap: "wrap",
            textAlign: "right",
          }}
        >
          {!enabled && (
            <span style={{ fontSize: 11, color: "var(--text-dim)" }}>
              {t("i18n.hiddenButInvocable")}
            </span>
          )}
          {saveError && (
            <span style={{ fontSize: 12, color: "var(--danger)", overflowWrap: "anywhere" }}>
              {saveError}
            </span>
          )}
        </div>
      </div>

      {skill.install?.skillsShUrl && (
        <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
          <span
            style={{ fontSize: 12, color: "var(--text-muted)", fontWeight: 500 }}
          >
            Source
          </span>
          <a
            href={skill.install.skillsShUrl}
            target="_blank"
            rel="noreferrer"
            title={skill.install.skillsShUrl}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              width: "fit-content",
              maxWidth: "100%",
              color: "var(--accent)",
              textDecoration: "none",
            }}
          >
            <span
              style={{
                fontFamily: "var(--font-mono)",
                fontSize: 12,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {skill.install.skillsShUrl.replace(/^https?:\/\//, "")} ↗
            </span>
          </a>
        </div>
      )}

      {skill.install && (
        <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
          <span
            style={{ fontSize: 12, color: "var(--text-muted)", fontWeight: 500 }}
          >
            Version
          </span>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              flexWrap: "wrap",
            }}
          >
            <span
              style={{
                fontFamily: "var(--font-mono)",
                fontSize: 12,
                color: "var(--text-muted)",
              }}
            >
              {shortVersion(updateStatus?.currentVersion ?? skill.install.versionHash)}
            </span>
            {skill.install.canCheckForUpdates && (
              <button
                onClick={onCheckUpdate}
                disabled={checkingUpdate || updating}
                className={shared.btn}
                style={{ fontSize: 11 }}
              >
                 {t("i18n.check")}
              </button>
            )}
            {updateStatus?.state === "update-available" && (
              <span
                style={{
                  fontFamily: "var(--font-mono)",
                  fontSize: 12,
                  color: "var(--warning)",
                }}
              >
                {shortVersion(updateStatus.latestVersion)}
              </span>
            )}
            {(checkingUpdate ||
              (updateStatus && updateStatus.state !== "update-available")) && (
              <span
                style={{
                  fontSize: 12,
                  color: checkingUpdate
                    ? "var(--accent)"
                    : updateStatus?.state === "up-to-date"
                      ? "var(--success)"
                      : updateStatus?.state === "error"
                          ? "var(--danger)"
                          : "var(--text-dim)",
                }}
              >
                {checkingUpdate
                   ? t("i18n.checking")
                  : updateStatus?.state === "up-to-date"
                     ? t("i18n.upToDate")
                    : updateStatus?.state === "unsupported"
                         ? t("i18n.automaticChecksUnavailable")
                         : updateStatus?.message || t("i18n.checkFailed")}
              </span>
            )}
            {updateStatus?.state === "update-available" && (
              <button
                onClick={onUpdate}
                disabled={updating || checkingUpdate || updateConfirm !== null}
                className={shared.btnPrimary}
                style={{ fontSize: 11 }}
              >
                 {updating ? t("i18n.updating") : t("i18n.update")}
              </button>
            )}
          </div>
          {updateScanning && (
            <span style={{ fontSize: 12, color: "var(--accent)" }}>{t("skillScan.scanning")}</span>
          )}
          {updateConfirm && (
            <ScanConfirm
              scan={updateConfirm}
              actionLabel={t("skillScan.updateAnyway")}
              onConfirm={onConfirmUpdate}
              onCancel={onCancelUpdate}
            />
          )}
          {updateError && (
            <span style={{ fontSize: 12, color: "var(--danger)" }}>{updateError}</span>
          )}
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
        <span
          style={{ fontSize: 12, color: "var(--text-muted)", fontWeight: 500 }}
        >
          Name
        </span>
        <span
          style={{
            fontFamily: "var(--font-mono)",
            fontSize: 14,
            color: "var(--text)",
          }}
        >
          {skill.name}
        </span>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
        <span
          style={{ fontSize: 12, color: "var(--text-muted)", fontWeight: 500 }}
        >
          Description
        </span>
        <span
          style={{ fontSize: 14, color: "var(--text-muted)", lineHeight: 1.6 }}
        >
          {skill.description}
        </span>
      </div>
    </div>
  );
}

function AddSkillPanel({
  cwd,
  installedPackages,
  projectResourcesLoaded,
  onInstalled,
}: {
  cwd: string;
  installedPackages: Record<SkillInstallScope, ReadonlySet<string>>;
  projectResourcesLoaded: boolean;
  onInstalled: () => void;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SkillSearchResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [installing, setInstalling] = useState<string | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [installConfirm, setInstallConfirm] = useState<{ pkg: string; scanned: string; scan: SkillScanSummary } | null>(null);
  const [newlyInstalledPkgs, setNewlyInstalledPkgs] = useState<Set<string>>(
    new Set(),
  );
  const [scope, setScope] = useState<"global" | "project">("global");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const search = useCallback(async (q: string) => {
    if (!q.trim()) return;
    setSearching(true);
    setSearchError(null);
    setResults([]);
    try {
      const res = await fetch("/api/skills/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: q.trim() }),
      });
      const d = (await res.json()) as {
        results?: SkillSearchResult[];
        error?: string;
      };
      if (d.error) {
        setSearchError(d.error);
        return;
      }
      setResults(d.results ?? []);
      if ((d.results ?? []).length === 0) setSearchError("No skills found");
    } catch (e) {
      setSearchError(String(e));
    } finally {
      setSearching(false);
    }
  }, []);

  const install = useCallback(
    async (pkg: string, confirmedScan?: string) => {
      setInstalling(pkg);
      setScanning(!confirmedScan);
      setInstallConfirm(null);
      setInstallError(null);
      try {
        const res = await fetch("/api/skills/install", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            package: pkg,
            scope,
            cwd,
            ...(confirmedScan ? { confirmed: true, scanned: confirmedScan } : {}),
          }),
        });
        const d = (await res.json()) as {
          success?: boolean;
          error?: string;
          needsConfirmation?: boolean;
          scanned?: string;
          scan?: SkillScanSummary;
        };
        if (d.needsConfirmation && d.scanned && d.scan) {
          setInstallConfirm({ pkg, scanned: d.scanned, scan: d.scan });
          return;
        }
        if (!res.ok || d.error) {
          setInstallError(d.error ?? `HTTP ${res.status}`);
          return;
        }
        setNewlyInstalledPkgs((prev) =>
          new Set(prev).add(`${scope}:${pkg}`),
        );
        onInstalled();
      } catch (e) {
        setInstallError(String(e));
      } finally {
        setInstalling(null);
        setScanning(false);
      }
    },
    [onInstalled, scope, cwd],
  );

  const installPath =
    scope === "global"
      ? "~/.claude/skills/"
      : `${shortenPath(cwd)}/.claude/skills/`;

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      {/* ── Header area ── */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 12,
          marginBottom: 20,
        }}
      >
        <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text)" }}>
           {t("i18n.addSkill")}
        </div>

        {/* Search row */}
        <div style={{ display: "flex", gap: 8 }}>
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") search(query);
            }}
             placeholder={t("i18n.skillSearchPlaceholder")}
            className={shared.field}
            style={{ flex: 1, padding: "7px 10px", fontSize: 13 }}
          />
          <button
            onClick={() => search(query)}
            disabled={searching || !query.trim()}
            className={shared.btnPrimary}
            style={{ padding: "7px 16px", fontSize: 13, flexShrink: 0 }}
          >
             {searching ? t("i18n.searching") : t("i18n.search")}
          </button>
        </div>

        {/* Scope + install path row */}
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div className={shared.seg} role="group" style={{ flexShrink: 0 }}>
            {(["global", "project"] as const).map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={scope === s}
                onClick={() => {
                  if (s === "global" || projectResourcesLoaded) setScope(s);
                }}
                disabled={s === "project" && !projectResourcesLoaded}
                title={s === "project" && !projectResourcesLoaded ? t("trust.projectScopeUnavailable") : undefined}
                style={{
                  cursor: s === "project" && !projectResourcesLoaded ? "not-allowed" : "pointer",
                }}
              >
                {s}
              </button>
            ))}
          </div>
          <span
            style={{
              fontSize: 12,
              color: "var(--text-dim)",
              fontFamily: "var(--font-mono)",
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
            }}
          >
            → {installPath}
          </span>
        </div>

        {/* Errors */}
        {searchError && (
          <div style={{ fontSize: 12, color: "var(--danger)" }}>{searchError}</div>
        )}
        {installError && (
          <div
            style={{ fontSize: 12, color: "var(--danger)", wordBreak: "break-word" }}
          >
            {installError}
          </div>
        )}
        {scanning && (
          <div style={{ fontSize: 12, color: "var(--accent)" }}>{t("skillScan.scanning")}</div>
        )}
        {installConfirm && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <span style={{ fontSize: 12, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>
              {installConfirm.pkg}
            </span>
            <ScanConfirm
              scan={installConfirm.scan}
              actionLabel={t("skillScan.installAnyway")}
              onConfirm={() => void install(installConfirm.pkg, installConfirm.scanned)}
              onCancel={() => setInstallConfirm(null)}
            />
          </div>
        )}
      </div>

      {/* ── Results list ── */}
      {results.length > 0 ? (
        <div style={{ flex: 1, overflowY: "auto" }}>
          {results.map((r) => {
            const isInstalled =
              installedPackages[scope].has(r.package) ||
              newlyInstalledPkgs.has(`${scope}:${r.package}`);
            const isInstalling = installing === r.package;
            // split "owner/repo@skill" for cleaner display
            const atIdx = r.package.indexOf("@");
            const repopart = atIdx > -1 ? r.package.slice(0, atIdx) : r.package;
            const skillpart = atIdx > -1 ? r.package.slice(atIdx + 1) : null;
            return (
              <div
                key={r.package}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 14,
                  padding: "10px 0",
                }}
              >
                <div style={{ flex: 1, minWidth: 0 }}>
                  {/* skill name prominent */}
                  <div
                    style={{
                      fontSize: 13,
                      fontWeight: 600,
                      color: "var(--text)",
                      marginBottom: 3,
                    }}
                  >
                    {skillpart ?? repopart}
                  </div>
                  {/* repo + installs + link row */}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      flexWrap: "wrap",
                    }}
                  >
                    <span
                      style={{
                        fontFamily: "var(--font-mono)",
                        fontSize: 11,
                        color: "var(--text-dim)",
                      }}
                    >
                      {repopart}
                    </span>
                    <span
                      style={{
                        fontSize: 12,
                        color: "var(--text-muted)",
                        fontWeight: 500,
                      }}
                    >
                      {r.installs}
                    </span>
                    {r.url && (
                      <a
                        href={r.url}
                        target="_blank"
                        rel="noreferrer"
                        style={{
                          fontSize: 12,
                          color: "var(--accent)",
                          textDecoration: "none",
                        }}
                      >
                        skills.sh ↗
                      </a>
                    )}
                  </div>
                </div>
                <button
                  onClick={() =>
                    !isInstalled && !isInstalling && install(r.package)
                  }
                  disabled={isInstalled || isInstalling || installing !== null}
                  className={isInstalled ? shared.btnOk : shared.btn}
                  style={{ flexShrink: 0, padding: "5px 14px" }}
                >
                  {isInstalled
                     ? `✓ ${t("i18n.installed")}`
                    : isInstalling
                       ? t("i18n.installing")
                       : t("i18n.install")}
                </button>
              </div>
            );
          })}
        </div>
      ) : (
        !searchError &&
        !searching && (
          <div
            style={{ fontSize: 13, color: "var(--text-dim)", lineHeight: 1.8 }}
          >
            Search{" "}
            <a
              href="https://skills.sh"
              target="_blank"
              rel="noreferrer"
              style={{ color: "var(--accent)", textDecoration: "none" }}
            >
              skills.sh
            </a>{" "}
            to discover and install skills for your agent.
          </div>
        )
      )}
    </div>
  );
}

export function SkillsConfig({
  cwd,
  onClose,
  embedded = false,
}: {
  cwd: string;
  onClose: () => void;
  embedded?: boolean;
}) {
  const isMobile = useIsMobile();
  const { t } = useI18n();
  const [skills, setSkills] = useState<Skill[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [toggling, setToggling] = useState<Set<string>>(new Set());
  const [saveError, setSaveError] = useState<string | null>(null);
  const [addMode, setAddMode] = useState(false);
  const [updateStatuses, setUpdateStatuses] = useState<Record<string, SkillUpdateResult>>({});
  const [checkingUpdates, setCheckingUpdates] = useState<Set<string>>(new Set());
  const [checkingAll, setCheckingAll] = useState(false);
  const [updatingSkill, setUpdatingSkill] = useState<string | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateScanning, setUpdateScanning] = useState(false);
  const [updateConfirm, setUpdateConfirm] = useState<{ key: string; scanned: string; scan: SkillScanSummary } | null>(null);
  const [projectResourcesLoaded, setProjectResourcesLoaded] = useState(true);
  const [dormantGroupsOpen, setDormantGroupsOpen] = useState<Record<string, boolean>>({});

  const loadSkills = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/skills?cwd=${encodeURIComponent(cwd)}`);
      const d = (await res.json()) as Partial<SkillsResponse> & { error?: string };
      if (!res.ok || d.error) throw new Error(d.error ?? `HTTP ${res.status}`);
      const list = d.skills ?? [];
      setSkills(list);
      setProjectResourcesLoaded(d.projectResourcesLoaded ?? true);
      if (list.length > 0 && !selected) {
        const initialSkill = list.find((skill) => !skill.disableModelInvocation) ?? list[0];
        setSelected(initialSkill.filePath);
        if (initialSkill.disableModelInvocation) {
          setDormantGroupsOpen((current) => ({
            ...current,
            [skillGroupLabel(initialSkill)]: true,
          }));
        }
      }
      return list;
    } catch (e) {
      setError(String(e));
      return [];
    } finally {
      setLoading(false);
    }
  }, [cwd, selected]);

  useEffect(() => {
    setUpdateStatuses({});
    setUpdateError(null);
    void loadSkills();
  }, [cwd]); // eslint-disable-line react-hooks/exhaustive-deps

  const checkForUpdates = useCallback(async (skill?: Skill) => {
    const targets = skill
      ? [skill]
      : skills.filter((item) => Boolean(item.install));
    const keys = targets
      .map(updateKey)
      .filter((key): key is string => Boolean(key));
    if (keys.length === 0) return;

    setUpdateError(null);
    setCheckingUpdates((current) => new Set([...current, ...keys]));
    if (!skill) setCheckingAll(true);
    try {
      const res = await fetch("/api/skills/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd,
          package: skill?.install?.package,
          scope: skill?.install?.scope,
        }),
      });
      const data = (await res.json()) as {
        updates?: SkillUpdateResult[];
        error?: string;
      };
      if (!res.ok || data.error) throw new Error(data.error ?? `HTTP ${res.status}`);
      setUpdateStatuses((current) => {
        const next = { ...current };
        for (const update of data.updates ?? []) {
          next[`${update.scope}\0${update.package}`] = update;
        }
        return next;
      });
    } catch (e) {
      setUpdateError(e instanceof Error ? e.message : String(e));
    } finally {
      setCheckingUpdates((current) => {
        const next = new Set(current);
        for (const key of keys) next.delete(key);
        return next;
      });
      if (!skill) setCheckingAll(false);
    }
  }, [cwd, skills]);

  const updateInstalledSkill = useCallback(async (skill: Skill, confirmedScan?: string) => {
    if (!skill.install) return;
    const key = updateKey(skill)!;
    setUpdatingSkill(key);
    setUpdateScanning(!confirmedScan);
    setUpdateConfirm(null);
    setUpdateError(null);
    try {
      const res = await fetch("/api/skills/update", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd,
          package: skill.install.package,
          scope: skill.install.scope,
          ...(confirmedScan ? { confirmed: true, scanned: confirmedScan } : {}),
        }),
      });
      const data = (await res.json()) as {
        success?: boolean;
        skill?: Skill;
        error?: string;
        needsConfirmation?: boolean;
        scanned?: string;
        scan?: SkillScanSummary;
      };
      if (data.needsConfirmation && data.scanned && data.scan) {
        setUpdateConfirm({ key, scanned: data.scanned, scan: data.scan });
        return;
      }
      if (!res.ok || data.error || !data.success) {
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      await loadSkills();
      const versionHash = data.skill?.install?.versionHash;
      setUpdateStatuses((current) => ({
        ...current,
        [key]: {
          package: skill.install!.package,
          scope: skill.install!.scope,
          state: "up-to-date",
          currentVersion: versionHash,
          latestVersion: versionHash,
        },
      }));
    } catch (e) {
      setUpdateError(e instanceof Error ? e.message : String(e));
    } finally {
      setUpdatingSkill(null);
      setUpdateScanning(false);
    }
  }, [cwd, loadSkills]);

  const toggle = useCallback(async (skill: Skill) => {
    const next = !skill.disableModelInvocation;
    setToggling((s) => new Set(s).add(skill.filePath));
    setSaveError(null);
    try {
      const res = await fetch("/api/skills", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          filePath: skill.filePath,
          disableModelInvocation: next,
        }),
      });
      const d = (await res.json()) as { success?: boolean; error?: string };
      if (!res.ok || d.error) {
        setSaveError(d.error ?? `HTTP ${res.status}`);
        return;
      }
      setSkills((prev) =>
        prev.map((s) =>
          s.filePath === skill.filePath
            ? { ...s, disableModelInvocation: next }
            : s,
        ),
      );
      if (next) {
        setDormantGroupsOpen((current) => ({
          ...current,
          [skillGroupLabel(skill)]: true,
        }));
      }
    } catch (e) {
      setSaveError(String(e));
    } finally {
      setToggling((s) => {
        const n = new Set(s);
        n.delete(skill.filePath);
        return n;
      });
    }
  }, []);

  const selectedSkill = skills.find((s) => s.filePath === selected) ?? null;

  return (
    <div
      style={{
        position: embedded ? "relative" : "fixed",
        inset: embedded ? undefined : 0,
        width: "100%",
        height: "100%",
        zIndex: embedded ? undefined : 1000,
        background: embedded ? "transparent" : "var(--scrim)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
      onClick={(e) => {
        if (!embedded && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          width: embedded ? "100%" : isMobile ? "calc(100vw - 16px)" : 860,
          maxWidth: embedded ? "none" : "calc(100vw - 16px)",
          height: embedded ? "100%" : isMobile ? "calc(100dvh - 16px)" : "78vh",
          maxHeight: embedded ? "none" : "calc(100dvh - 16px)",
          background: "var(--bg)",
          borderRadius: embedded ? 0 : "var(--radius-surface)",
          display: "flex",
          flexDirection: "column",
          boxShadow: embedded ? "none" : "var(--shadow-float)",
          overflow: "hidden",
        }}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "12px 18px",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "baseline", gap: 10 }}>
            <span
              style={{ fontSize: 15, fontWeight: 700, color: "var(--text)" }}
            >
               {t("common.skills")}
            </span>
            <code
              style={{
                fontSize: 11,
                color: "var(--text-muted)",
                fontFamily: "var(--font-mono)",
                maxWidth: 320,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {shortenPath(cwd)}
            </code>
          </div>
          <button
            onClick={onClose}
            aria-label={t("i18n.close")}
            className={shared.btnQuiet}
            style={{ fontSize: 20, lineHeight: 1 }}
          >
            ×
          </button>
        </div>

        {!projectResourcesLoaded && (
          <div
            role="status"
            style={{
              padding: "8px 18px",
              background: "var(--bg-panel)",
              color: "var(--text-muted)",
              fontSize: 12,
            }}
          >
            {t("trust.skillsNotLoaded")}
          </div>
        )}

        {/* Body */}
        <div style={{ flex: 1, display: "flex", flexDirection: isMobile ? "column" : "row", overflow: "hidden" }}>
          {/* Left: skill list */}
          <div
            style={{
              width: isMobile ? "100%" : 210,
              maxHeight: isMobile ? "40vh" : undefined,
              display: "flex",
              flexDirection: "column",
              flexShrink: 0,
              background: "var(--bg-panel)",
            }}
          >
            <div style={{ flex: 1, overflowY: "auto", padding: "8px 6px" }}>
              {loading ? (
                <div
                  style={{
                    padding: "10px 8px",
                    fontSize: 12,
                    color: "var(--text-muted)",
                  }}
                >
                   {t("i18n.loading")}
                </div>
              ) : error ? (
                <div
                  style={{
                    padding: "10px 8px",
                    fontSize: 11,
                    color: "var(--danger)",
                  }}
                >
                  {error}
                </div>
              ) : skills.length === 0 ? (
                <div
                  style={{
                    padding: "10px 8px",
                    fontSize: 11,
                    color: "var(--text-dim)",
                  }}
                >
                   {t("i18n.noSkills")}
                </div>
              ) : (
                (() => {
                  const groups: { label: string; skills: typeof skills }[] = [];
                  const groupDefinitions = [
                    {
                      label: "project / skills.sh",
                      matches: (skill: Skill) =>
                        sourceLabel(skill) === "project" &&
                        Boolean(skill.install?.skillsShUrl),
                    },
                    {
                      label: "project",
                      matches: (skill: Skill) =>
                        sourceLabel(skill) === "project" &&
                        !skill.install?.skillsShUrl,
                    },
                    {
                      label: "global / skills.sh",
                      matches: (skill: Skill) =>
                        sourceLabel(skill) === "global" &&
                        Boolean(skill.install?.skillsShUrl),
                    },
                    {
                      label: "global",
                      matches: (skill: Skill) =>
                        sourceLabel(skill) === "global" &&
                        !skill.install?.skillsShUrl,
                    },
                    {
                      label: "path",
                      matches: (skill: Skill) => sourceLabel(skill) === "path",
                    },
                  ];
                  for (const { label, matches } of groupDefinitions) {
                    const grpSkills = skills.filter(matches);
                    if (grpSkills.length > 0)
                      groups.push({ label, skills: grpSkills });
                  }
                  const renderSkillRow = (skill: Skill) => {
                    const isSelected =
                      !addMode && selected === skill.filePath;
                    const disabled = skill.disableModelInvocation;
                    return (
                      <button
                        type="button"
                        key={skill.filePath}
                        aria-current={isSelected ? "true" : undefined}
                        onClick={() => {
                          setSelected(skill.filePath);
                          setAddMode(false);
                        }}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 7,
                          width: "100%",
                          padding: "8px 8px",
                          border: 0,
                          borderRadius: "var(--radius-control)",
                          font: "inherit",
                          color: "inherit",
                          textAlign: "left",
                          cursor: "pointer",
                          background: isSelected
                            ? "var(--bg-selected)"
                            : "none",
                        }}
                        onMouseEnter={(e) => {
                          if (!isSelected)
                            e.currentTarget.style.background =
                              "var(--bg-hover)";
                        }}
                        onMouseLeave={(e) => {
                          if (!isSelected)
                            e.currentTarget.style.background = "none";
                        }}
                      >
                        <span
                          className={shared.lamp}
                          style={disabled ? undefined : { background: "var(--accent)" }}
                        />
                        <span
                          style={{
                            fontSize: 12,
                            fontWeight: isSelected ? 600 : 400,
                            color: disabled
                              ? "var(--text-dim)"
                              : "var(--text)",
                            fontFamily: "var(--font-mono)",
                            flex: 1,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {skill.name}
                        </span>
                        {(() => {
                          const key = updateKey(skill);
                          const status = key ? updateStatuses[key] : undefined;
                          if (status?.state !== "update-available") return null;
                          return (
                            <span
                               title={t("i18n.updateAvailable")}
                              style={{
                                color: "var(--warning)",
                                fontSize: 13,
                                lineHeight: 1,
                                flexShrink: 0,
                              }}
                            >
                              ↑
                            </span>
                          );
                        })()}
                      </button>
                    );
                  };
                  return groups.map(
                    ({ label: grpLabel, skills: grpSkills }) => {
                      const activeSkills = grpSkills.filter(
                        (skill) => !skill.disableModelInvocation,
                      );
                      const dormantSkills = grpSkills.filter(
                        (skill) => skill.disableModelInvocation,
                      );
                      const dormantOpen = dormantGroupsOpen[grpLabel] ?? false;
                      return (
                        <div key={grpLabel} style={{ marginBottom: 6 }}>
                          <div
                            style={{
                              padding: "4px 8px 3px",
                              fontSize: 10,
                              fontWeight: 600,
                              color: "var(--text-dim)",
                              textTransform: "uppercase",
                              letterSpacing: "0.06em",
                            }}
                          >
                            {grpLabel}
                          </div>
                          {activeSkills.map(renderSkillRow)}
                          {dormantSkills.length > 0 && (
                            <>
                              <button
                                type="button"
                                aria-expanded={dormantOpen}
                                onClick={() =>
                                  setDormantGroupsOpen((current) => ({
                                    ...current,
                                    [grpLabel]: !dormantOpen,
                                  }))
                                }
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  gap: 5,
                                  width: "100%",
                                  padding: "4px 8px 3px",
                                  border: 0,
                                  background: "none",
                                  fontFamily: "inherit",
                                  fontSize: 10,
                                  fontWeight: 600,
                                  color: "var(--text-dim)",
                                  textAlign: "left",
                                  textTransform: "uppercase",
                                  letterSpacing: "0.06em",
                                  cursor: "pointer",
                                  userSelect: "none",
                                }}
                              >
                                <span style={{ fontSize: 8 }}>
                                  {dormantOpen ? "▾" : "▸"}
                                </span>
                                {t("i18n.dormant")} ({dormantSkills.length})
                              </button>
                              {dormantOpen && dormantSkills.map(renderSkillRow)}
                            </>
                          )}
                        </div>
                      );
                    },
                  );
                })()
              )}
            </div>
            {/* Add skill button */}
            <div
              style={{
                padding: "8px 6px",
                flexShrink: 0,
              }}
            >
              <button
                type="button"
                aria-pressed={addMode}
                onClick={() => setAddMode(true)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  width: "100%",
                  padding: "7px 8px",
                  border: 0,
                  borderRadius: "var(--radius-control)",
                  fontFamily: "inherit",
                  textAlign: "left",
                  cursor: "pointer",
                  background: addMode ? "var(--bg-selected)" : "var(--bg)",
                  color: addMode ? "var(--accent)" : "var(--text-muted)",
                  fontSize: 12,
                }}
              >
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
                 {t("i18n.addSkill")}
              </button>
            </div>
          </div>

          {/* Right: detail or add panel */}
          <div style={{ flex: 1, overflowY: "auto", padding: 20 }}>
            {addMode ? (
              <AddSkillPanel
                cwd={cwd}
                projectResourcesLoaded={projectResourcesLoaded}
                installedPackages={{
                  global: new Set(
                    skills
                      .filter((skill) => skill.install?.scope === "global")
                      .map((skill) => skill.install!.package),
                  ),
                  project: new Set(
                    skills
                      .filter((skill) => skill.install?.scope === "project")
                      .map((skill) => skill.install!.package),
                  ),
                }}
                onInstalled={() => {
                  void loadSkills();
                }}
              />
            ) : loading ? null : selectedSkill ? (
              <SkillDetail
                key={selectedSkill.filePath}
                skill={selectedSkill}
                cwd={cwd}
                onToggle={toggle}
                toggling={toggling.has(selectedSkill.filePath)}
                saveError={saveError}
                updateStatus={
                  updateKey(selectedSkill)
                    ? updateStatuses[updateKey(selectedSkill)!]
                    : undefined
                }
                checkingUpdate={
                  updateKey(selectedSkill)
                    ? checkingUpdates.has(updateKey(selectedSkill)!)
                    : false
                }
                updating={updatingSkill === updateKey(selectedSkill)}
                updateError={updateError}
                updateScanning={updateScanning && updatingSkill === updateKey(selectedSkill)}
                updateConfirm={updateConfirm?.key === updateKey(selectedSkill) ? updateConfirm.scan : null}
                onCheckUpdate={() => void checkForUpdates(selectedSkill)}
                onUpdate={() => void updateInstalledSkill(selectedSkill)}
                onConfirmUpdate={() => updateConfirm && void updateInstalledSkill(selectedSkill, updateConfirm.scanned)}
                onCancelUpdate={() => setUpdateConfirm(null)}
              />
            ) : (
              <div
                style={{
                  height: "100%",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "var(--text-dim)",
                  fontSize: 13,
                }}
              >
                 {t("i18n.selectSkill")}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "10px 18px",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            {skills.some((skill) => Boolean(skill.install)) && (
              <button
                onClick={() => void checkForUpdates()}
                disabled={checkingAll || updatingSkill !== null}
                className={shared.btn}
              >
                 {checkingAll ? t("i18n.checking") : t("i18n.checkUpdates")}
              </button>
            )}
            {Object.values(updateStatuses).filter(
              (status) => status.state === "update-available",
            ).length > 0 && (
              <span style={{ fontSize: 12, color: "var(--warning)" }}>
                {
                  Object.values(updateStatuses).filter(
                    (status) => status.state === "update-available",
                  ).length
                }{" "}
                {Object.values(updateStatuses).filter(
                  (status) => status.state === "update-available",
                ).length === 1
                   ? t("i18n.update")
                   : t("i18n.updates")}
              </span>
            )}
          </div>
          <button
            onClick={onClose}
            className={shared.btn}
            style={{ padding: "6px 14px", fontSize: 13 }}
          >
             {t("i18n.close")}
          </button>
        </div>
      </div>
    </div>
  );
}
