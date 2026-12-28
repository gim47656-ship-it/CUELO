// Generated from Tools/OMP_Global_Config/agent/extensions/lib/resumed-head.ts by bin/sync-harness-contracts.mjs. Edit the source, then rerun the script.
import type { AgentSession } from "@oh-my-pi/pi-coding-agent";

// The app binds this before tool restoration. The CLI and both prompt extensions
// bind at session_start. They can load different copies of this module.
const RESUME = Symbol.for("cuelo.resumedHead");

/**
 * Core holds a changed head (base prompt, tool descriptions) while the prompt cache is warm, until a turn's extension prompt
 * differs from the previous turn's. A resumed process has no previous turn, so its first one always counted as different: one
 * reworded tool description in a release re-sent the whole conversation and dropped the model's earlier reasoning. Skip that
 * one event, unless the prefix has moved since the resume: `/reload` relies on this event to bring in reworded descriptions.
 */
export function keepResumedHead(session: AgentSession & { [RESUME]?: number }): number {
  if (session[RESUME] !== undefined) return session[RESUME];
  const sequence = session.forcedHeadSeq;
  session[RESUME] = sequence;
  const epoch = () => (session.model ? session.sentFormEpochFor(session.model) : undefined);
  const resumed = epoch();
  const note = session.noteExtensionPrefixRewrite;
  session.noteExtensionPrefixRewrite = (event, extensions) => {
    if (event === "before_agent_start") {
      session.noteExtensionPrefixRewrite = note;
      if (epoch() === resumed) return;
    }
    note.call(session, event, extensions);
  };
  return sequence;
}
