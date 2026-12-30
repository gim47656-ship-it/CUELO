import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { markPrintedLinesFor } from "./lib/printed-lines";
import { didNotSucceed } from "./lib/tool-outcome";

// The core refuses an edit anchored on lines it never displayed, shows those lines and asks for the same edit again. About one refusal in
// five had a wrong line number, so the check stays. But every repeat wrote the whole body out again: 258 refusals in eight days, 25 s each at
// the median (doc/history/2026/12/29-work-friction). One word now repeats it.
// The file name sorts before every guard that reads an edit's paths, so they judge the restored edit, not the word.
export const RESEND = "RESEND";
export const RESEND_NOTE = `\`${RESEND}\` 한 단어면 방금 거절된 내용이 그대로 적용된다. 본문을 다시 쓰지 않는다.`;
// The core's three ways to ask for the edit that passes now, each on a line of its own, while a shown file line starts with its number. A path
// with brackets, such as app/[id]/page.tsx, keeps the English one. Each asks for the whole edit, which 4 of the first 7 refusals then sent
// although the note followed (2026-12-28), so the word takes the request's place.
const ASKS_AGAIN = /(?<=^표시한 줄은 .+ 맞으면 ).+? 헤더로 같은 edit를 다시 보낸다\.|(?<=^파일마다 .+ 뒤 )같은 배치를 같은 \[path#tag\] 헤더로 다시 보낸다\.|(?<=^Every row shown now counts as read\. .+, )resend the edit unchanged under .+?(?=; otherwise)/gm;
const ASK_WORD = (asked: string) => asked.startsWith("resend") ? `send only \`${RESEND}\` as the \`input\` of \`edit\`` : `\`edit\`의 \`input\`에 \`${RESEND}\`만 보낸다.`;
const WOULD_FAIL_AGAIN = /^그대로 다시 보내도 성공한다는 보장은 없다\./m;

export default function applyRefusedEdit(pi: ExtensionAPI): void {
  // Subagents share this runner with the main agent.
  const refused = new Map<string, { callId: string; input: Record<string, unknown> }>();
  const owner = (ctx: ExtensionContext) => ctx.agent?.id ?? "";

  pi.on("tool_result", (event, ctx) => {
    // An edit called from eval returns to the kernel, which still holds its input.
    if (event.toolName !== "edit" || event.parentToolCallId !== undefined) return;
    const { refused: refusal } = (event.details ?? {}) as { refused?: { by?: string } };
    const [block, ...rest] = event.content;
    if (refusal?.by !== "edit-unseen-lines" || block?.type !== "text" || WOULD_FAIL_AGAIN.test(block.text)) return;
    const text = block.text.replace(ASKS_AGAIN, ASK_WORD);
    if (text === block.text) return;
    refused.set(owner(ctx), { callId: event.toolCallId, input: event.input });
    return { content: [{ ...block, text: `${text}\n${RESEND_NOTE}` }, ...rest] };
  });

  // A later edit that failed any other way, or that a guard stopped before it ran, is the last refused one now.
  pi.on("tool_execution_end", (event, ctx) => {
    const { details } = (event.result ?? {}) as { details?: unknown };
    if (event.toolName !== "edit" || !didNotSucceed({ isError: event.isError, details })) return;
    if (refused.get(owner(ctx))?.callId !== event.toolCallId) refused.delete(owner(ctx));
  });

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "edit") return;
    const input = String(event.input.input);
    if (input.trim() !== RESEND) return markPrintedLinesFor(ctx, input);
    const last = refused.get(owner(ctx));
    if (!last) return { block: true, reason: `${RESEND}로 다시 적용할 거절된 edit가 없다. edit 전체를 보낸다.` };
    refused.delete(owner(ctx));
    return { input: { ...last.input, i: event.input.i } };
  });
}
