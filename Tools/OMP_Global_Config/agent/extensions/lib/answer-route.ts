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
  instructions: "Classify the deliverable requested in the current message, in any language. Prior exchange only resolves references. " +
    "Choose answer for a self-contained problem whose result can be checked from its premises: a calculation, proof, " +
    "algorithm analysis, code tracing, scientific deduction, or several related subquestions. " +
    "Quoted code, an answer format, and optional scratch computation do not make it work. " +
    "Choose work if the user asks to inspect a real project, use a tool as a required step, implement or provide code, " +
    "change anything, or produce another work artifact; a mixed reasoning-and-work request is work. " +
    "Project advice, open-ended requests, and chat are work. If unsure, choose work.",
  criteria: {
    answer: "Solve a self-contained, checkable problem; a proof or several results can be the answer.",
    work: "Perform an action, deliver an implementation or work artifact, or respond to a project-specific or open-ended request.",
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
