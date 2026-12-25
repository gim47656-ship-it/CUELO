import { clientContract, hostInfo, type ClientContract, type HostInfo } from "./client-contract";
import { getRpcSessionInfos } from "./rpc-manager";
import { getRegistry } from "./rpc/registry";
import type { AgentSessionWrapper } from "./rpc/wrapper";
import { readArchivedIds } from "./session-archive";
import { isTrialSessionCwd, listAllSessions, mergeSessionLists } from "./session-reader";
import { skillExpansionToCommand } from "./slash-display";
import type { AskFormBlock } from "./ask-form/types";
import type { ExtensionUiRequest, SessionInfo } from "./types";

export const DEFAULT_RECENT_LIMIT = 20;
export const MAX_RECENT_LIMIT = 50;
const TITLE_CHARS = 200;
const MESSAGE_CHARS = 500;

export interface PendingUiSummary {
  id: string;
  method: string;
  title: string;
  message: string;
}

export interface InboxRunningSession {
  id: string;
  name: string | null;
  cwd: string;
  model: { id: string; provider: string } | null;
  isStreaming: boolean;
  isPromptRunning: boolean;
  waiting: boolean;
  pendingUiCount: number;
  /** One line of the first pending request, or null when nothing is pending. */
  pendingUiPreview: string | null;
  modified: string;
  /** Names the session until it gets a name of its own. */
  firstMessage: string;
}

export interface InboxWaitingSession {
  id: string;
  name: string | null;
  cwd: string;
  modified: string;
  firstMessage: string;
  pendingExtensionUiRequests: PendingUiSummary[];
}

export interface InboxRecentSession {
  id: string;
  name: string | null;
  cwd: string;
  modified: string;
  firstMessage: string;
}

export interface Inbox {
  host: HostInfo & ClientContract;
  running: InboxRunningSession[];
  waiting: InboxWaitingSession[];
  recent: InboxRecentSession[];
}

/** Cut to `max` characters without splitting a surrogate pair. */
function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max).replace(/[\uD800-\uDBFF]$/, "")}…` : trimmed;
}

function blocksText(blocks: AskFormBlock[]): string {
  return blocks.flatMap((block) => {
    if (block.kind === "text") return [block.spans.map((span) => span.text).join("")];
    if (block.kind === "list") return block.items.map((item) => item.map((span) => span.text).join(""));
    return [];
  }).join("\n");
}

export function summarizePendingUi(request: ExtensionUiRequest): PendingUiSummary {
  let title = "";
  let message = "";
  if (request.method === "ask") {
    title = request.questions[0]?.question ?? "";
    message = request.questions.slice(1).map((question) => question.question).join("\n");
  } else if (request.method === "form") {
    const { sections, cards = [] } = request.form;
    const lines = [
      ...sections.flatMap((section) => [section.title.map((span) => span.text).join(""), blocksText(section.blocks)]),
      ...cards.map((card) => blocksText(card.blocks)),
    ].join("\n").split("\n").map((line) => line.trim()).filter(Boolean);
    title = lines[0] ?? request.form.fields[0]?.name ?? "";
    message = lines.slice(1).join("\n");
  } else if (request.method === "custom") {
    title = request.lines.map((line) => Bun.stripANSI(line).trim()).find(Boolean) ?? "";
  } else {
    if ("title" in request) title = request.title;
    if ("message" in request) message = request.message;
  }
  return { id: request.id, method: request.method, title: clip(title, TITLE_CHARS), message: clip(message, MESSAGE_CHARS) };
}

export interface LiveSessionState {
  running: boolean;
  pendingUiCount: number;
}

/** Sessions that run or wait for the user, by id. The inbox and the global event stream both read this. */
export function liveSessionStates(): Map<string, LiveSessionState> {
  const states = new Map<string, LiveSessionState>();
  for (const [key, session] of getRegistry()) {
    if (!session.isAlive()) continue;
    const running = session.isRunning();
    const pendingUiCount = session.getPendingUiRequests().length;
    if (running || pendingUiCount > 0) states.set(session.sessionId || key, { running, pendingUiCount });
  }
  return states;
}

function recentLimit(value: string | null): number {
  const limit = value === null || !/^\d+$/.test(value) ? DEFAULT_RECENT_LIMIT : Number(value);
  return Math.min(limit, MAX_RECENT_LIMIT);
}

function firstMessageText(text: string): string {
  return clip(skillExpansionToCommand(text) ?? text, TITLE_CHARS);
}

export async function buildInbox(limit: string | null = null): Promise<Inbox> {
  const persisted = await listAllSessions();
  // Everything below is one synchronous read, so the three lists describe the same moment.
  const infos = mergeSessionLists(persisted, []);
  const byId = new Map<string, SessionInfo>(infos.map((info) => [info.id, info]));
  for (const info of getRpcSessionInfos()) byId.set(info.id, info);
  const wrappers = new Map<string, AgentSessionWrapper>();
  for (const [key, session] of getRegistry()) wrappers.set(session.sessionId || key, session);

  const running: InboxRunningSession[] = [];
  const waiting: InboxWaitingSession[] = [];
  const live = liveSessionStates();
  for (const [id, state] of live) {
    const session = wrappers.get(id)!;
    const info = byId.get(id);
    const base = { id, name: info?.name ?? null, cwd: session.cwd, modified: info?.modified ?? new Date().toISOString(), firstMessage: firstMessageText(info?.firstMessage ?? "") };
    const pending = session.getPendingUiRequests().map(summarizePendingUi);
    if (state.running) {
      const model = session.inner.model;
      running.push({
        ...base,
        model: model ? { id: model.id, provider: model.provider } : null,
        isStreaming: session.inner.isStreaming,
        isPromptRunning: session.isPromptRunning,
        waiting: pending.length > 0,
        pendingUiCount: pending.length,
        pendingUiPreview: pending.length ? pending[0].title || pending[0].message || pending[0].method : null,
      });
    }
    if (pending.length > 0) waiting.push({ ...base, pendingExtensionUiRequests: pending });
  }

  const archived = readArchivedIds();
  const recent: InboxRecentSession[] = [];
  const count = recentLimit(limit);
  if (count > 0) {
    const candidates = [...byId.values()]
      .filter((info) => !live.has(info.id) && !archived.has(info.id))
      .sort((a, b) => b.modified.localeCompare(a.modified));
    for (const info of candidates) {
      if (isTrialSessionCwd(info.cwd)) continue;
      recent.push({ id: info.id, name: info.name ?? null, cwd: info.cwd, modified: info.modified, firstMessage: firstMessageText(info.firstMessage) });
      if (recent.length === count) break;
    }
  }
  return { host: { ...hostInfo(), ...clientContract() }, running, waiting, recent };
}
