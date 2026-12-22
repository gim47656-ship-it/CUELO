import type { AgentSession } from "@oh-my-pi/pi-coding-agent";

type Stream = AgentSession["agent"]["streamFn"];

// Anthropic uses this as a planning target, not an output cap. Never replace an explicit budget.
export function withOpusBuildBudget(stream: Stream): Stream {
  return (model, context, options) => {
    if (model.provider !== "anthropic" || model.id !== "claude-opus-5-6" || model.api !== "anthropic-messages" ||
        !/^https:\/\/api\.anthropic\.com(?:\/v1)?\/?$/.test(model.baseUrl) || options?.reasoning !== "high" ||
        options.taskBudget || options.forceReasoningOff || !context.tools?.some(tool => tool.name === "write")) {
      return stream(model, context, options);
    }
    const user = context.messages.findLast(message => message.role === "user");
    if (user && !user.synthetic && user.attribution !== "agent") {
      const text = typeof user.content === "string" ? user.content : user.content.map(c => c.type === "text" ? c.text : "").join("\n");
      if (/(?:구현|개발|만들|작성|\b(?:implement|build|create)\b)/i.test(text) &&
          /(?:명세|여러 파일|다중 모듈|대형|\bspec(?:ification)?\b|multi[- ](?:file|module))/i.test(text)) {
        return stream(model, context, { ...options, taskBudget: { type: "tokens", total: 35_000 } });
      }
    }
    return stream(model, context, options);
  };
}
