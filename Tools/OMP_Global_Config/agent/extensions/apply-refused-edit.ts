import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { didNotSucceed } from "./lib/tool-outcome";

// The core refuses an edit anchored on lines it never displayed, shows those lines and asks for the same edit again. About one refusal in
// five had a wrong line number, so the check stays. But every repeat wrote the whole body out again: 258 refusals in eight days, 25 s each at
// the median (doc/history/2026/12/29-work-friction). One word now repeats it.
// The file name sorts before every guard that reads an edit's paths, so they judge the restored edit, not the word.
export const RESEND = "RESEND";
export const RESEND_NOTE = `같은 edit면 본문을 다시 쓰지 말고 \`edit\`의 \`input\`에 \`${RESEND}\`만 보낸다. 방금 거절된 내용이 그대로 적용된다.`;
// The core's two ways to say that the unchanged edit passes now. A batch that would still fail says neither.
const PASSES_NOW = /헤더로 같은 edit를 다시 보낸다\.|그대로 재시도해도 이제 성공한다\./;

export default function applyRefusedEdit(pi: ExtensionAPI): void {
  // Subagents share this runner with the main agent.
  const refused = new Map<string, { callId: string; input: Record<string, unknown> }>();
  const owner = (ctx: ExtensionContext) => ctx.agent?.id ?? "";

  pi.on("tool_result", (event, ctx) => {
    // An edit called from eval returns to the kernel, which still holds its input.
    if (event.toolName !== "edit" || event.parentToolCallId !== undefined) return;
    const { refused: refusal } = (event.details ?? {}) as { refused?: { by?: string } };
    const [block, ...rest] = event.content;
    if (refusal?.by !== "edit-unseen-lines" || block?.type !== "text" || !PASSES_NOW.test(block.text)) return;
    refused.set(owner(ctx), { callId: event.toolCallId, input: event.input });
    return { content: [{ ...block, text: `${block.text}\n${RESEND_NOTE}` }, ...rest] };
  });

  // A later edit that failed any other way, or that a guard stopped before it ran, is the last refused one now.
  pi.on("tool_execution_end", (event, ctx) => {
    const { details } = (event.result ?? {}) as { details?: unknown };
    if (event.toolName !== "edit" || !didNotSucceed({ isError: event.isError, details })) return;
    if (refused.get(owner(ctx))?.callId !== event.toolCallId) refused.delete(owner(ctx));
  });

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "edit" || String(event.input.input).trim() !== RESEND) return;
    const last = refused.get(owner(ctx));
    if (!last) return { block: true, reason: `${RESEND}로 다시 적용할 거절된 edit가 없다. edit 전체를 보낸다.` };
    refused.delete(owner(ctx));
    return { input: { ...last.input, i: event.input.i } };
  });
}
