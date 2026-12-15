import { useContext, useState, useId } from "react";
import SyntaxHighlighter from "react-syntax-highlighter/dist/esm/prism-async";
import vs from "react-syntax-highlighter/dist/esm/styles/prism/vs";
import vscDarkPlus from "react-syntax-highlighter/dist/esm/styles/prism/vsc-dark-plus";
import { useI18n } from "@/hooks/useI18n";
import { useTheme } from "@/hooks/useTheme";
import { useNow } from "@/hooks/useNow";
import { toolProgressKey, useToolProgress } from "@/hooks/useToolProgress";
import { Badge } from "@seed-design/react";
import { ToolCallFocusContext } from "../tool-call-reveal";
import { readExitCode } from "@/lib/tool-exit-code";
import { toolNonSuccess, type ToolNonSuccess } from "@/lib/tool-outcome";
import { getTodoPhases, type TodoPhase } from "@/lib/todo-state";
import { TodoChecklistRow } from "../TodoChecklistRow";
import { normalizeCustomPanelLines, parseAnsiLine, stripAnsi } from "@/lib/ansi";
import type { ToolResultMessage, ToolCallContent } from "@/lib/types";
import { summarizeAskCall, type AskTranscriptSummary } from "@/lib/ask-form/transcript";
import { ToolBlockIcon } from "./ToolIcon";
import { PairedDiffResult, PairedResult, getResultDiff } from "./ToolResult";

type ToolRunState = "running" | "done" | ToolNonSuccess;

/** 실행 중 단어를 늦게 띄우는 시간. 바로 끝나는 호출이 깜빡이지 않게 한다. */
const RUNNING_WORD_DELAY_MS = 400;

