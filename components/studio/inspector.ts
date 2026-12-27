import { useEffect, useMemo, useState } from "react";
import { getContextIndicator, formatTokenCount } from "@/lib/context-usage";
import { accountWindows, cacheHitPercent, latestAnswerCredential, sessionUsageReport } from "@/lib/composer-usage";
import type { UsageReport } from "@/lib/hanse-resource-client";
import { extractTurnWrittenFiles } from "@/lib/turn-written-files";
import { safeChange } from "./changes";
import { toolLabel } from "./projection";
import { toolNonSuccess } from "@/lib/tool-outcome";
import type { AgentMessage, ToolResultMessage } from "@/lib/types";
import type { StudioFrame } from "@/native/studio/bridge";
import type { Agent } from "./session";
import type { useStudioCommands } from "./commands";

type Section = NonNullable<StudioFrame["inspector"]>[number];
type Row = Section["rows"][number];
type Colors = Pick<StudioFrame, "palette" | "accent">;

function readColors(root: HTMLElement): Colors {
  const style = getComputedStyle(root);
  const read = (name: string) => {
    const value = style.getPropertyValue(name).trim();
    if (/^#[\da-f]{6}$/i.test(value)) return value;
    const rgb = /^rgb\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)\s*\)$/i.exec(value);
    if (!rgb || rgb.slice(1).some(part => Number(part) > 255)) return;
    return "#" + rgb.slice(1).map(part => Number(part).toString(16).padStart(2, "0")).join("");
  };
  const canvas = read("--bg"), rail = read("--bg-panel"), field = read("--bg-raised"), raised = read("--bg-hover");
  const ink = read("--text"), muted = read("--text-muted"), alert = read("--danger"), accent = read("--accent");
  const palette = canvas && rail && field && raised && ink && muted
    ? { canvas, rail, field, raised, ink, muted, ...(alert ? { alert } : {}) } : null;
  return { ...(palette ? { palette } : {}), ...(accent ? { accent } : {}) };
}

export function useStudioColors() {
  const [colors, set] = useState<Colors>({});
  useEffect(() => {
    const root = document.documentElement;
    const read = () => {
      const current = readColors(root);
      set(previous => JSON.stringify(previous) === JSON.stringify(current) ? previous : current);
    };
    const observer = new MutationObserver(read);
    observer.observe(root, { attributeFilter: ["class", "style", "data-cuelo-look", "data-seed-color-mode", "data-omp-theme-mode"] });
    read();
    return () => observer.disconnect();
  }, []);
  return colors;
}

// Only the current turn's successful writes become previews. Keep raw tool
// arguments, result bodies, private reasoning and SDK account data out of Rune.
export function turnActivity(messages: readonly AgentMessage[], cwd: string | undefined, ko: boolean) {
  const log: Row[] = [];
  const files = new Set<string>();
  const results = new Map<string, ToolResultMessage>();
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user") break;
    if (message.role === "toolResult") {
      results.set(message.toolCallId, message);
      if (log.length < 4) log.push({ label: toolLabel(message.toolName, ko),
        value: toolNonSuccess(message) ? (ko ? "실패" : "Failed") : (ko ? "완료" : "Completed"), tool: "log" });
    } else if (message.role === "assistant" && files.size < 16 && Array.isArray(message.content)) {
      for (const item of extractTurnWrittenFiles(message.content, results, cwd)) {
        if (safeChange(cwd, item.filePath)) files.add(item.filePath);
        if (files.size === 16) break;
      }
    } else if (message.role === "bashExecution" && log.length < 4) {
      const value = message.cancelled ? (ko ? "취소" : "Cancelled") : message.exitCode !== undefined ? `exit ${message.exitCode}` : "";
      log.push({ label: ko ? "명령 실행" : "Command", value, tool: "log" });
    }
    if (log.length === 4 && files.size === 16) break;
  }
  return { log, files: [...files] };
}

