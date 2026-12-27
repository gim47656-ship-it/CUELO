/** The parts of an assistant message that tell how it ended. SDK messages and stored transcript messages both fit. */
export interface AnswerEnding {
  stopReason?: string;
  errorMessage?: string;
  stopDetails?: unknown;
  content?: unknown;
}

/** Check failure without scanning the content blocks when laying out a transcript. */
export function isFailedAnswer(answer: AnswerEnding): boolean {
  return answer.stopReason !== "aborted"
    && (answer.stopReason === "error" || answer.stopReason === "length" || !!answer.errorMessage);
}

/**
 * How a run ended if `answer` is its last answer. `length` is a cut-off answer, so it is a failure like `error`.
 * An answer the run still has to follow up (it asks for tools, or the provider paused the turn) decides nothing.
 */
export function answerOutcome(answer: AnswerEnding): "completed" | "failed" | "aborted" | "unknown" {
  if (answer.stopReason === "aborted") return "aborted";
  if (isFailedAnswer(answer)) return "failed";
  if (answer.stopReason !== "stop") return "unknown";
  if ((answer.stopDetails as { type?: unknown } | null | undefined)?.type === "pause_turn") return "unknown";
  // The core also runs tools asked for under `stop`. Text after the last call is the answer of a provider
  // that ran the tools itself (Cursor).
  const blocks: { type?: unknown; text?: unknown }[] = Array.isArray(answer.content) ? answer.content : [];
  const lastCall = blocks.findLastIndex((block) => block.type === "toolCall");
  if (lastCall === -1) return "completed";
  for (let i = lastCall + 1; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) return "completed";
  }
  return "unknown";
}
