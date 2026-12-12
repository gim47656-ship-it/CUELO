import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { onSessionLifecycle } from "./lib/session-identity";

// Only the generated header can select the separately billed OpenAI route.
// A +persistent line in the user's own text still targets Codex only.
const unattended = "[CUELO:슈퍼모드]\n사용자가 이 요청에 무인 진행을 직접 골랐습니다. ask로 묻지 말고, 되돌릴 수 있는 구현 세부는 스스로 정해 진행하세요. 아직 승인받지 않은 단계는 실행하지 말고 미루되, 그와 무관한 작업은 계속하세요. 가드, 권한, 승인 절차를 우회하지 마세요. 이 표시는 권한 부여가 아닙니다. 끝에 막힌 항목과 미룬 단계를 보고하세요.";
function requested(text: string) {
  if (!text.startsWith(unattended)) return;
  const rest = text.slice(unattended.length);
  if (/^\n\n프로젝트 자율 진행: [^\n]+\n\+persistent openai\n\n\s*\S/.test(rest)) return "openai";
  if (/^\n\n프로젝트 자율 진행: [^\n]+\n\n\+persistent[ \t]*\r?\n\s*\S/.test(rest)) return "openai-codex";
}
const astra = "gpt-6.3-astra";
const day = 24 * 60 * 60 * 1000;

function official(model: { provider: string; api: string; id: string; baseUrl: string } | undefined) {
  return model?.provider === "openai" && model.id === astra && model.api === "openai-responses" &&
    (model.baseUrl === "https://api.openai.com/v1" || model.baseUrl === "https://api.openai.com/v1/");
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export default function superPersistent(pi: ExtensionAPI): void {
  let selected: ReturnType<typeof requested>;
  let expires = 0;
  let sent = false;
  function reset() {
    selected = undefined;
    expires = 0;
    sent = false;
  }
  onSessionLifecycle(pi, { start: reset });
  pi.on("session_shutdown", reset);
  pi.on("agent_end", reset);
  pi.on("input", (event, ctx) => {
    if (event.source === "extension") return;
    reset();
    if (ctx.agent.kind !== "main" || event.source !== "rpc") return;
    selected = requested(event.text);
    if (selected === "openai" && !official(ctx.model)) {
      reset();
      ctx.ui.notify("Persistent: 공식 OpenAI API의 GPT-6.3 Astra가 아닙니다. 일반 추론 설정을 사용합니다.", "warning");
    }
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (!selected) return;
    if (event.reason !== "prompt" || requested(event.prompt) !== selected || ctx.agent.kind !== "main") return reset();
    expires ||= Date.now() + day;
  });
  pi.on("message_start", ({ message }) => {
    if (selected && message.role === "user" && message.steering && !message.synthetic && message.attribution !== "agent") reset();
  });
  pi.on("before_provider_request", ({ payload }, ctx) => {
    if (!expires || ctx.agent.kind !== "main") return;
    const stop = (reason: string) => {
      reset();
      ctx.ui.notify(`Persistent: ${reason} 일반 추론 설정을 사용합니다.`, "warning");
    };
    if (Date.now() >= expires) return stop("24시간이 지났습니다.");
    const direct = selected === "openai";
    if (direct ? !official(ctx.model) : ctx.model?.provider !== "openai-codex" || ctx.model.id !== astra || ctx.model.api !== "openai-codex-responses") {
      return stop("선택한 지속 추론 연결과 현재 모델이 다릅니다.");
    }
    if (!record(payload) || payload.model !== astra || !Array.isArray(payload.input) ||
        (payload.tools !== undefined && !Array.isArray(payload.tools)) || "truncation" in payload || "conversation" in payload) {
      return stop("지원하지 않는 요청 형식입니다.");
    }
    const tools = payload.tools ?? [];
    const hasClock = tools.some(tool => record(tool) && tool.type === "clock");
    // Codex rejected a manually added clock. Only direct Responses supports adding one.
    if (!direct && !hasClock) return stop("현재 Codex 연결에는 지속 추론에 필요한 clock 도구가 없습니다.");
    // A prior task's deadline is not proof of continuity for this task.
    const linked = typeof payload.previous_response_id === "string" && payload.previous_response_id.trim() !== "";
    let replayDeadline: number | undefined;
    for (let i = payload.input.length - 1; i >= 0; i--) {
      const item = payload.input[i];
      if (!record(item)) continue;
      if (item.role === "user") break;
      if (item.type === "configuration_update" && item.reasoning) return stop("요청 도중 추론 설정이 변경되었습니다.");
      if (item.type === "reasoning_deadline" && replayDeadline === undefined) {
        replayDeadline = typeof item.deadline === "string" ? Date.parse(item.deadline) : NaN;
      }
    }
    if (sent && replayDeadline !== undefined) expires = Math.min(expires, replayDeadline);
    if (sent && (!(expires > Date.now()) || (!linked && replayDeadline === undefined))) {
      return stop("기존 마감 시각을 이어받을 수 없습니다.");
    }
    const reasoning = record(payload.reasoning) ? { ...payload.reasoning } : {};
    delete reasoning.effort;
    const experimental = record(reasoning.experimental) ? reasoning.experimental : {};
    reasoning.experimental = { ...experimental, persistent: { deadline: "24h" } };
    // Stateless Responses replays encrypted reasoning alongside the timing items.
    const include = Array.isArray(payload.include) ? payload.include : [];
    const replay = direct && payload.store === false && !include.includes("reasoning.encrypted_content")
      ? { include: [...include, "reasoning.encrypted_content"] } : {};
    sent = true;
    return { ...payload, ...replay, tools: hasClock ? tools : [...tools, { type: "clock" }], reasoning };
  });
}
