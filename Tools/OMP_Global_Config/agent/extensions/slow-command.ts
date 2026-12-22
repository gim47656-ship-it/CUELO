import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createQuietDelivery } from "./lib/quiet-delivery";
import { onSessionLifecycle } from "./lib/session-identity";

// Anthropic's reminder for Opus 5.6, verbatim: https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-6#slow-commands
// Sent as a message after a command over 15 seconds, at most once a minute, and left in the history. The system prompt variant helps less.
export const SLOW_COMMAND_REMINDER =
  "One of your commands was slow. From now on, make slow commands finish sooner. Still run every test and check you normally would, just as often, including the slow ones. Split slow commands, such as test suites, into parts that don't depend on each other and run them at the same time in one tool call. When you write a script to check or measure something, make it finish in about a minute, unless you need a longer run to get a reliable answer. Don't save time in a way that could overload the computer, damage the user's project, or make the results less reliable. Before deleting something you didn't create, look at what it contains, and ask first if it holds anything the user didn't mention. Still ask for authorization when you normally would, and keep working if the user asked you to.";
const SLOW_MS = 15_000;
const INTERVAL_MS = 60_000;

export function createSlowCommand(now: () => number = Date.now) {
  return function slowCommand(pi: ExtensionAPI): void {
    const started = new Map<string, number>();
    let remindedAt = Number.NEGATIVE_INFINITY;
    onSessionLifecycle(pi, { start: () => { started.clear(); remindedAt = Number.NEGATIVE_INFINITY; } });
    // Main only: Makers are in a prompt comparison until 2026-12-28 (doc/history/2026/12/21-freehand-harness).
    pi.on("tool_call", (event, ctx) => {
      if (event.toolName === "bash" && ctx.agent?.kind === "main" && ctx.model?.id === "claude-opus-5-6") started.set(event.toolCallId, now());
    });
    pi.on("tool_result", (event, ctx) => {
      const start = started.get(event.toolCallId);
      if (start === undefined) return;
      started.delete(event.toolCallId);
      if (now() - start <= SLOW_MS) return;
      send({ customType: "slow-command", content: SLOW_COMMAND_REMINDER, display: false, attribution: "agent" }, ctx);
    });
    // Registered after the handler above, so its own tool_result handler sends the reminder at this same boundary.
    // The interval is checked on delivery: reminders held behind a running wait would otherwise arrive together.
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

export default createSlowCommand();
