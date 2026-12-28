import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createQuietDelivery } from "./lib/quiet-delivery";
import { onSessionLifecycle } from "./lib/session-identity";

// Opus 5.6 Main edits files through Python replace scripts that repeat the old text, about a fifth of its output tokens
// (doc/history/2026/12/23-speed). Output length sets its response time, so point it back to `edit` where the habit shows.
export const SCRIPT_EDIT_REMINDER =
  "That call changed file text through a script, which writes out the old text as well as the new. From now on use `edit`: it takes only the new lines, covers several files in one call, and keeps a UTF-8 BOM and CRLF line endings byte for byte. A script is still right for CP949 files (`read` refuses them as not valid UTF-8), for one mechanical change across many places, and for generated content. The change already made stands; do not redo it.";
const INTERVAL_MS = 10 * 60_000;

const REPLACES = /\.(?:replace|replaceAll|subn?)\(/;
const WRITES = /open\([^)\n]*,\s*(?:mode=)?['"]w|\.write_(?:text|bytes)\(|writeFileSync\(|Bun\.write\(/;
const SED_IN_PLACE = /(?:^|[\s;&|])sed\s+(?:-\w+\s+)*-i/;
const LEGACY = /cp949|euc-?kr|ms949/i;

export function editsByScript(code: string): boolean {
  return !LEGACY.test(code) && (SED_IN_PLACE.test(code) || (REPLACES.test(code) && WRITES.test(code)));
}

// The core records which files a command changed: `edit` for a file that was there before, `write` for a new one. Half the matching calls
// only wrote a throwaway script or a data dump (773 of 1,567 in eight days), which `edit` would not have done better.
const SCRATCH = /^(?:\/var)?\/tmp\//;
function editedProjectFile(details: unknown): boolean {
  const { changes } = (details ?? {}) as { changes?: { tool?: string; args?: { path?: string } }[] };
  return !!changes?.some(({ tool, args }) => tool === "edit" && !!args?.path && !SCRATCH.test(args.path));
}

const CUSTOM_TYPE = "script-edit";

export function createScriptEdit(now: () => number = Date.now) {
  return function scriptEdit(pi: ExtensionAPI): void {
    let remindedAt = Number.NEGATIVE_INFINITY;
    onSessionLifecycle(pi, { start: (ctx) => {
      const last = ctx.sessionManager.getBranch().findLast((e) => e.type === "custom_message" && e.customType === CUSTOM_TYPE);
      remindedAt = last ? Date.parse(last.timestamp) : Number.NEGATIVE_INFINITY;
    } });
    // Main only: the measured habit is Main's (doc/history/2026/12/23-speed).
    pi.on("tool_result", (event, ctx) => {
      if (ctx.agent?.kind !== "main" || ctx.model?.id !== "claude-opus-5-6") return;
      const code = event.toolName === "bash" ? event.input.command : event.toolName === "eval" ? event.input.code : undefined;
      if (typeof code !== "string" || !editsByScript(code) || !editedProjectFile(event.details)) return;
      send({ customType: CUSTOM_TYPE, content: SCRIPT_EDIT_REMINDER, display: false, attribution: "agent" }, ctx);
    });
    // Registered after the handler above, so the reminder goes out at this same boundary; the interval is checked on delivery.
    const send = createQuietDelivery({
      on: pi.on,
      sendMessage(message, options) {
        if (now() - remindedAt < INTERVAL_MS) return;
        pi.sendMessage(message, options);
        remindedAt = now();
      },
    });
  };
}

export default createScriptEdit();
