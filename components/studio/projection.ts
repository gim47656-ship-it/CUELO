import type { StudioFrame, StudioMessage, StudioSession, StudioTool } from "@/native/studio/bridge";
import type { AgentMessage, ExtensionAskDialogQuestion, SessionInfo, ToolResultMessage } from "@/lib/types";
import { isBackgroundLaunch, toolNonSuccess } from "@/lib/tool-outcome";
import type { useI18n } from "@/hooks/useI18n";
import { attachReplyTranslations } from "@/lib/reply-translation";
import { getDocumentPromptDisplayText, parseDocumentPrompt } from "@/lib/document-attachments";
import { getFileName } from "@/lib/file-paths";
import { formatTokenCount } from "@/lib/context-usage";
import type { SessionStatsInfo } from "@/lib/omp-types";
import { sessionTokenCounts } from "@/lib/session-statistics";
import { normalizeProjectKey } from "@/lib/project-ordering";
import type { ProjectRegistryEntry } from "@/lib/project-registry";
import { getAssistantErrorMessage } from "@/lib/message-display";
import { conversationItemText } from "@/lib/chat-search";
import { redactSecrets } from "@/lib/redact-secrets.mjs";
import { stripSuperModeHeader } from "@/lib/harness-contracts/super-mode";
import { ABRUPT_RESUME_MESSAGE, INTERRUPT_RESUME_MESSAGE, isHarnessResumeNotice } from "@/lib/harness-notices";
import { requestPreview } from "@/lib/request-preview";
import { renderTranscript } from "@/lib/transcript-plan";
import { getViewLabels } from "../app-shell/view-labels";
import type { Agent } from "./session";
import { formFields, safeString } from "./form";

export function rendererError(text: string) {
  return redactSecrets(text.replace(/https?:\/\/[^\s/?]*@[^\s]+|https?:\/\/\S+\?\S+|\b(?:password|cookie|x-api-key)\s*[:=]\s*\S+/gi, "[redacted]"));
}

export function toolLabel(name: string | undefined, ko: boolean) {
  return name && /^[\w.-]{1,48}$/.test(name) && rendererError(name) === name
    && !/^(?:sk-|gh[pousr]_|github_pat_|AKIA|xox[abp]-)/i.test(name) ? name : ko ? "도구" : "Tool";
}

/** A job launch is a historical event, not proof it still runs or finished. */
export function toolRow(message: ToolResultMessage, ko: boolean) {
  const { toolName, details } = message;
  const pending = isBackgroundLaunch(toolName, details)
    || (!!details && typeof details === "object" && "stage" in details && details.stage === "pending");
  const value = toolNonSuccess(message) ? (ko ? "실패" : "Failed")
    : pending ? (ko ? "백그라운드로 전환" : "Backgrounded") : (ko ? "완료" : "Completed");
  return { label: toolLabel(toolName, ko), value };
}

export function sessionUsageRows(stats: SessionStatsInfo, ko: boolean, detail: boolean) {
  const rows: NonNullable<StudioFrame["inspector"]>[number]["rows"] = [];
  const tokens = sessionTokenCounts(stats);
  const tool = detail ? undefined : "sessionInfo";
  if (tokens) {
    rows.push({ label: ko ? "입력 / 출력" : "Input / output", value: `${formatTokenCount(tokens.input)} / ${formatTokenCount(tokens.output)}`, tool });
    if (detail) rows.push({ label: ko ? "캐시 읽기 / 쓰기" : "Cache read / write", value: `${formatTokenCount(tokens.cacheRead)} / ${formatTokenCount(tokens.cacheWrite)}` });
  }
  if (stats.tokensMissingCalls) rows.push({ label: ko ? "토큰 수 미기록" : "Token counts not recorded", value: String(stats.tokensMissingCalls), tool });
  return rows;
}

export function queuedLabel(text: string) {
  const prompt = parseDocumentPrompt(text);
  const message = requestPreview(prompt?.message ?? text);
  if (!prompt) return message;
  const files = prompt.documents.map(doc => getFileName(doc.name)).join(", ");
  return `${message ? `${message}\n\n` : ""}Attached: ${files}`;
}

