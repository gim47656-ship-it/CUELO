export interface AnswerRouteConfig {
  model?: string;
}

export interface AnswerRouteInput {
  provider: string;
  modelId: string;
  request: string;
  child?: boolean;
  agentOrigin?: boolean;
}

export interface AnswerRoute {
  model: string;
  question: { type: "choice"; instructions: string; criteria: Record<"answer" | "work", string> };
}

/** Judge-only text: never part of the agent's system prompt. */
const QUESTION: AnswerRoute["question"] = {
  type: "choice",
  instructions: "The state is a user's message to a coding agent; optional context is the previous visible exchange. " +
    "Choose answer only when the message is a self-contained question with one definite, checkable answer that needs " +
    "reasoning but no tools: mathematics, physics, chemistry, biology, logic puzzles, trivia, or exam-style multiple choice. " +
    "Choose work for anything that asks to read, write, change, run, test, build, deploy, browse, search, or remember " +
    "something; anything about this project, its files, code, tools, or the conversation itself; requests for opinions, " +
    "plans, documents, or code; and ordinary chat. If unsure, choose work.",
  criteria: {
    answer: "A standalone question with a single correct answer, solvable by reasoning alone.",
    work: "A repository, tool, workflow, writing, coding, or conversational request, or anything uncertain.",
  },
};

const SELECTOR = /^[^\s/]+\/\S+$/u;

/** Read the top-level `answerModel` key from YAML text or the JSON form eval profiles write. */
export function parseAnswerRouteConfig(raw: unknown): AnswerRouteConfig {
  if (typeof raw !== "string") return {};
  const text = raw.replace(/^\uFEFF/u, "");
  let value: unknown;
  if (text.trimStart().startsWith("{")) {
    try {
      value = (JSON.parse(text) as Record<string, unknown>).answerModel;
    } catch {
      return {};
    }
  } else {
    const match = /^answerModel:[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^#"'\r\n]*?))[ \t]*(?:#.*)?$/mu.exec(text);
    value = match ? (match[1] ?? match[2] ?? match[3]) : undefined;
  }
  const model = typeof value === "string" ? value.trim() : "";
  return SELECTOR.test(model) ? { model } : {};
}

/** A human Main turn may be judged for the answer route; Makers and agent deliveries never are. */
export function decideAnswerRoute(input: AnswerRouteInput, config: AnswerRouteConfig): AnswerRoute | undefined {
  if (!config.model || input.child || input.agentOrigin || !input.request.trim()) return undefined;
  if (`${input.provider}/${input.modelId}` === config.model) return undefined;
  return { model: config.model, question: QUESTION };
}
