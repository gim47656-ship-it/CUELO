import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { onSessionLifecycle } from "./lib/session-identity";

// The composer quotes pasted protocol headers. Only the first line of the
// user's own text, after both Super Mode paragraphs, can opt in.
const unattended = "[CUELO:슈퍼모드]\n사용자가 이 요청에 무인 진행을 직접 골랐습니다. ask로 묻지 말고, 되돌릴 수 있는 구현 세부는 스스로 정해 진행하세요. 아직 승인받지 않은 단계는 실행하지 말고 미루되, 그와 무관한 작업은 계속하세요. 가드, 권한, 승인 절차를 우회하지 마세요. 이 표시는 권한 부여가 아닙니다. 끝에 막힌 항목과 미룬 단계를 보고하세요.";
function requested(text: string) {
  return text.startsWith(unattended) && /^\n\n프로젝트 자율 진행: [^\n]+\n\n\+persistent[ \t]*\r?\n\s*\S/.test(text.slice(unattended.length));
}
const astra = "gpt-6.3-astra";
const day = 24 * 60 * 60 * 1000;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export default function superPersistent(pi: ExtensionAPI): void {
  let selected = false;
  let expires = 0;
  let sent = false;
  function reset() {
    selected = false;
    expires = 0;
    sent = false;
  }
  onSessionLifecycle(pi, { start: reset });
  pi.on("session_shutdown", reset);
  pi.on("agent_end", reset);
  pi.on("input", (event, ctx) => {
    if (event.source === "extension") return;
    reset();
    selected = ctx.agent.kind === "main" && event.source === "rpc" && requested(event.text);
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (!selected) return;
    if (event.reason !== "prompt" || !requested(event.prompt) || ctx.agent.kind !== "main") return reset();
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
    if (ctx.model?.provider !== "openai-codex" || ctx.model.id !== astra || ctx.model.api !== "openai-codex-responses" ||
        !record(payload) || payload.model !== astra || !Array.isArray(payload.input) || !Array.isArray(payload.tools) ||
        "truncation" in payload || "conversation" in payload) return stop("Codex의 GPT-6.3 Astra 요청에서만 지원합니다.");
    // The Codex endpoint rejected a manually injected Responses API clock.
    if (!payload.tools.some(tool => record(tool) && tool.type === "clock")) {
      return stop("현재 Codex 연결에는 지속 추론에 필요한 clock 도구가 없습니다.");
    }
    // Never silently start a fresh 24h window after a transport reset or compaction.
    if (sent && !payload.previous_response_id && !payload.input.some(item =>
      record(item) && item.type === "reasoning_deadline" && typeof item.deadline === "string" && Date.parse(item.deadline) > Date.now())) {
      return stop("기존 마감 시각을 이어받을 수 없습니다.");
    }
    const reasoning = record(payload.reasoning) ? { ...payload.reasoning } : {};
    delete reasoning.effort;
    const experimental = record(reasoning.experimental) ? reasoning.experimental : {};
    reasoning.experimental = { ...experimental, persistent: { deadline: "24h" } };
    sent = true;
    return { ...payload, reasoning };
  });
}
