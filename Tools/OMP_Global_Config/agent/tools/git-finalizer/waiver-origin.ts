import type { CustomToolContext } from "@oh-my-pi/pi-coding-agent";

export type AuthorizeWaiver = (scope: {
  gate: "cross-review" | "slop-gate" | "finalize-checks";
  root: string;
  reason: string;
  files: readonly { path: string; fingerprint: string }[];
  checks?: readonly string[];
}) => Promise<boolean>;

/**
 * No approval cache: each decision belongs to this gate, call, target and byte set.
 * The dialog uses the calling tool call's UI (`ctx.ui`/`ctx.hasUI`). The loader-level tool API UI is never bound by the
 * SDK, so reading it refused every waiver without showing a dialog (web sessions, 2026-12-04).
 */
export function confirmWaiver(call: Pick<CustomToolContext, "hasUI" | "ui"> | undefined, sessionId: string | undefined, toolCallId: string,
  tool: "git_finalize" | "git_integrate", target: object, signal?: AbortSignal): AuthorizeWaiver {
  return async scope => {
    signal?.throwIfAborted();
    const ui = call?.hasUI === true ? call.ui : undefined;
    if (!sessionId || !toolCallId || !ui || !scope.files.length) return false;
    const details = JSON.stringify({ sessionId, toolCallId, tool, target, ...scope }, null, 2).replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,
      char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
    const answer = await ui.confirm(`Skip ${scope.gate} for this ${tool} call?`, `Approve only the exact target and contents below.\n${details}`);
    signal?.throwIfAborted();
    return answer === true;
  };
}