export const sessionKey = (id: string) => `session:${id}`;
export function sessionTitle(row: SessionInfo) {
  const text = row.name?.trim() || requestPreview(row.firstMessage ?? "").trim().slice(0, 120).replace(/[\uD800-\uDBFF]$/, "");
  return text.replace(/\s+/g, " ") || row.id.slice(0, 12);
}

export function sessionRows(rows: SessionInfo[], activity: {
  runningSessionIds: ReadonlySet<string>; waitingSessionIds: ReadonlySet<string>;
  unreadSessionIds: ReadonlySet<string>; pinnedSessionIds: ReadonlySet<string>;
}, projects: ReadonlyMap<string, ProjectRegistryEntry>): StudioSession[] {
  return rows.map(row => ({
    key: sessionKey(row.id), title: sessionTitle(row),
    projectKey: normalizeProjectKey(row.projectRoot ?? row.cwd),
    project: projects.get(normalizeProjectKey(row.projectRoot ?? row.cwd))?.alias || getFileName(row.projectRoot ?? row.cwd) || row.cwd,
    time: row.modified.slice(0, 10), running: activity.runningSessionIds.has(row.id),
    waiting: activity.waitingSessionIds.has(row.id), pinned: activity.pinnedSessionIds.has(row.id),
    unread: activity.unreadSessionIds.has(row.id),
  }));
}

// Keep the same visible turns as the DOM transcript. SDK objects, tool
// arguments, credentials and attachment data never enter the renderer.
export function conversation(raw: AgentMessage[], entryIds: string[], busy: boolean, streaming: boolean, hideThinking: boolean, ko: boolean) {
  const messages = attachReplyTranslations(raw);
  const { main, process } = renderTranscript(messages, { sessionBusy: busy, isStreaming: streaming, hideThinking });
  const rows: StudioMessage[] = [];
  const details = new Map<string, string>();
  const translated = new Set<number>();
  for (const item of main) {
    const msg = messages[item.idx];
    if (!msg || (msg.role === "custom" && msg.display === false) || msg.role === "toolResult") continue;
    const entry = entryIds[item.idx];
    const id = `${entry || `pending:${item.idx}`}:${item.kind === "answer" ? item.runIndex : 0}`;
    if (entry) details.set(id, entry);
    const role = msg.role === "user" || msg.role === "assistant" ? msg.role : "system";
    let text = conversationItemText(item, messages);
    if (msg.role === "user" && isHarnessResumeNotice(msg.content)) {
      // Only fold the stock restart instructions. Keep failures and deployment receipts visible.
      const restart = text === INTERRUPT_RESUME_MESSAGE || text === ABRUPT_RESUME_MESSAGE;
      const foldPreview = restart ? (ko ? "서버 재시작 후 작업 자동 재개" : "Automatic resume after server restart") : undefined;
      rows.push({ id, role: "system", text, foldPreview });
      continue;
    }
    let questionPreview: string | undefined;
    if (msg.role === "user") {
      const request = requestPreview(text).trim();
      text = stripSuperModeHeader(getDocumentPromptDisplayText(text)).text;
      if (request && request !== text) questionPreview = request.slice(0, 140).replace(/[\uD800-\uDBFF]$/, "");
    }
    if (msg.role === "assistant" && msg.replyTranslation?.kind === "translated") {
      if (translated.has(item.idx)) continue;
      translated.add(item.idx);
      text = msg.replyTranslation.text;
    }
    const blocks = item.kind === "answer" ? item.blocks : "content" in msg ? msg.content : undefined;
    const images = Array.isArray(blocks) ? blocks.filter(block => block.type === "image").length : 0;
    if (images) text += `${text ? "\n" : ""}${ko ? `이미지 ${images}개` : `Images: ${images}`}`;
    const error = msg.role === "assistant" ? getAssistantErrorMessage(msg, { hideThinking }) : null;
    if (text) rows.push({ id, role, text, ...(questionPreview ? { questionPreview } : {}),
      ...(entry && (images || translated.has(item.idx)) ? { detail: id } : {}) });
    if (error) rows.push({ id: `${id}:error`, role: "error", text: rendererError(error), ...(entry ? { detail: id } : {}) });
  }
  return { rows, details, hasProcess: process.length > 0 };
}

