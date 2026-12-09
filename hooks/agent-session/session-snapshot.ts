import type { AgentMessage, CompactedWork } from "@/lib/types";
import type { AgentEvent, SessionSnapshotPayload } from "./types";

export function extractMessageText(message: Partial<AgentMessage>): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      block && typeof block === "object"
        && (block as { type?: string }).type === "text"
        && typeof (block as { text?: unknown }).text === "string"
        ? (block as { text: string }).text
        : "")
    .filter(Boolean)
    .join("\n");
}

export function imageSignature(block: unknown): string {
  if (!block || typeof block !== "object" || (block as { type?: unknown }).type !== "image") return "";
  const source = (block as { source?: unknown }).source;
  if (source && typeof source === "object") {
    const src = source as { type?: unknown; media_type?: unknown; data?: unknown; url?: unknown };
    return [
      src.type === "url" ? "url" : "base64",
      typeof src.media_type === "string" ? src.media_type : "",
      typeof src.data === "string" ? src.data : "",
      typeof src.url === "string" ? src.url : "",
    ].join(":");
  }
  const flat = block as { data?: unknown; mimeType?: unknown };
  return [
    "base64",
    typeof flat.mimeType === "string" ? flat.mimeType : "",
    typeof flat.data === "string" ? flat.data : "",
    "",
  ].join(":");
}

export function userMessageKey(message: Partial<AgentMessage>): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return JSON.stringify({ text: content, images: [] });
  if (!Array.isArray(content)) return JSON.stringify({ text: "", images: [] });
  return JSON.stringify({
    text: extractMessageText(message),
    images: content.map(imageSignature).filter(Boolean),
  });
}

export function snapshotMessageKey(message: AgentMessage): string {
  if (message.role === "user") return `user:${userMessageKey(message)}`;
  if (message.role === "bashExecution") {
    return JSON.stringify({
      role: message.role,
      command: message.command,
      output: message.output,
      exitCode: message.exitCode,
      cancelled: message.cancelled,
      truncated: message.truncated,
      fullOutputPath: message.fullOutputPath,
      excludeFromContext: message.excludeFromContext,
    });
  }
  const record = message as AgentMessage & {
    model?: string;
    provider?: string;
    customType?: string;
  };
  return JSON.stringify({
    role: message.role,
    content: message.content,
    model: record.model,
    provider: record.provider,
    customType: record.customType,
  });
}

/**
 * 영속 transcript snapshot을 현재 화면에 합친다. entryId가 같은 재연결 frame과 다른
 * 세션 frame은 버리고, 아직 서버 snapshot에 들어가지 않은 낙관적 입력만 꼬리에 보존한다.
 */
export function mergeSessionSnapshotEvent(
  event: AgentEvent,
  sessionId: string | null,
  knownEntryId: string | null,
  currentMessages: readonly AgentMessage[],
  currentEntryIds: readonly string[],
): { entryId: string; messages: AgentMessage[]; entryIds: string[]; compactedWork: CompactedWork | null } | null {
  if (event.type !== "session_snapshot") return null;
  const payload = event as AgentEvent & Partial<SessionSnapshotPayload>;
  if (
    typeof payload.sessionId !== "string"
    || payload.sessionId !== sessionId
    || typeof payload.entryId !== "string"
    || payload.entryId === ""
    || payload.entryId === knownEntryId
    || !payload.context
    || !Array.isArray(payload.context.messages)
    || !Array.isArray(payload.context.entryIds)
    || payload.context.messages.length !== payload.context.entryIds.length
  ) return null;

  const canonicalMessages = payload.context.messages;
  const remainingCanonical = new Map<string, number>();
  for (const message of canonicalMessages) {
    const key = snapshotMessageKey(message);
    remainingCanonical.set(key, (remainingCanonical.get(key) ?? 0) + 1);
  }
  const trackedCount = Math.min(currentMessages.length, currentEntryIds.length);
  for (const message of currentMessages.slice(0, trackedCount)) {
    const key = snapshotMessageKey(message);
    const remaining = remainingCanonical.get(key) ?? 0;
    if (remaining > 0) remainingCanonical.set(key, remaining - 1);
  }
  const optimisticTail = currentMessages.slice(trackedCount).filter((message) => {
    const key = snapshotMessageKey(message);
    const remaining = remainingCanonical.get(key) ?? 0;
    if (remaining === 0) return true;
    remainingCanonical.set(key, remaining - 1);
    return false;
  });
  return {
    entryId: payload.entryId,
    messages: [...canonicalMessages, ...optimisticTail],
    entryIds: [...payload.context.entryIds],
    compactedWork: payload.context.compactedWork ?? null,
  };
}
