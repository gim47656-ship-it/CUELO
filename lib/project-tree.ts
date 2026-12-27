import { readColdTransiently } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import type { BranchPreview } from "@/lib/types";
import { getDocumentPromptUserMessage } from "@/lib/document-attachments";
import { projectBranches } from "../native/server/engine";

// BranchNavigator still traverses recursively, so keep the response tree shallow.
export const MAX_PROJECTED_TREE_DEPTH = 200;
const MAX_BRANCH_PREVIEW_LENGTH = 40;

type ProjectableEntry = {
  id: string;
  type: string;
  parentId: string | null;
  timestamp: string;
  message?: unknown;
};

type ProjectedNode = {
  entry: ProjectableEntry;
  children: ProjectedNode[];
  label?: string;
  compressedEntryIds?: string[];
  branchPreview?: BranchPreview;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function appendPreviewText(current: string, value: unknown): string {
  if (typeof value !== "string" || current.length > MAX_BRANCH_PREVIEW_LENGTH) return current;
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) return current;
  const separator = current ? " " : "";
  const prefix = current + separator;
  if (prefix.length >= MAX_BRANCH_PREVIEW_LENGTH + 1) {
    return prefix.slice(0, MAX_BRANCH_PREVIEW_LENGTH + 1);
  }
  const remaining = MAX_BRANCH_PREVIEW_LENGTH + 1 - prefix.length;
  return prefix + normalized.slice(0, remaining);
}

function previewForEntry(entry: ProjectableEntry): BranchPreview | undefined {
  if (entry.type !== "message" || !isRecord(entry.message) || typeof entry.message.role !== "string") {
    return undefined;
  }

  const { message } = entry;
  const content = readColdTransiently(() => message.content);
  let text = "";
  let hasImage = false;
  if (typeof content === "string") {
    text = appendPreviewText(text, getDocumentPromptUserMessage(content));
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === "image") hasImage = true;
      if (block.type === "text" && typeof block.text === "string") {
        text = appendPreviewText(text, getDocumentPromptUserMessage(block.text));
      }
      if (text.length > MAX_BRANCH_PREVIEW_LENGTH) break;
    }
  }

  if (text.length > MAX_BRANCH_PREVIEW_LENGTH) {
    text = text.slice(0, MAX_BRANCH_PREVIEW_LENGTH) + "…";
  } else if (!text) {
    text = hasImage
      ? "[image]"
      : entry.message.role === "assistant"
        ? "[assistant]"
        : "message";
  }

  const role = entry.message.role === "user" || entry.message.role === "assistant"
    ? entry.message.role
    : undefined;
  return { ...(role ? { role } : {}), text };
}

// The client reads only identity and the message role from a tree entry; the
// label comes from branchPreview. Copying whole entries resent every message
// body on the branch points (over 0.5 MB for one session), so keep the skeleton.
function slimEntry(entry: ProjectableEntry): ProjectableEntry {
  const { id, type, parentId, timestamp } = entry;
  return {
    id,
    type,
    parentId,
    timestamp,
    ...(isRecord(entry.message) && typeof entry.message.role === "string"
      ? { message: { role: entry.message.role } }
      : {}),
  };
}

/**
 * Project the session tree into the shallow navigation tree sent to the client.
 * Keeps roots, branch points, and leaves while contracting single-child chains
 * without recursive traversal. Contracted entry IDs are attached to the next
 * visible node so the UI can still recognize an active leaf inside the chain.
 */
export function projectTreeForResponse(
  entries: readonly ProjectableEntry[], getLabel: (id: string) => string | undefined
): ProjectedNode[] {
  const n = entries.length;
  const positions = new Map<string, number>();
  for (let i = 0; i < n; i++) positions.set(entries[i].id, i);
  const parents = new Uint32Array(n);
  const times = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const { id, parentId, timestamp } = entries[i];
    parents[i] = positions.size !== n && positions.get(id) !== i ? n + 1
      : parentId == null || parentId === id ? n : positions.get(parentId) ?? n;
    times[i] = Date.parse(timestamp);
  }
  const result = projectBranches(parents, times, MAX_PROJECTED_TREE_DEPTH);
  const order = result.subarray(1, result[0] + 1);
  const plan = result.subarray(result[0] + 1);
  const destinations: ProjectedNode[][] = [[]];
  for (let offset = 0; offset < plan.length; offset += 3) {
    const parent = plan[offset], first = plan[offset + 1], last = plan[offset + 2];
    const source = entries[order[last]];
    const compressedEntryIds: string[] = [];
    let branchPreview: BranchPreview | undefined;
    for (let i = first; i <= last; i++) {
      const entry = entries[order[i]];
      if (i < last) compressedEntryIds.push(entry.id);
      branchPreview ??= previewForEntry(entry);
    }
    const children: ProjectedNode[] = [];
    destinations[parent].push({
      entry: slimEntry(source), children, label: getLabel(source.id),
      ...(compressedEntryIds.length ? { compressedEntryIds } : {}),
      ...(branchPreview ? { branchPreview } : {}),
    });
    destinations.push(children);
  }
  return destinations[0];
}