export function liveRows(state: Agent, ko: boolean): StudioMessage[] {
  const tail: StudioMessage[] = [];
  const live = state.streamState.streamingMessage;
  if (state.streamState.isStreaming && live?.role === "assistant" && Array.isArray(live.content)) {
    const text = live.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
    if (text) tail.push({ id: "live:assistant", role: "assistant", text, live: true });
  }
  if (state.agentPhase?.kind === "running_tools") {
    const names = [...new Set(state.agentPhase.tools.map(tool => toolLabel(tool.name, ko)))];
    if (names.length) tail.push({ id: "live:tools", role: "tool", text: names.join(", "), live: true, detail: "process" });
  } else if (state.pendingBash) {
    tail.push({ id: "live:bash", role: "tool", text: ko ? "명령 실행 중" : "Running command", live: true, detail: "process" });
  }
  return tail;
}

// Only the fields displayed by the Rune question may cross into the renderer.
// SDK IDs are data (not object keys or element selectors). Reject ambiguous
// IDs and malformed labels rather than changing any option's index.
function askRows(rows: ExtensionAskDialogQuestion[]) {
  if (!Array.isArray(rows) || !rows.length) return;
  const seen = new Set<string>();
  const questions: ExtensionAskDialogQuestion[] = [];
  for (const row of rows) {
    if (!row || !safeString(row.id) || !row.id.trim() || seen.has(row.id)
      || !safeString(row.question) || !Array.isArray(row.options)
      || (row.header !== undefined && !safeString(row.header))
      || (row.multi !== undefined && typeof row.multi !== "boolean")) return;
    seen.add(row.id);
    const options: ExtensionAskDialogQuestion["options"] = [];
    for (const option of row.options) {
      if (!option || !safeString(option.label) || !option.label.trim()
        || (option.description !== undefined && !safeString(option.description))
        || (option.preview !== undefined && !safeString(option.preview))) return;
      options.push({ label: option.label,
        ...(typeof option.description === "string" ? { description: option.description } : {}),
        ...(typeof option.preview === "string" ? { preview: option.preview } : {}) });
    }
    const recommended = row.recommended;
    questions.push({ id: row.id, question: row.question, options, multi: !!row.multi,
      ...(typeof row.header === "string" ? { header: row.header } : {}),
      ...(recommended !== undefined && Number.isSafeInteger(recommended) && options[recommended] ? { recommended } : {}) });
  }
  return questions;
}

export function pendingQuestion(request: NonNullable<Agent["extensionDialog"]>, t: ReturnType<typeof useI18n>["t"], ko: boolean): StudioFrame["question"] {
  if (request.closed || !safeString(request.id) || !request.id.trim()) return null;
  const id = request.id;
  const review = { id: "review", label: ko ? "요청 자세히 보기" : "Review request", local: true };
  // A truncated SDK label may contain an unpaired surrogate. Keep its raw
  // request in the specialist dialog, never in the serialized renderer frame.
  if (("title" in request && !safeString(request.title)) || (request.method === "confirm" && !safeString(request.message))) {
    return { id, title: t("chat.agentQuestion"), text: "", choices: [review] };
  }
  const title = "title" in request ? request.title : t("chat.agentQuestion");
  const cancel = { id: "cancel", label: t("chat.cancel") };
  if (request.method === "form" && !request.background) {
    const questions = formFields(request.form);
    if (questions) {
      const timeout = request.timeout ?? 0;
      const timed = Number.isFinite(timeout) && timeout > 0;
      return { id, title, choices: [cancel], escapeCancels: false, ask: { form: true, timed, questions },
        text: timed ? t("chat.askFormAutoSubmitHint", { seconds: Math.round(timeout / 1000) }) : t("chat.agentFormHint") };
    }
  }
  if (request.method === "ask") {
    const questions = askRows(request.questions);
    if (!questions) return { id, title, text: ko ? "질문 형식을 확인할 수 없습니다." : "Invalid question format.", escapeCancels: true, choices: [cancel] };
    const timeout = request.timeout ?? 0;
    const timed = Number.isFinite(timeout) && timeout > 0;
    return { id, title, text: timed ? t("chat.askAutoSelectHint", { seconds: Math.round(timeout / 1000) }) : "",
      ask: { questions, timed }, escapeCancels: true, choices: [cancel, { id: "chat", label: t("chat.chatAboutThis") }] };
  }
  if (request.method === "input" || request.method === "editor") {
    const multiline = request.method === "editor";
    if (multiline && request.prefill !== undefined && !safeString(request.prefill)) return null;
    return { id, title, text: "", escapeCancels: true, choices: [cancel],
      input: { placeholder: !multiline && safeString(request.placeholder) ? request.placeholder : title,
        ...(multiline && typeof request.prefill === "string" ? { prefill: request.prefill } : {}),
        multiline, allowEmpty: true, enterSubmits: true, submit: t("chat.submit") } };
  }
  if (request.method === "select") {
    if (!Array.isArray(request.options) || !request.options.every(label => safeString(label) && label.trim())) return null;
    if (request.optionDetails !== undefined && (!Array.isArray(request.optionDetails)
      || request.optionDetails.some(detail => detail?.description !== undefined && !safeString(detail.description)))) return null;
    if (!request.optionDetails?.some(detail => detail?.description)) {
      return { id, title, text: "", escapeCancels: true, choices: [
        ...request.options.map((label, index) => ({ id: `option:${index}`, label })), cancel,
      ] };
    }
  }
  // Approval, detailed select, form and plan controls live in ExtensionDialog.
  return { id, title, text: request.method === "confirm" ? request.message : "", choices: [review] };
}

