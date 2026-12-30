"use client";

import { useMemo, useRef } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useWorkspaceRead } from "@/hooks/useWorkspaceRead";
import type { ProjectDocEntry, ProjectDocShortcuts } from "@/lib/project-docs";
import { ProjectReadError } from "./ProjectReadError";

async function readDocs(cwd: string, signal: AbortSignal): Promise<ProjectDocShortcuts | "denied"> {
  const response = await fetch(`/api/project-docs?cwd=${encodeURIComponent(cwd)}`, { signal });
  if (response.status === 403) return "denied";
  const data = await response.json() as ProjectDocShortcuts & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
  if (!data?.handoff || !data.docMap || !Array.isArray(data.history?.records)) throw new Error("Invalid project documents");
  return data;
}

interface FileDocShortcutsProps {
  /** Work folder of the selected session or project; null when nothing is selected. */
  cwd: string | null;
  onOpenFile: (filePath: string) => void;
}

/**
 * Files empty state: shortcuts to the project's current state (HANDOFF.md), document map
 * (doc/README.md) and recent records, opened through the regular file tab flow.
 */
export function FileDocShortcuts({ cwd, onOpenFile }: FileDocShortcutsProps) {
  const { t } = useI18n();
  const heading = useRef<HTMLHeadingElement>(null);
  const read = useMemo(() => cwd ? (signal: AbortSignal) => readDocs(cwd, signal) : null, [cwd]);
  const { data: docs, error, retry } = useWorkspaceRead(read, true, cwd);

  const renderEntry = (label: string, fileName: string, entry: ProjectDocEntry) => (
    <li className="file-doc-shortcuts-item">
      {entry.state === "found" && entry.path ? (
        <button
          type="button"
          className="file-doc-shortcuts-link"
          title={entry.path}
          aria-label={`${label} — ${entry.path}`}
          onClick={() => onOpenFile(entry.path as string)}
        >
          <span className="file-doc-shortcuts-label">{label}</span>
          <span className="file-doc-shortcuts-file">{fileName}</span>
        </button>
      ) : (
        <div className="file-doc-shortcuts-unavailable" title={entry.path ?? undefined}>
          <span className="file-doc-shortcuts-label">{label}</span>
          <span className="file-doc-shortcuts-file">
            {entry.state === "denied" ? t("files.docs.denied", { file: fileName }) : t("files.docs.missing", { file: fileName })}
          </span>
        </div>
      )}
    </li>
  );

  let body: React.ReactNode;
  if (!cwd) {
    body = <p className="file-doc-shortcuts-status">{t("files.docs.noProject")}</p>;
  } else if (error) {
    body = <ProjectReadError message={t("files.docs.loadFailed", { error: error.message })} retry={retry} heading={heading} />;
  } else if (!docs) {
    body = <p className="file-doc-shortcuts-status" role="status">{t("files.docs.loading")}</p>;
  } else if (docs === "denied") {
    body = <p className="file-doc-shortcuts-status">{t("files.docs.projectDenied")}</p>;
  } else {
    const nothingFound = docs.handoff.state === "missing"
      && docs.docMap.state === "missing"
      && docs.history.state === "missing";
    body = (
      <>
        <p className="file-doc-shortcuts-project" title={docs.projectDir}>
          {t("files.docs.projectDir", { path: docs.projectDir })}
        </p>
        {nothingFound ? (
          <p className="file-doc-shortcuts-status">{t("files.docs.noneFound")}</p>
        ) : (
          <>
            <ul className="file-doc-shortcuts-list">
              {renderEntry(t("files.docs.current"), "HANDOFF.md", docs.handoff)}
              {renderEntry(t("files.docs.map"), "doc/README.md", docs.docMap)}
            </ul>
            <h3 className="file-doc-shortcuts-heading" id="file-doc-shortcuts-records">{t("files.docs.records")}</h3>
            {docs.history.records.length > 0 ? (
              <ul className="file-doc-shortcuts-list" aria-labelledby="file-doc-shortcuts-records">
                {docs.history.records.map((record) => (
                  <li key={record.path} className="file-doc-shortcuts-item">
                    <button
                      type="button"
                      className="file-doc-shortcuts-link"
                      title={record.path}
                      aria-label={`${t("files.docs.records")} ${record.date} ${record.topic} — ${record.fileName}`}
                      onClick={() => onOpenFile(record.path)}
                    >
                      <span className="file-doc-shortcuts-date">{record.date}</span>
                      <span className="file-doc-shortcuts-file">
                        {record.topic}{record.fileName === "main.md" ? "" : ` · ${record.fileName}`}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="file-doc-shortcuts-status">
                {docs.history.state === "denied"
                  ? t("files.docs.denied", { file: "doc/history" })
                  : t("files.docs.missing", { file: "doc/history" })}
              </p>
            )}
          </>
        )}
      </>
    );
  }

  return (
    <section className="file-doc-shortcuts" aria-labelledby="file-doc-shortcuts-title">
      <h2 className="file-doc-shortcuts-title" id="file-doc-shortcuts-title" ref={heading} tabIndex={-1}>
        {t(cwd ? "files.docs.title" : "files.noneOpen")}
      </h2>
      {body}
    </section>
  );
}
