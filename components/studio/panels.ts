import { useEffect, useMemo, useState } from "react";
import { useTheme } from "@/hooks/useTheme";
import { useGraphiteTheme } from "@/hooks/useGraphiteTheme";
import { useI18n } from "@/hooks/useI18n";
import { getFileName } from "@/lib/file-paths";
import { formatTokenCount } from "@/lib/context-usage";
import { toolNonSuccess } from "@/lib/tool-outcome";
import { workbench } from "@/lib/native/workbench";
import type { SessionInfo, AgentMessage } from "@/lib/types";
import type { StudioFrame, StudioTool } from "@/native/studio/bridge";
import { rendererError, toolLabel } from "./projection";
import { readChange } from "./changes";
import type { Agent, SessionChannel } from "./session";

type Inspector = NonNullable<StudioFrame["inspector"]>;
type Row = Inspector[number]["rows"][number];
const PAGE_SIZE = 12;
const accepted = 1 << 27, reveal = 1 << 28, fetchDiff = 1 << 29, clear = 1 << 30;
const enum Event { Project = 1, Session, History, Files, Read, Loaded, Retry, Previous, Next, Back }
const enum View { Overview, Project, Session, History, Files, Loading, Document, Unavailable }

function ledger(messages: readonly AgentMessage[], page: number, ko: boolean) {
  const start = page * PAGE_SIZE;
  let count = 0;
  const rows: Row[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i];
    if (item.role !== "toolResult" && item.role !== "bashExecution") continue;
    if (count++ < start || rows.length === PAGE_SIZE) continue;
    if (item.role === "toolResult") {
      rows.push({ label: toolLabel(item.toolName, ko), value: toolNonSuccess(item) ? (ko ? "실패" : "Failed") : (ko ? "완료" : "Completed") });
    } else if (item.role === "bashExecution") {
      rows.push({ label: ko ? "명령 실행" : "Shell", value: item.cancelled ? (ko ? "취소" : "Cancelled") : item.exitCode !== undefined ? `exit ${item.exitCode}` : undefined });
    }
  }
  return { rows, pageCount: Math.ceil(count / PAGE_SIZE) };
}

function useAppearance() {
  const { t, supportedLocales, locale, setLocale } = useI18n();
  const { preference, setPreference } = useTheme();
  const { enabled, setEnabled } = useGraphiteTheme();
  return useMemo(() => {
    const choices: StudioTool[] = [];
    const handlers = new Map<string, () => void>();
    const add = (id: string, label: string, chosen: boolean, run: () => void) => {
      choices.push({ id, group: "settings", label, chosen });
      handlers.set(id, run);
    };
    for (const mode of ["light", "dark", "auto"] as const) {
      // The legacy button cycles modes; each picker row names an exact mode.
      add(`theme:${mode}`, t(`theme.${mode}`).split(" (", 1)[0], preference === mode, () => setPreference(mode));
    }
    add(`graphite:${Number(!enabled)}`, t("theme.graphite"), enabled, () => setEnabled(!enabled));
    for (const entry of supportedLocales) {
      add(`locale:${entry.id}`, entry.label, locale === entry.id, () => setLocale(entry.id as typeof locale));
    }
    choices.push({ id: "full:settings", group: "settings", label: locale === "ko" ? "모든 설정" : "All settings" });
    return { choices, handlers };
  }, [t, supportedLocales, locale, setLocale, preference, setPreference, enabled, setEnabled]);
}

interface Props {
  source: SessionChannel;
  active: string | null;
  session: SessionInfo | null;
  state: Agent | null;
  cwd: string | null;
  transitioning: boolean;
  files: string[];
  overview: Inspector;
  sessions: StudioFrame["sessions"];
  tools: StudioTool[];
  onTool: (id: string, entry?: string) => void;
  ko: boolean;
}

interface Position {
  cursor: number;
  files: string[];
  revision: number;
  scope: object;
  focus?: object;
  request?: { cwd: string; path: string };
  pages?: string[];
}

/** Rust owns navigation, paging, reader admission and fetch lifecycle. Keep
 * the cursor and its request together across unrelated stream updates. */