export function tools(locale: string, active: boolean, hasQueue: boolean, hasProcess: boolean, blocked: boolean, canPick: boolean): StudioTool[] {
  const ko = locale === "ko";
  const labels = getViewLabels(locale);
  return [
    { id: "workspace", label: ko ? "작업 도구" : "Workspace", place: "toolbar" },
    { id: "settings", label: ko ? "설정" : "Settings", place: "toolbar" },
    { id: "projects", label: ko ? "프로젝트" : "Projects", place: "sidebar" },
    { id: "transcriptSearch", label: ko ? "대화 내용 검색" : "Search conversations", shortcut: "Ctrl+Shift+F" },
    { id: "models", label: ko ? "모델과 로그인" : "Models and sign-in", place: canPick ? "menu" : "composer" },
    ...(canPick ? [{ id: "pickModel", label: ko ? "모델 상세 목록" : "Full model picker", disabled: blocked }] : []),
    ...(active ? [{ id: "attach", label: ko ? "첨부" : "Attach", place: "composer" as const, disabled: blocked }] : []),
    ...(hasQueue ? [{ id: "queue", label: ko ? "대기 메시지 관리" : "Manage queued messages" }] : []),
    { id: "files", label: labels.files },
    { id: "preview", label: ko ? "파일 미리보기" : "File preview", place: "inspector", disabled: !active },
    { id: "log", label: ko ? "로그" : "Log", place: "inspector", disabled: !active },
    { id: "process", label: labels.process, ...(hasProcess ? { hint: ko ? "도구 호출 기록" : "Tool history" } : {}) },
    { id: "branchTree", label: ko ? "분기 트리" : "Branch tree", disabled: !active || blocked },
    { id: "sessionInfo", label: ko ? "세션 정보" : "Session info", disabled: !active },
    { id: "unanswered", label: ko ? "미답변 질문" : "Unanswered questions", place: "inspector" },
    { id: "resource", label: labels.resource, shortcut: "Ctrl+U" },
    { id: "sidechat", label: labels.sidechat },
    { id: "efficiency", label: labels.efficiency },
    { id: "plugins", label: labels.plugins },
    { id: "memory", label: labels.memory },
    { id: "subagents", label: labels.subagents },
    { id: "messages", label: ko ? "대화 원문과 첨부 파일" : "Full transcript and attachments", disabled: !active },
    { id: "translator", label: ko ? "통역" : "Interpreter" },
    { id: "security", label: ko ? "보안점검" : "Security" },
    { id: "upkeep", label: ko ? "보수" : "Maintenance" },
  ];
}