export function ToolCallBlock({ block, result, duration, runStartedAt, sessionId }: { block: ToolCallContent; result?: ToolResultMessage; duration?: number; runStartedAt?: number; sessionId?: string }) {
  const { t } = useI18n();
  const bodyId = useId();
  // 결과가 없을 때 경과를 셀 기준. 생성 종료 시각이 없으면 이 줄이 처음 그려진 때로 대신한다.
  const [mountedAt] = useState(() => Date.now());
  const [toggled, setToggled] = useState<boolean | null>(null);
  // 작업 과정 패널이 이 실행을 찾아오면(채팅의 작업 흐름에서 이동) 출력을 펼치고 잠시 강조한다.
  const focus = useContext(ToolCallFocusContext);
  const focusNonce = focus?.toolCallId === block.toolCallId ? focus.nonce : null;
  const [openedForNonce, setOpenedForNonce] = useState<number | null>(null);
  if (focusNonce !== null && focusNonce !== openedForNonce) {
    // 패널이 이 실행을 찾아왔다: 요청마다 한 번 출력을 펼친다. 그 뒤에는 사용자가 다시 접을 수 있다.
    setOpenedForNonce(focusNonce);
    setToggled(true);
  }
  // 실행 중 도구가 알린 최근 진행 한 줄. 이 화면의 세션 것만 읽고, 결과가 오면 읽지 않으므로 결과가 진행을 대신한다.
  const progress = useToolProgress(result ? null : toolProgressKey(sessionId, block.toolCallId));
  const normalizedToolName = block.toolName.toLowerCase();
  const inputStr = JSON.stringify(block.input, null, 2);
  const isTodoTool = normalizedToolName === "todo" || normalizedToolName.endsWith(".todo") || normalizedToolName.endsWith("_todo");
  const isBashTool = normalizedToolName === "bash" || normalizedToolName.startsWith("bash ") || normalizedToolName.endsWith(".bash") || normalizedToolName.endsWith("_bash");
  const nonSuccess = toolNonSuccess(result);
  const resultDiff = result && !nonSuccess ? getResultDiff(result) : null;
  const todoPhases = isTodoTool && !nonSuccess ? getTodoPhases(block, result) : null;
  const diffStats = resultDiff
    ? resultDiff.text.split(/\r?\n/).reduce(
        (stats, line) => {
          if (line.startsWith("+") && !line.startsWith("+++")) stats.added += 1;
          if (line.startsWith("-") && !line.startsWith("---")) stats.removed += 1;
          return stats;
        },
        { added: 0, removed: 0 },
      )
    : null;

  const resultText = result
    ? result.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text).join("\n")
    : null;
  const resultIsEmpty = resultText === null ? false : (resultText.trim() === "(no output)" || resultText.trim() === "");
  const exitCode = result ? readExitCode(result) : null;
  const state: ToolRunState = !result
    ? "running"
    : nonSuccess ?? (exitCode !== null && exitCode !== 0 ? "failed" : "done");
  const isError = state === "failed";
  const showOutcome = isError || state === "refused" || state === "scriptError";
  const expanded = toggled ?? showOutcome;

  if (isTodoTool && todoPhases) {
    return <TodoChecklistPreview phases={todoPhases} />;
  }

  const command = isBashTool && typeof block.input.command === "string" ? block.input.command : "";
  const askSummary = summarizeAskCall(block.toolName, block.input, result?.details);
  // New-style ask: the answers read as question and answer; without them the generic card shows the raw result.
  const askRows = askSummary !== null && askSummary.rows.length > 0 ? askSummary : null;
  const hasStructuredPreview = Boolean(todoPhases || resultDiff || askRows);
  const target = isBashTool ? (command.split(/\r?\n/, 1)[0] ?? "") : (askSummary?.target ?? getStructuredToolPreview(block, todoPhases));
  // 공백 없는 경로 모양이면 앞쪽을 줄여 파일명을 남긴다. 명령과 설명 문장은 뒤쪽을 줄인다.
  const targetIsPath = !isBashTool && /^\S+$/.test(target) && /[\\/]/.test(target);
  const diffStatsLabel = diffStats ? t("toolRun.diffStats", { added: diffStats.added, removed: diffStats.removed }) : "";

  return (
    <div
      className={`tool-call-card ${isError ? "is-error" : state === "running" ? "is-running" : state === "done" ? "is-done" : ""}${isBashTool ? " is-shell" : ""}${focusNonce !== null ? " is-reveal-target" : ""}`}
      data-tool-state={state}
      data-tool-call-id={block.toolCallId}
      aria-busy={state === "running" ? true : undefined}
      style={{ overflow: "hidden", fontSize: 12 }}
    >
      <button
        type="button"
        className="tool-call-header"
        onClick={() => setToggled(!expanded)}
        aria-expanded={expanded}
        // 접힌 줄은 본문을 그리지 않으므로(긴 기록의 비용) 펼쳤을 때만 본문을 가리킨다.
        aria-controls={expanded ? bodyId : undefined}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 7,
          width: "100%",
          padding: "6px 10px",
          background: "none",
          border: "none",
          cursor: "pointer",
          fontSize: 12,
          textAlign: "left",
          minWidth: 0,
        }}
      >
        <ToolBlockIcon toolName={block.toolName} />
        <span className="tool-call-name">{isBashTool ? "bash" : block.toolName}</span>
        {isBashTool && normalizedToolName.includes("(local)") && <span className="shell-local-label">local</span>}
        <span className={`tool-call-target${targetIsPath ? " is-path" : ""}`} title={isBashTool ? command : target}>
          {targetIsPath ? <bdi dir="ltr">{target}</bdi> : target}
        </span>
        {diffStats && (
          <span className="tool-call-diffstats" title={diffStatsLabel} aria-label={diffStatsLabel}>
            <span style={{ color: "var(--success)" }}>+{diffStats.added}</span>
            <span style={{ color: "var(--danger)" }}>−{diffStats.removed}</span>
          </span>
        )}
        <ToolRunStateSlot state={state} duration={duration} exitCode={exitCode} startedAt={runStartedAt ?? mountedAt} />
        <svg className="tool-call-chevron" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--text-dim)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: expanded ? "rotate(180deg)" : "none", transition: "transform 0.15s" }}>
          <polyline points="2 3.5 5 6.5 8 3.5" />
        </svg>
      </button>
      {state === "running" && progress && (
        <div
          className="tool-call-progress"
          title={progress}
          style={{ padding: "0 10px 6px 29px", color: "var(--text-dim)", fontSize: 11, lineHeight: 1.4, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}
        >
          {progress}
        </div>
      )}

      {expanded && (
        <div id={bodyId} className="tool-call-body">
          {isBashTool ? (
            <ConsoleOutputPreview command={command} output={resultText ?? ""} pending={!result} isError={isError} />
          ) : (
            <>
              {resultDiff && (
                <div style={{ maxHeight: 560, overflowY: "auto", overflowX: "hidden" }}>
                  <PairedDiffResult diff={resultDiff} />
                </div>
              )}

              {result && isError && (
                <PairedResult text={resultText ?? ""} isEmpty={resultIsEmpty} isError />
              )}

              {askRows && !isError && <AskAnswerList summary={askRows} />}

              {!hasStructuredPreview && (
                <pre
                  className="tool-call-input"
                  style={{
                    margin: 0,
                    padding: "8px 10px",
                    color: "var(--text-muted)",
                    fontSize: 12,
                    lineHeight: 1.5,
                    overflow: "auto",
                    // 실패해 저절로 펼친 write는 입력에 파일 전체가 들어 있다. 결과 칸과 같은 높이에서 스크롤한다.
                    maxHeight: 400,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-all",
                  }}
                >
                  {inputStr}
                </pre>
              )}

              {result && !hasStructuredPreview && !isError && (
                <PairedResult text={resultText ?? ""} isEmpty={resultIsEmpty} isError={false} />
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** The questions of a finished new-style `ask` call with the user's answers, in form order. */
export function AskAnswerList({ summary }: { summary: AskTranscriptSummary }) {
  const { t } = useI18n();
  return (
    <div className="tool-call-ask" style={{ padding: "8px 10px" }}>
      <dl style={{ margin: 0, display: "grid", gap: 8 }}>
        {summary.rows.map((row, rowIndex) => (
          <div key={rowIndex} style={{ minWidth: 0 }}>
            <dt style={{ color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5, overflowWrap: "anywhere" }}>{row.question}</dt>
            <dd style={{ margin: "2px 0 0", color: "var(--text)", fontSize: 12, lineHeight: 1.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
              {row.answer === "" ? "—" : row.answer}
            </dd>
          </div>
        ))}
      </dl>
      {summary.timedOut && (
        <p style={{ margin: "8px 0 0", color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5 }}>{t("toolRun.askTimedOut")}</p>
      )}
    </div>
  );
}

/**
 * 줄 오른쪽의 걸린 시간과 상태. 끝난 호출은 시간만 남기고(조용함이 성공), 실패는 단어 배지와
 * 종료 코드를, 실행 중은 단어와 경과 초를 보인다. 색만으로 상태를 나타내지 않는다.
 */
function ToolRunStateSlot({ state, duration, exitCode, startedAt }: { state: ToolRunState; duration?: number; exitCode: number | null; startedAt: number }) {
  const { t } = useI18n();
  if (state === "running") return <ToolRunElapsed startedAt={startedAt} />;
  return (
    <>
      {duration !== undefined && <span className="tool-run-duration">{duration}s</span>}
      {state === "failed" && (
        <span className="tool-run-failed">
          <Badge tone="critical" variant="weak" size="medium">{t("toolRun.failed")}</Badge>
          {exitCode !== null && <span className="tool-run-exit">{t("toolRun.exitCode", { code: exitCode })}</span>}
        </span>
      )}
      {state === "refused" && <Badge tone="neutral" variant="weak" size="medium">{t("toolRun.refused")}</Badge>}
      {state === "scriptError" && <Badge tone="warning" variant="weak" size="medium">{t("toolRun.scriptError")}</Badge>}
    </>
  );
}

/** 실행 중 단어와 경과 초. 이 줄만 시계를 구독하므로 끝난 줄은 다시 그리지 않는다. */
function ToolRunElapsed({ startedAt }: { startedAt: number }) {
  const { t } = useI18n();
  const now = useNow(500);
  const elapsedMs = now - startedAt;
  if (elapsedMs < RUNNING_WORD_DELAY_MS) return null;
  return (
    <span className="tool-run-running">
      {t("toolRun.running")}
      <span className="tool-run-duration">{Math.floor(elapsedMs / 1000)}s</span>
    </span>
  );
}

function TodoChecklistPreview({ phases }: { phases: TodoPhase[] }) {
  const totalTasks = phases.reduce((sum, phase) => sum + phase.tasks.length, 0);
  const completedTasks = phases.reduce(
    (sum, phase) => sum + phase.tasks.filter((task) => task.status === "completed").length,
    0,
  );

  return (
    <div className="todo-checklist-preview" role="list" aria-label={`Todo ${totalTasks} tasks`}>
      <div className="todo-checklist-header">
        <svg className="todo-checklist-icon" width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
          <path d="M5.5 3.25h7M5.5 7h7M5.5 10.75h7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
          <path d="m1.5 3.1 1 1 1.7-1.9M1.5 6.85l1 1 1.7-1.9M1.5 10.6l1 1 1.7-1.9" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <span className="todo-checklist-title">Todo</span>
        <span className="todo-checklist-count">{totalTasks} {totalTasks === 1 ? "task" : "tasks"}</span>
        {completedTasks > 0 && completedTasks < totalTasks && (
          <span className="todo-checklist-progress">{completedTasks}/{totalTasks}</span>
        )}
      </div>
      <div className="todo-checklist-body">
        {phases.map((phase, phaseIndex) => (
          <div key={`${phase.name}-${phaseIndex}`} className="todo-checklist-phase">
            {phases.length > 1 && <div className="todo-checklist-phase-name">{phase.name}</div>}
            {phase.tasks.map((task, taskIndex) => (
              <TodoChecklistRow key={`${task.content}-${taskIndex}`} task={task} />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

/** 펼친 bash 줄의 본문: 전체 명령과 출력. 걸린 시간과 상태는 줄(`ToolCallBlock`)이 보인다. */
function ConsoleOutputPreview({
  command,
  output,
  pending,
  isError,
}: {
  command: string;
  output: string;
  pending: boolean;
  isError: boolean;
}) {
  const { isDark } = useTheme();
  const { t } = useI18n();
  const normalizedLines = normalizeCustomPanelLines(output.split(/\r?\n/));
  const outputLines = normalizedLines.length === 1 && normalizedLines[0] === "" ? [] : normalizedLines;

  return (
    <div className={`shell-output-preview${isError ? " is-error" : ""}`}>
      <div className="shell-command-line">
        <span className="shell-command-prompt" aria-hidden="true">$</span>
        <SyntaxHighlighter
          className="shell-command-code"
          language="bash"
          style={isDark ? vscDarkPlus : vs}
          PreTag="span"
          CodeTag="span"
          wrapLongLines
          customStyle={{
            flex: 1,
            minWidth: 0,
            margin: 0,
            padding: 0,
            border: "none",
            overflow: "visible",
            background: "transparent",
            color: "var(--text)",
            fontFamily: "var(--font-mono)",
            fontSize: 13,
            lineHeight: 1.55,
            whiteSpace: "pre-wrap",
            overflowWrap: "anywhere",
          }}
          codeTagProps={{ style: { fontFamily: "var(--font-mono)" } }}
        >
          {command || " "}
        </SyntaxHighlighter>
      </div>

      <div className="shell-output-panel">
        <div className="shell-output-divider">
          <span className="shell-output-label">Output</span>
        </div>
        <div className="shell-output-body">
          {outputLines.length === 0 && !pending && (
            <span className="shell-output-empty">{t("i18n.noOutput")}</span>
          )}
          {outputLines.map((line, lineIndex) => {
            const plainLine = stripAnsi(line).trimStart();
            const lineClass = isError || /^(?:error|fatal|failed|failure|✖|x\b)/i.test(plainLine)
              ? "is-error"
              : /^(?:warning|warn|!)/i.test(plainLine)
              ? "is-warning"
              : /^(?:success|passed|ok\b|✓|\+)/i.test(plainLine)
              ? "is-success"
              : "";
            return (
              <div key={lineIndex} className={`shell-output-line ${lineClass}`.trim()}>
                {parseAnsiLine(line).map((segment, segmentIndex) => (
                  Object.keys(segment.style).length > 0
                    ? <span key={segmentIndex} style={segment.style}>{segment.text}</span>
                    : <span key={segmentIndex}>{segment.text}</span>
                ))}
                {line === "" ? "\u00a0" : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function getStructuredToolPreview(block: ToolCallContent, phases: TodoPhase[] | null): string {
  if (phases) {
    const tasks = phases.flatMap((phase) => phase.tasks);
    const completed = tasks.filter((task) => task.status === "completed" || task.status === "abandoned").length;
    return `${completed}/${tasks.length} tasks`;
  }
  return getToolPreview(block);
}

function getToolPreview(block: ToolCallContent): string {
  const input = block.input;
  if (!input || typeof input !== "object") return "";
  const keys = Object.keys(input);
  if (keys.length === 0) return "";

  const normalizedToolName = block.toolName.toLowerCase();
  if (isIntentToolName(normalizedToolName) && typeof input.i === "string") {
    const intent = input.i.trim();
    if (intent) return intent.slice(0, 120);
  }
  if (
    (normalizedToolName === "eval" || normalizedToolName.endsWith(".eval") || normalizedToolName.endsWith("_eval")) &&
    typeof input.title === "string"
  ) {
    const title = input.title.trim();
    if (title) return title.slice(0, 120);
  }

  // Common tool input patterns
  if ("command" in input) return String(input.command).slice(0, 120);
  // 경로는 뒤쪽(파일명)을 남긴다. 줄에서도 앞쪽을 줄인다.
  if ("path" in input) return String(input.path).slice(-120);
  if ("file_path" in input) return String(input.file_path).slice(-120);
  if ("pattern" in input) return String(input.pattern).slice(0, 120);
  if ("query" in input) return String(input.query).slice(0, 120);

  // 앞의 특수 경로는 모두 문자열 필드를 노린다. 거기 걸리지 않은 도구는 값이 객체일 수 있고
  // (`yield` 의 입력이 `{ data: {...}, type }` 이다) 그대로 문자열로 만들면 `[object Object]` 가
  // 그려진다. 그래서 원시값을 가진 첫 키를 먼저 찾고, 없을 때만 구조를 요약한다.
  const primitive = keys
    .map((key) => input[key])
    .find((value) => typeof value === "string" || typeof value === "number" || typeof value === "boolean");
  if (primitive !== undefined) return String(primitive).slice(0, 120);
  try {
    return JSON.stringify(input).slice(0, 120);
  } catch {
    return keys.join(", ").slice(0, 120);
  }
}

function isIntentToolName(toolName: string): boolean {
  return ["grep", "read", "write", "glob"].some((name) =>
    toolName === name || toolName.endsWith(`.${name}`) || toolName.endsWith(`_${name}`),
  );
}