export function useStudioInspector(state: Agent | null, catalog: ReturnType<typeof useStudioCommands>,
  activity: ReturnType<typeof turnActivity>, reports: readonly UsageReport[] | undefined, ko: boolean) {
  const { model, provider, preset, branch, branchCount, effort, hasModels } = catalog;
  const messages = state?.messages;
  const windows = useMemo(() => {
    const credential = messages ? latestAnswerCredential(messages, provider) : undefined;
    return accountWindows(sessionUsageReport(reports, provider, credential));
  }, [messages, provider, reports]);
  const inspector: Section[] = [];
  if (!state) return { inspector };
  const stats = state.sessionStats;
  const context = getContextIndicator(state.contextUsage ?? stats?.contextUsage);
  const cache = cacheHitPercent(stats?.tokens);
  const usage = context.readout ? { label: context.readout,
    ...(context.percent !== null ? { fraction: Math.max(0, Math.min(1, context.percent / 100)) } : {}) } : null;
  const choice = (label: string, value: string, tool: string): Row => ({ label, value, ...(catalog.all.some(item => item.id === tool && !item.disabled) ? { tool } : {}) });
  const settings = [
    choice(ko ? "모델" : "Model", model ? `${provider}/${model}` : (ko ? "모델 및 로그인" : "Models and sign-in"), hasModels ? "model" : "models"),
    choice(ko ? "Main 프리셋" : "Main preset", preset?.alias ?? (ko ? "선택" : "Choose"), "presets"),
    choice(ko ? "추론 강도" : "Reasoning", state.thinkingLevel === "auto" && state.effectiveThinkingLevel && state.effectiveThinkingLevel !== "auto"
      ? `${effort} · ${state.effectiveThinkingLevel}` : effort, "thinking"),
  ];
  if (state.data) settings.push(choice(ko ? "분기" : "Branch", branch ?? (branchCount ? `${branchCount}` : (ko ? "분기 없음" : "No branches")), branchCount ? "branches" : "branchTree"));
  inspector.push({ title: ko ? "대화 설정" : "Conversation", rows: settings });
  const usageRows: Row[] = [];
  if (usage) usageRows.push({ label: ko ? "문맥" : "Context", value: usage.label, tool: "sessionInfo" });
  if (stats?.tokens) usageRows.push({ label: ko ? "입력 / 출력" : "Input / output", value: `${formatTokenCount(stats.tokens.input)} / ${formatTokenCount(stats.tokens.output)}`, tool: "sessionInfo" });
  if (cache !== null) usageRows.push({ label: ko ? "캐시 적중률" : "Cache hit", value: `${cache.toFixed(1)}%`, tool: "sessionInfo" });
  if (!state.isNew && windows.fiveHour) usageRows.push({ label: ko ? "5시간 잔여량" : "5h remaining", value: `${windows.fiveHour.percent}%`, tool: "resource" });
  if (!state.isNew && windows.weekly) usageRows.push({ label: ko ? "주간 잔여량" : "Week remaining", value: `${windows.weekly.percent}%`, tool: "resource" });
  if (usageRows.length) inspector.push({ title: ko ? "사용량" : "Usage", rows: usageRows });
  const live: Row[] = [];
  if (state.agentPhase?.kind === "running_tools") {
    for (const tool of state.agentPhase.tools.slice(0, 3)) live.push({ label: toolLabel(tool.name, ko), value: ko ? "실행 중" : "Running", tool: "log" });
  } else if (state.bashRunning || state.agentPhase?.kind === "running_command") {
    live.push({ label: ko ? "명령 실행 중" : "Running command", tool: "log" });
  } else if (state.agentRunning) {
    live.push({ label: state.streamState.streamingMessage ? (ko ? "응답 작성 중" : "Writing reply") : (ko ? "모델 대기 중" : "Waiting for model"), tool: "log" });
  }
  const workers = state.subagents.filter(worker => worker.status === "running");
  if (workers.length) live.push({ label: ko ? "실행 중인 서브에이전트" : "Active subagents", value: String(workers.length), tool: "subagents" });
  if (live.length || activity.log.length) inspector.push({ title: ko ? "이번 턴 로그" : "Turn log", rows: [...live, ...activity.log] });
  return { inspector, mode: `${preset?.alias ? `${preset.alias} · ` : ""}${effort}`,
    ...(branchCount ? { branch: `${ko ? "분기" : "Branches"} ${branchCount}` } : {}), ...(usage ? { usage } : {}) };
}
