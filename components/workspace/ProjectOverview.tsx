"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useWorkspaceRead } from "@/hooks/useWorkspaceRead";
import { encodeFilePathForApi, getFileName, normalizeFilePathSlashes } from "@/lib/file-paths";
import type { GitSummaryResponse } from "@/lib/git-summary";
import type { GitFileStatus, GitStatusResponse } from "@/lib/git-types";
import { formatRelativeTime } from "@/lib/i18n/format";
import { ProjectReadError } from "./ProjectReadError";
import { ProjectRows } from "./ProjectRows";
import styles from "./ProjectOverview.module.css";

/** Only the last folder's reading position, never the file list or Git snapshot. */
export type OverviewPositions = Map<string, { files: boolean; changes: boolean; filter: string; scrollTop: number }>;

export interface ProjectOverviewProps {
  cwd: string;
  viewport: RefObject<HTMLDivElement | null>;
  positions: OverviewPositions;
  visible: boolean;
  gitRefreshKey: number;
  onOpenFile: (absolutePath: string) => void;
  onOpenChange: (file: GitFileStatus) => void;
}

interface FileListEntry {
  name: string;
  isDir: boolean;
}

/** 긴 목록이 아래 묶음을 밀어내지 않게 처음에는 앞부분만 보이고, +N을 누르면 나머지를 편다. */
const CHANGES_VISIBLE = 30;
const FILES_VISIBLE = 40;

const STATUS_TONE: Record<GitFileStatus["status"], string> = {
  modified: styles.toneModified,
  added: styles.toneAdded,
  untracked: styles.toneAdded,
  deleted: styles.toneDeleted,
  conflict: styles.toneDeleted,
  renamed: styles.toneRenamed,
};