export function useStudioPanels({ source, active, session, state, cwd, transitioning, files, overview, sessions, tools, onTool, ko }: Props) {
  const appearance = useAppearance();
  const scope = useMemo(() => ({ source, active, cwd, transitioning }), [source, active, cwd, transitioning]);
  const [stored, set] = useState<Position>(() => ({ scope, cursor: 0, files, revision: 0 }));
  let position = stored;
  const changed = files.length !== stored.files.length || files.some((file, i) => file !== stored.files[i]);
  if (scope !== stored.scope || changed) {
    const reset = scope !== stored.scope || (stored.cursor & 15) >= View.Loading;
    position = { scope, files, revision: stored.revision + 1, cursor: reset ? 0 : stored.cursor };
    set(position);
  }
  const { cursor, revision, request } = position;
  const view = cursor & 15, slot = cursor >> 4 & 15, page = cursor >> 8;
  const messages = state?.messages;
  const history = useMemo(() => view === View.History && messages ? ledger(messages, page, ko) : null, [messages, view, page, ko]);
  const pageCount = history?.pageCount ?? position.pages?.length ?? 0;
  if (history && page > 0 && page >= pageCount) {
    // The SDK may compact the transcript while a history page is visible.
    set({ ...position, cursor: workbench().studio_panel(cursor, Event.History, 0, pageCount, files.length, true, true) & 0xffffff });
  }
  const connected = !!state && !!active && !transitioning;
  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const delivered = (pages: string[]) => {
      if (controller.signal.aborted) return;
      set(current => {
        if (current.request !== request) return current;
        const next = workbench().studio_panel(current.cursor, Event.Loaded, 0, pages.length, current.files.length, true, true);
        if (!(next & accepted)) return current;
        return { ...current, request: undefined, cursor: next & 0xffffff, pages };
      });
    };
    void readChange(request.cwd, request.path, controller.signal).then(delivered, () => delivered([]));
    return () => controller.abort();
  }, [request]);

  const fileId = (i: number) => `change:${revision}:${i}`;
  const fullFile = view === View.Document && connected ? `full:file:${revision}:${slot}` : undefined;
  const actions = useMemo(() => {
    const extra: StudioTool[] = [];
    const commands = new Map<string, [Event, number]>();
    const add = (id: string, event: Event, label?: string, index = 0) => {
      commands.set(id, [event, index]);
      if (label) extra.push({ id, label });
    };
    add("projects", Event.Project);
    add("sessionInfo", Event.Session);
    add("log", Event.History);
    add("preview", Event.Files);
    if (connected && (view === View.Files || view === View.Overview)) {
      position.files.forEach((path, i) => add(`change:${revision}:${i}`, Event.Read, getFileName(path), i));
    }
    if (view !== View.Overview) {
      add("panel:back", Event.Back, ko ? "이전 정보" : "Back to overview");
      if (view === View.Unavailable) add("panel:retry", Event.Retry, ko ? "다시 불러오기" : "Try again");
      if (page > 0) add("panel:previous", Event.Previous, ko ? "이전 페이지" : "Previous page");
      if (page + 1 < pageCount) add("panel:next", Event.Next, ko ? "다음 페이지" : "Next page");
    }
    extra.push({ id: "full:projects", label: ko ? "프로젝트 관리" : "Manage projects" });
    if (connected && session) extra.push({ id: "full:sessionInfo", label: ko ? "세션 상세 정보" : "Full session details" });
    if (fullFile) extra.push({ id: fullFile, label: ko ? "파일 도구에서 열기" : "Open in file tools" });
    return { all: tools.concat(appearance.choices, extra), commands };
  }, [appearance, connected, fullFile, ko, page, pageCount, position.files, revision, session, tools, view]);

  const activate = (id: string) => {
    if (id === "settings") return true; // Rust opens the group; a parent is not an SDK action.
    if (fullFile && id === fullFile) {
      onTool("openFile", position.files[slot]);
      return true;
    }
    const apply = appearance.handlers.get(id);
    if (apply) { if (!transitioning) apply(); return true; }
    if (id === "full:settings" || id === "full:projects" || id === "full:sessionInfo") {
      if (!transitioning && actions.all.some(item => item.id === id)) onTool(id.slice(5));
      return true;
    }
    const command = actions.commands.get(id);
    if (!command) return false;
    if (transitioning || (!connected && command[0] !== Event.Project && command[0] !== Event.Back)) return true;
    set(current => {
      const next = workbench().studio_panel(current.cursor, command[0], command[1], pageCount, current.files.length, connected, current === position);
      if (!(next & accepted)) return current;
      const path = current.files[next >> 4 & 15];
      return { ...current, cursor: next & 0xffffff, focus: next & reveal ? {} : current.focus,
        request: next & fetchDiff && path && cwd ? { path, cwd } : undefined,
        pages: next & clear ? undefined : current.pages };
    });
    return true;
  };

  const rows: Row[] = [];
  const title = ko ? "작업 정보" : "Inspector";
  const section: Inspector[number] = { title, rows };
  if (view === View.Overview) {
    if (connected && files.length) overview = [...overview, { title: ko ? "미리보기" : "Preview",
      rows: files.slice(0, 4).map((path, i) => ({ label: getFileName(path), tool: fileId(i) })) }];
  } else {
    rows.push({ label: view >= View.Loading ? (ko ? "변경 파일 목록" : "Back to changes") : title, tool: "panel:back" });
    if (view === View.Project || view === View.Session) {
      const row = sessions.find(item => item.key === active);
      const project = row?.project || (cwd && getFileName(cwd));
      section.title = view === View.Project ? (ko ? "프로젝트" : "Project") : (ko ? "세션 정보" : "Session info");
      if (project) rows.push({ label: ko ? "프로젝트" : "Project", value: rendererError(project) });
      if (view === View.Project) {
        const count = row ? sessions.filter(item => item.projectKey === row.projectKey).length : sessions.length;
        rows.push({ label: ko ? "표시된 대화" : "Listed conversations", value: String(count) });
        if (session?.worktreeBranch) rows.push({ label: ko ? "작업 브랜치" : "Branch", value: rendererError(session.worktreeBranch) });
        rows.push({ label: ko ? "프로젝트 관리" : "Manage projects", tool: "full:projects" });
      } else {
        const stats = state?.sessionStats;
        if (stats && stats.sessionId === state?.activeSessionId) {
          rows.push({ label: ko ? "질문 / 답변" : "Questions / answers", value: `${stats.userMessages} / ${stats.assistantMessages}` },
            { label: ko ? "도구 호출" : "Tool calls", value: String(stats.toolCalls), tool: "log" },
            { label: ko ? "입력 / 출력" : "Input / output", value: `${formatTokenCount(stats.tokens.input)} / ${formatTokenCount(stats.tokens.output)}` },
            { label: ko ? "캐시 읽기 / 쓰기" : "Cache read / write", value: `${formatTokenCount(stats.tokens.cacheRead)} / ${formatTokenCount(stats.tokens.cacheWrite)}` });
        } else rows.push({ label: ko ? "메시지" : "Messages", value: String(messages?.length ?? 0) });
        if (session) rows.push({ label: ko ? "세션 상세 정보" : "Full session details", tool: "full:sessionInfo" });
      }
    } else if (view === View.History) {
      section.title = ko ? "도구 호출 기록" : "Tool history";
      rows.push({ label: ko ? "전체 실행 로그" : "Full process log", tool: "process" });
      if (history?.rows.length) rows.push(...history.rows);
      else rows.push({ label: ko ? "완료된 호출이 없습니다." : "No completed calls." });
    } else if (view === View.Files) {
      section.title = ko ? "이번 턴 변경 파일" : "Changes this turn";
      rows.push({ label: ko ? "전체 파일 및 변경 내용" : "All files and changes", tool: "files" });
      if (!files.length) rows.push({ label: ko ? "미리 볼 수 있는 변경 파일이 없습니다." : "No changes available for preview." });
      files.forEach((path, i) => rows.push({ label: getFileName(path), tool: fileId(i) }));
    } else {
      section.title = getFileName(files[slot]);
      if (view === View.Loading) rows.push({ label: ko ? "변경 내용 불러오는 중" : "Loading changes" });
      else if (view === View.Unavailable) rows.push({ label: ko ? "미리 볼 수 없는 변경 내용입니다." : "Preview unavailable.", tool: "panel:retry" });
      else if (position.pages?.[page]) section.block = { kind: "diff", text: position.pages[page] };
      if (fullFile) rows.push({ label: ko ? "파일 도구에서 열기" : "Open in file tools", tool: fullFile });
      rows.push({ label: ko ? "전체 파일 및 변경 내용" : "All files and changes", tool: "files" });
    }
    if (pageCount > 1) {
      rows.push({ label: `${page + 1} / ${pageCount}` });
      if (page) rows.push({ label: ko ? "이전 페이지" : "Previous page", tool: "panel:previous" });
      if (page + 1 < pageCount) rows.push({ label: ko ? "다음 페이지" : "Next page", tool: "panel:next" });
    }
  }
  return { inspector: view === View.Overview ? overview : [section], tools: actions.all, focus: position.focus, activate };
}
