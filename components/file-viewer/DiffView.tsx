"use client";

import { useMemo } from "react";
import { useI18n } from "@/hooks/useI18n";
import { parseInlinePatch } from "@/lib/patch";
import { FILE_CODE_STYLE, FILE_LINE_NUMBER_STYLE } from "./SourceView";

export function DiffView({ patch }: { patch: string }) {
  const { t } = useI18n();
  const files = useMemo(() => parseInlinePatch(patch), [patch]);
  if (!files.some((file) => file.rows.some((row) => row.type === "added" || row.type === "removed"))) {
    return (
      <div style={{ padding: "12px 16px", fontSize: 12, color: "var(--text-dim)", fontFamily: "var(--font-mono)" }}>
        {t("i18n.noChanges")}
      </div>
    );
  }

  return (
    <div
      className="file-diff-view"
      style={{ width: "max-content", minWidth: "100%", whiteSpace: "pre", ...FILE_CODE_STYLE }}
    >
      {files.map((file) => file.rows.map((line, index) => {
        if (line.type === "hunk") {
          return (
            <div
              key={index}
              style={{ padding: "2px 16px", color: "var(--text-muted)", background: "var(--bg-panel)", fontSize: 12 }}
            >
              {line.text}
            </div>
          );
        }

        const added = line.type === "added";
        const removed = line.type === "removed";
        const color = added ? "var(--success)" : removed ? "var(--danger)" : "var(--text-dim)";
        const background = line.type === "context" ? "transparent" : `color-mix(in srgb, ${color} 16%, var(--bg))`;
        return (
          <div key={index} className="file-diff-line" style={{ display: "flex", background }}>
            <span style={FILE_LINE_NUMBER_STYLE}>{line.lineNo}</span>
            <span style={{ padding: "0 6px", color, userSelect: "none", flexShrink: 0, fontWeight: 600 }}>
              {added ? "+" : removed ? "-" : " "}
            </span>
            <span className="file-diff-line-content" style={{ flexShrink: 0, paddingRight: 8, color: "var(--text)" }}>
              {line.text}
            </span>
          </div>
        );
      }))}
    </div>
  );
}