function useProjectRead<T>(url: string, parse: (value: unknown) => T | null, visible: boolean, refresh: string) {
  const read = useCallback(async (signal: AbortSignal) => {
    const response = await fetch(url, { signal, cache: "no-store" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const value = parse(await response.json());
    if (value === null) throw new Error("Invalid project response");
    return value;
  }, [url, parse]);
  const { data, error, loading, retry } = useWorkspaceRead(read, visible, refresh);
  return { data: error ? null : data, error, loading: loading && !data, retry };
}

function hasRepositoryFlag(value: unknown): value is { isGitRepository: boolean } {
  return !!value && typeof value === "object" && "isGitRepository" in value && typeof value.isGitRepository === "boolean";
}

function readSummary(value: unknown): GitSummaryResponse | null {
  return hasRepositoryFlag(value) && "commits" in value && Array.isArray(value.commits) ? value as GitSummaryResponse : null;
}

function readStatus(value: unknown): GitStatusResponse | null {
  return hasRepositoryFlag(value) && "files" in value && Array.isArray(value.files) ? value as GitStatusResponse : null;
}

function readFileEntries(result: unknown): FileListEntry[] | null {
  if (typeof result !== "object" || result === null || !("entries" in result) || !Array.isArray(result.entries)) return null;
  return result.entries.flatMap((entry: unknown) => (
    typeof entry === "object" && entry !== null && "name" in entry && typeof entry.name === "string"
      ? [{ name: entry.name, isDir: "isDir" in entry && entry.isDir === true }]
      : []
  ));
}

function relativeToCwd(cwd: string, filePath: string): string {
  const base = normalizeFilePathSlashes(cwd).replace(/\/+$/, "");
  const target = normalizeFilePathSlashes(filePath);
  return target.startsWith(`${base}/`) ? target.slice(base.length + 1) : target;
}

function childPath(cwd: string, name: string): string {
  return `${normalizeFilePathSlashes(cwd).replace(/\/+$/, "")}/${name}`;
}

/** 앞쪽을 줄여 파일 이름이 남게 한다(PanelHeader 경로 부제와 같은 방식). */
function PathText({ value, className }: { value: string; className?: string }) {
  return (
    <span className={`${styles.pathText}${className ? ` ${className}` : ""}`} dir="rtl" title={value}>
      <bdi dir="ltr">{value}</bdi>
    </span>
  );
}

function SkeletonRows({ count }: { count: number }) {
  return (
    <ul className={styles.list} aria-hidden="true">
      {Array.from({ length: count }, (_, index) => (
        <li key={index} className={styles.skeletonRow} />
      ))}
    </ul>
  );
}

/**
 * 새 세션 인스펙터의 프로젝트 개요: 이름과 경로, 브랜치와 원격 대비 앞섬·뒤처짐, 변경 파일, 최근 커밋, 맨 위 파일.
 * 스스로 읽어 오며 cwd가 바뀌거나 창이 다시 초점을 받으면 새로 읽는다. 지난 요청은 취소한다.
 */
export function ProjectOverview({ cwd, viewport, positions, visible, gitRefreshKey, onOpenFile, onOpenChange }: ProjectOverviewProps) {
  const { t, locale } = useI18n();
  const projectHeading = useRef<HTMLHeadingElement>(null);
  const filesHeading = useRef<HTMLHeadingElement>(null);
  const [focusKey, setFocusKey] = useState(0);
  const [showAllFiles, setShowAllFiles] = useState(() => positions.get(cwd)?.files ?? false);
  const [showAllChanges, setShowAllChanges] = useState(() => positions.get(cwd)?.changes ?? false);
  const [filter, setFilter] = useState(() => positions.get(cwd)?.filter ?? "");

  useEffect(() => {
    if (!visible) return;
    const refresh = () => setFocusKey(key => key + 1);
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [visible]);

  const refresh = `${gitRefreshKey}:${focusKey}`;
  const encodedCwd = encodeURIComponent(cwd);
  const summary = useProjectRead(`/api/git/summary?cwd=${encodedCwd}`, readSummary, visible, refresh);
  const status = useProjectRead(`/api/git/status?cwd=${encodedCwd}`, readStatus, visible, refresh);
  const files = useProjectRead(`/api/files/${encodeFilePathForApi(cwd)}?type=list`, readFileEntries, visible, refresh);
  const loading = summary.loading || status.loading || files.loading;
  const repository = summary.data?.isGitRepository ?? status.data?.isGitRepository;
  const fileList = files.data ?? [];
  const changes = status.data?.files ?? [];
  const searchable = filter !== "" || fileList.length > FILES_VISIBLE || changes.length > CHANGES_VISIBLE;
  const query = filter.trim().toLowerCase();
  const matching = query ? fileList.filter(entry => entry.name.toLowerCase().includes(query)) : fileList;

  useLayoutEffect(() => {
    const pane = viewport.current;
    if (!pane || !visible || loading) return;
    // Both lists contribute to the height. Restoring before they load clamps the position to the skeleton.
    const previous = positions.get(cwd);
    if (previous) pane.scrollTo({ top: previous.scrollTop });
    positions.clear();
    const save = () => positions.set(cwd, { files: showAllFiles, changes: showAllChanges, filter, scrollTop: pane.scrollTop });
    save();
    pane.addEventListener("scroll", save);
    return () => pane.removeEventListener("scroll", save);
  }, [cwd, viewport, positions, visible, loading, showAllFiles, showAllChanges, filter]);

  return (
    <section className={styles.root} aria-label={t("projectOverview.title")} aria-busy={loading || undefined}>
      <header className={styles.identity}>
        <h2 className={styles.name} ref={projectHeading} tabIndex={-1}>{getFileName(cwd) || cwd}</h2>
        <PathText value={cwd} className={styles.cwd} />
      </header>
      {searchable && (
        <input type="search" className={styles.filter} value={filter} spellCheck={false} autoComplete="off"
          placeholder={t("projectOverview.filter")} aria-label={t("projectOverview.filter")}
          data-dismissible-layer={filter ? "" : undefined}
          onChange={event => setFilter(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.key !== "Escape" || !filter || event.nativeEvent.isComposing) return;
            event.preventDefault();
            setFilter("");
          }}
        />
      )}

      {summary.error ? (
        <ProjectReadError message={t("projectOverview.branchFailed")} retry={summary.retry} heading={projectHeading} />
      ) : !summary.data ? (
        <SkeletonRows count={2} />
      ) : summary.data.isGitRepository && <BranchGroup summary={summary.data} />}

      {repository === false && !status.data?.isGitRepository && (
        <p className={styles.note}>{t("projectOverview.notGit")}</p>
      )}
      {status.error ? (
        <ProjectReadError message={t("files.diffLoadFailed")} retry={status.retry} heading={projectHeading} />
      ) : !status.data ? (
        <SkeletonRows count={3} />
      ) : status.data.isGitRepository && (
        <ChangesGroup cwd={cwd} status={status.data} onOpenChange={onOpenChange} viewport={viewport} query={query}
          showAll={showAllChanges} onShowAll={() => setShowAllChanges(true)} />
      )}

      {summary.data && summary.data.commits.length > 0 && (
        <div className={styles.group}>
          <h3 className={styles.heading}>{t("projectOverview.recentCommits")}</h3>
          <ul className={`${styles.list} ${styles.commitList}`}>
            {summary.data.commits.map((commit) => (
              <li key={commit.hash} className={styles.commitRow}>
                <span className={styles.hash}>{commit.shortHash}</span>
                <time className={styles.when} dateTime={commit.committedAt} title={new Date(commit.committedAt).toLocaleString(locale)}>
                  {formatRelativeTime(commit.committedAt, locale)}
                </time>
                <span className={styles.subject} title={commit.subject}>{commit.subject}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className={styles.group}>
        <h3 className={styles.heading} ref={filesHeading} tabIndex={-1}>
          {t("projectOverview.files")}
          {query && files.data && <span className={styles.count}>{matching.length}/{fileList.length}</span>}
        </h3>
        {files.error ? (
          <ProjectReadError message={t("projectOverview.filesFailed")} retry={files.retry} heading={filesHeading} />
        ) : !files.data ? (
          <SkeletonRows count={4} />
        ) : query && !matching.length ? (
          <p className={styles.note} role="status">{t("chat.noMatchingFiles")}</p>
        ) : (
          <ProjectRows viewport={viewport} items={matching} itemKey={entry => entry.name}
            firstButton={matching.findIndex(entry => !entry.isDir)}
            expanded={showAllFiles || !!query} limit={FILES_VISIBLE} onExpand={() => setShowAllFiles(true)}>
            {entry => entry.isDir ? (
              <span className={`${styles.row} ${styles.dirRow}`}>
                <span className={styles.entryName}>{entry.name}/</span>
              </span>
            ) : (
              <button type="button" className={`${styles.row} ${styles.rowButton}`} onClick={() => onOpenFile(childPath(cwd, entry.name))}>
                <span className={styles.entryName}>{entry.name}</span>
              </button>
            )}
          </ProjectRows>
        )}
      </div>
    </section>
  );
}

function BranchGroup({ summary }: { summary: GitSummaryResponse }) {
  const { t } = useI18n();
  const sync: string[] = [];
  if (!summary.detached) {
    if (!summary.upstream) sync.push(t("projectOverview.noUpstream"));
    else if (summary.ahead === 0 && summary.behind === 0) sync.push(t("projectOverview.inSync"));
    else {
      if (summary.ahead) sync.push(t("projectOverview.ahead", { count: summary.ahead }));
      if (summary.behind) sync.push(t("projectOverview.behind", { count: summary.behind }));
    }
  }
  const outOfSync = Boolean(summary.ahead || summary.behind);

  return (
    <div className={styles.group}>
      <h3 className={styles.heading}>{t("projectOverview.branch")}</h3>
      <p className={styles.branchLine}>
        <span className={styles.branchName}>
          {summary.detached ? t("projectOverview.detachedHead") : summary.branch}
        </span>
        {summary.upstream && <span className={styles.upstream}>{summary.upstream}</span>}
      </p>
      {sync.length > 0 && (
        <p className={`${styles.sync}${outOfSync ? ` ${styles.syncPending}` : ""}`}>
          {sync.map((part) => <span key={part}>{part}</span>)}
        </p>
      )}
    </div>
  );
}

function ChangesGroup({ cwd, status, onOpenChange, showAll, onShowAll, viewport, query }: Pick<ProjectOverviewProps, "cwd" | "onOpenChange" | "viewport"> & {
  query: string;
  status: GitStatusResponse;
  showAll: boolean;
  onShowAll: () => void;
}) {
  const { t } = useI18n();
  const { files, additions, deletions, lineStatsIncomplete } = status;
  const matches = (filePath: string) => relativeToCwd(cwd, filePath).toLowerCase().includes(query);
  const matching = query ? files.filter(file => matches(file.filePath) || (file.originalFilePath && matches(file.originalFilePath))) : files;
  const hasCounts = Number.isSafeInteger(additions) && additions >= 0 && Number.isSafeInteger(deletions) && deletions >= 0;
  return (
    <div className={styles.group}>
      <h3 className={styles.heading}>
        {t("projectOverview.changes")}
        {files.length > 0 && <span className={styles.count}>{query ? `${matching.length}/${files.length}` : files.length}</span>}
        {files.length > 0 && hasCounts && !query && (
          <span className={styles.lineStats}>
            <span className="sr-only">{t("projectOverview.lineCounts", { additions, deletions })}</span>
            <span aria-hidden="true" className={styles.toneAdded}>+{additions}</span>
            <span aria-hidden="true" className={styles.toneDeleted}>−{deletions}</span>
            {lineStatsIncomplete && <span>{t("projectOverview.partialCount")}</span>}
          </span>
        )}
      </h3>
      {files.length === 0 ? (
        <p className={styles.note}>{t("projectOverview.noChanges")}</p>
      ) : !matching.length ? (
        <p className={styles.note} role="status">{t("chat.noMatchingFiles")}</p>
      ) : (
        <ProjectRows viewport={viewport} items={matching} itemKey={file => `${file.code}:${file.filePath}`}
          expanded={showAll || !!query} limit={CHANGES_VISIBLE} onExpand={onShowAll}>
          {file => (
            <button
              type="button"
              className={`${styles.row} ${styles.rowButton}${file.status === "deleted" ? ` ${styles.deletedRow}` : ""}`}
              onClick={() => onOpenChange(file)}
            >
              <span className={`${styles.code} ${STATUS_TONE[file.status]}`}>{file.code}</span>
              {file.originalFilePath && <>
                <PathText value={relativeToCwd(cwd, file.originalFilePath)} className={styles.previousPath} />
                <span>→</span>
              </>}
              <PathText value={relativeToCwd(cwd, file.filePath)} />
            </button>
          )}
        </ProjectRows>
      )}
    </div>
  );
}
