import { LIVE_TRANSCRIPT_MESSAGE_TYPE } from "./live-types";
import { COMMAND_OUTPUT_CUSTOM_TYPE } from "./transcript-plan";

interface ActivityEntry {
  type: string;
  timestamp?: unknown;
  customType?: string;
  message?: { role?: string };
}

/**
 * When a session entry records something the user or the agent did: a prompt, an answer, a tool or shell run, a slash
 * command result or a voice transcript. Everything else (exit and prefix snapshots, usage, autolearn, harness notes)
 * can be appended long after the conversation ended and returns null, so it never moves the session in a list.
 */
export function sessionEntryActivityMs(entry: ActivityEntry): number | null {
  const counts = entry.type === "message"
    ? entry.message?.role !== undefined && entry.message.role !== "developer"
    : entry.type === "custom_message" && (entry.customType === LIVE_TRANSCRIPT_MESSAGE_TYPE || entry.customType === COMMAND_OUTPUT_CUSTOM_TYPE);
  if (!counts || typeof entry.timestamp !== "string") return null;
  const at = Date.parse(entry.timestamp);
  return Number.isFinite(at) ? at : null;
}
