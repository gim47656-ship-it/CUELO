import { workbench } from "@/lib/native/workbench";
import type { AgentMessage, CompactedWork } from "@/lib/types";
import type { AgentEvent, SessionData, SessionSnapshotPayload } from "./types";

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
  if (typeof payload.entryId !== "string" || !payload.context
    || !Array.isArray(payload.context.messages) || !Array.isArray(payload.context.entryIds)) return null;
  const canonical = payload.context.messages;
  const vm = workbench();
  const tracked = vm.snapshot(typeof payload.sessionId === "string" && payload.sessionId === sessionId,
    !!payload.entryId, payload.entryId === knownEntryId, canonical.length, payload.context.entryIds.length,
    currentMessages.length, currentEntryIds.length);
  if (tracked < 0) return null;
  const messages = canonical.slice();
  if (tracked < currentMessages.length) {
    // Only keys that actually occur in the optimistic tail can affect its
    // reconciliation. In particular a prompt never hashes prior tool output.
    const counts = new Map<string, { recorded: number; prior: number; ordinal: number }>();
    const roles = new Set<AgentMessage["role"]>();
    const keys: string[] = [];
    for (let i = tracked; i < currentMessages.length; i++) {
      const message = currentMessages[i];
      const key = snapshotMessageKey(message);
      roles.add(message.role);
      keys.push(key);
      counts.set(key, { recorded: 0, prior: 0, ordinal: 0 });
    }
    const count = (source: readonly AgentMessage[], length: number, field: "recorded" | "prior") => {
      for (let i = 0; i < length; i++) {
        if (!roles.has(source[i].role)) continue;
        const match = counts.get(snapshotMessageKey(source[i]));
        if (match) match[field]++;
      }
    };
    count(canonical, canonical.length, "recorded");
    count(currentMessages, tracked, "prior");
    for (let i = 0; i < keys.length; i++) {
      const match = counts.get(keys[i])!;
      if (vm.unmatched(match.recorded, match.prior, match.ordinal++)) messages.push(currentMessages[tracked + i]);
    }
  }
  return {
    entryId: payload.entryId,
    messages,
    entryIds: [...payload.context.entryIds],
    compactedWork: payload.context.compactedWork ?? null,
  };
}

/**
 * Whether a transcript answer was read after `entryId` was recorded. Entries are only appended and the tree lists
 * all of them, also those that compaction or another branch keeps out of the messages.
 */
export function transcriptIncludesEntry(data: Pick<SessionData, "tree" | "leafId">, entryId: string | null): boolean {
  if (entryId === null || data.leafId === entryId) return true;
  const pending = [...data.tree];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.entry.id === entryId || node.compressedEntryIds?.includes(entryId)) return true;
    for (const child of node.children) pending.push(child);
  }
  return false;
}

/**
 * Messages this view gained while a transcript read was in flight and which that answer does not contain yet.
 * Events and sends only append, so anything but an extension of `before` is a different view: null.
 */
export function messagesAddedDuringRead(
  read: readonly AgentMessage[],
  before: readonly AgentMessage[],
  now: readonly AgentMessage[],
): AgentMessage[] | null {
  if (now === before) return [];
  if (now.length < before.length || before.some((message, index) => now[index] !== message)) return null;
  const added = now.slice(before.length);
  if (added.length === 0) return added;
  // An optimistic prompt has this device's clock and may differ in its images. Other recorded copies may defer
  // thinking and images, but keep the time the event carried.
  const keyOf = (message: AgentMessage) => message.role === "user" ? `user:${extractMessageText(message)}`
    : message.timestamp === undefined ? null
    : `${message.role}:${message.timestamp}:${message.role === "toolResult" ? message.toolCallId : ""}`;
  // Short prompts repeat, so only copies beyond those already shown stand for an added message.
  const unclaimed = new Map<string, number>();
  const keys = added.map(keyOf);
  for (const key of keys) if (key !== null) unclaimed.set(key, 0);
  const count = (messages: readonly AgentMessage[], by: number) => {
    for (const message of messages) {
      const key = keyOf(message);
      const seen = key === null ? undefined : unclaimed.get(key);
      if (key !== null && seen !== undefined) unclaimed.set(key, seen + by);
    }
  };
  count(read, 1);
  count(before, -1);
  // Entries are recorded in order: one that was read means everything before it was too.
  let firstUnread = 0;
  keys.forEach((key, index) => {
    if (key === null) return;
    const left = (unclaimed.get(key) ?? 0) - 1;
    unclaimed.set(key, left);
    if (left >= 0) firstUnread = index + 1;
  });
  return added.slice(firstUnread);
}
