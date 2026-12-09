"use client";

import { useI18n } from "@/hooks/useI18n";
import { getFileName, getRelativeFilePath } from "@/lib/file-paths";
import { PanelHeader, type PanelHeaderAction, type PanelHeaderViewSwitch } from "../workspace/PanelHeader";
import { getFileApiUrl } from "./file-api";
import type { DisplayMode } from "./types";

export function MentionIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
    </svg>
  );
}

export const DOWNLOAD_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
    <polyline points="7 10 12 15 17 10" />
    <line x1="12" y1="15" x2="12" y2="3" />
  </svg>
);

export const WRAP_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 6h18" />
    <path d="M3 12h15a3 3 0 1 1 0 6h-4" />
    <path d="m16 16-2 2 2 2" />
    <path d="M3 18h7" />
  </svg>
);

export const PICK_ICON = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 4h6M4 4v6M20 4h-6M20 4v6M4 20h6M4 20v-6" />
    <path d="m13 13 7 3-3 1-1 3z" />
  </svg>
);

/**
 * 파일 보기 머리줄. 제목은 파일 이름, 부제는 그 파일이 든 폴더(앞쪽부터 줄임)이고, 언어·크기 같은 정보는
 * 제목 툴팁으로 간다. 실시간 반영 여부는 점 하나와 화면에 보이지 않는 문장으로 알린다.
 */
export function FileHeader({
  filePath,
  cwd,
  sourceSessionId,
  meta,
  watching,
  viewSwitch,
  actions = [],
  downloadable = true,
}: {
  filePath: string;
  cwd?: string;
  sourceSessionId?: string | null;
  meta: string;
  /** null이면 감시 대상이 아니라(삭제된 파일의 diff) 점을 그리지 않는다. */
  watching: boolean | null;
  viewSwitch?: PanelHeaderViewSwitch<DisplayMode>;
  actions?: readonly PanelHeaderAction[];
  downloadable?: boolean;
}) {
  const { t } = useI18n();
  const name = getFileName(filePath);
  const relative = getRelativeFilePath(filePath, cwd);
  const parent = relative.endsWith(name) ? relative.slice(0, relative.length - name.length).replace(/[\\/]+$/, "") : "";
  const liveLabel = watching ? t("panel.liveSync") : t("i18n.notWatching");
  return (
    <PanelHeader
      title={name}
      titleTooltip={`${relative}\n${meta}`}
      titleAdornment={watching === null ? undefined : (
        <span className="panel-header-live" role="img" aria-label={liveLabel} data-live={watching ? "true" : "false"} title={liveLabel} />
      )}
      subtitle={parent || undefined}
      subtitleKind="path"
      viewSwitch={viewSwitch}
      actions={downloadable
        ? [
          ...actions,
          {
            id: "download",
            label: t("i18n.downloadFile"),
            icon: DOWNLOAD_ICON,
            href: getFileApiUrl(filePath, "download", sourceSessionId),
            download: name,
          },
        ]
        : actions}
    />
  );
}
