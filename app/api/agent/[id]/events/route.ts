import { createSseStream } from "@/lib/rpc/sse";
import { buildSessionContext, omitOpaqueReplayData, resolveSessionPath } from "@/lib/session-reader";
import type { AgentMessage } from "@/lib/types";
import { createMessageUpdateCoalescer, getRpcSession, startRpcSession, toToolProgressEvent, watchRpcSessionStart, type AgentEvent, type AgentSessionWrapper } from "@/lib/rpc-manager";
import { deviceRequestSignal } from "@/lib/device-auth";
import { isApiRequestAllowed } from "@/lib/request-security";
import { getUpdateTurnAdmissionBlock, UpdateTurnAdmissionError } from "@/lib/update-maintenance";
import { readSavedLeafId, readSavedSnapshot } from "./cold-snapshot";
import { subscribeUpdateMaintenance } from "@/lib/maintenance-heartbeat";
import { toWireEvent } from "@oh-my-pi/pi-coding-agent/session/loop-end-wire";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";

export const dynamic = "force-dynamic";

const OMITTED_EVENT_TYPES = new Set(["turn_start", "turn_end"]);

function toClientEvent(event: AgentEvent): AgentEvent | null {
  if (OMITTED_EVENT_TYPES.has(event.type)) return null;
  // 실행 중 도구의 진행은 한 줄로 줄여 보낸다(args·누적 출력은 싣지 않는다). 도구마다 마지막 줄만 coalescer가 남긴다.
  if (event.type === "tool_execution_update") return toToolProgressEvent(event);
  if (event.type === "message_update") {
    const clientEvent = { ...event };
    delete clientEvent.assistantMessageEvent;
    return clientEvent;
  }
  if (event.type === "agent_end" || event.type === "agent_pause") {
    const wire = toWireEvent(event as AgentSessionEvent);
    const end = wire as Extract<typeof wire, { type: "agent_end" }>;
    return {
      type: end.type,
      isTerminal: end.isTerminal,
      yielded: end.yielded,
      ...(end.awaitingAsyncWork ? { awaitingAsyncWork: true } : {}),
    };
  }
  return event;
}

function liveSession(id: string): AgentSessionWrapper | undefined {
  const session = getRpcSession(id);
  return session?.isAlive() ? session : undefined;
}

// Native EventSource retries a valid stream that closes, not a 500.
const maintenanceRetry = () => new Response("retry: 1000\n\n", {
  headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
});


// GET /api/agent/[id]/events - SSE stream of agent events
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (!isApiRequestAllowed(req)) {
    return new Response("Untrusted API request", { status: 403 });
  }

  const searchParams = new URL(req.url).searchParams;
  const includeTiming = searchParams.get("timing") === "1";
  const entriesOnly = searchParams.get("entries") === "1" || searchParams.get("entriesOnly") === "1";
  const chatView = searchParams.get("view") === "chat";

  // Fast path: already-running session
  let session = liveSession(id);
  let savedFile: string | null = null;
  if (!session) {
    savedFile = await resolveSessionPath(id);
    if (!savedFile) {
      return new Response("Session not found", { status: 404 });
    }
    if (entriesOnly) {
      // Watching a saved session never boots it; a later real start attaches this stream below.
      if (getUpdateTurnAdmissionBlock(id)) return maintenanceRetry();
    } else {
      try {
        ({ session } = await startRpcSession(id, savedFile, undefined));
      } catch (error) {
        if (error instanceof UpdateTurnAdmissionError) return maintenanceRetry();
        return new Response("Failed to start agent", { status: 500 });
      }
    }
  }

  // A client that left during the session start above never fires `abort` on a listener added
  // now, so its subscription would keep the session alive and buffer events nobody reads.
  if (req.signal?.aborted) return new Response(null, { status: 204 });
  const stream = createSseStream(deviceRequestSignal(req), {
    start(sse) {
      const knownEntry = searchParams.get("knownEntry");
      // Encoded id of the newest snapshot this client holds. Native EventSource retries reuse the
      // original URL even after newer snapshots, so Last-Event-ID wins over knownEntry.
      let cursor = req.headers.get("last-event-id") || (knownEntry !== null ? encodeURIComponent(knownEntry) : null);
      const encode = (data: AgentEvent) => {
        // The chat consumes results at message_end, not at the two earlier
        // notifications. Project only emitted frames, never the SDK originals.
        if (chatView) {
          if (data.type === "tool_execution_end") {
            data = { ...data, result: undefined };
          } else if (data.type === "message_start" || data.type === "message_update" || data.type === "message_end") {
            const message = data.message as AgentMessage | undefined;
            if (data.type === "message_start" && message?.role !== "assistant") return;
            if (message?.role === "assistant" && Array.isArray(message.content)) {
              data = { ...data, message: omitOpaqueReplayData(message) };
            }
          }
        }
        if (includeTiming) data = { ...data, serverEmittedAt: Date.now() };
        let snapshotCursor: string | undefined;
        let prefix = "";
        if (entriesOnly && data.type === "session_snapshot" && typeof data.entryId === "string") {
          snapshotCursor = encodeURIComponent(data.entryId);
          prefix = `id: ${snapshotCursor}\n`;
        }
        // Only a delivered snapshot moves the cursor, so a dropped frame is sent again on the next sync.
        if (sse.send(data, prefix) && snapshotCursor !== undefined) cursor = snapshotCursor;
      };
      const sendSnapshot = (entryId: string | null, context: () => unknown) => {
        if (entryId && encodeURIComponent(entryId) !== cursor) encode({ type: "session_snapshot", sessionId: id, entryId, context: context() });
      };
      const syncLive = (live: AgentSessionWrapper) => {
        const manager = live.inner.sessionManager;
        const entryId = manager.getLeafId();
        sendSnapshot(entryId, () => buildSessionContext(manager.getEntries() as never, entryId, {
          deferThinking: true,
          deferToolResultImages: true,
          cwd: live.cwd,
        }));
      };

      const coalescer = createMessageUpdateCoalescer(encode, sse.end, () => sse.backlogged);
      sse.onClose(coalescer.close);
      let replaying = true;
      let replayedDialog: AgentEvent | undefined;
      const replayAll = searchParams.get("view") === "pending";
      const replayedRequests: AgentEvent[] = [];
      const forward = (event: AgentEvent) => {
        // The entries stream stays open for the selected view after the main stream's idle
        // grace, so it also carries a bare run start that lets that view re-attach.
        const clientEvent = entriesOnly
          ? (event.type === "session_snapshot" ? event : event.type === "agent_start" ? { type: "agent_start" } : null)
          : (event.type === "session_snapshot" ? null : toClientEvent(event));
        if (!clientEvent) return;
        if (entriesOnly) {
          encode(clientEvent);
          return;
        }
        // The web client has one dialog slot. Only explicit pending-request readers
        // need every foreground dialog alongside the inbox forms.
        if (replaying && event.type === "extension_ui_request" && event.method !== "custom") {
          if (replayAll || (event.method === "form" && event.background === true)) replayedRequests.push(event);
          else replayedDialog = event;
          return;
        }
        if (includeTiming) {
          coalescer.push({
            ...clientEvent,
            serverObservedAt: Date.now(),
            streamEventType: (event.assistantMessageEvent as { type?: string } | undefined)?.type,
          });
          return;
        }
        coalescer.push(clientEvent);
      };
      let attached: AgentSessionWrapper | undefined;
      let detach: (() => void) | undefined;
      sse.onClose(() => detach?.());
      const attach = (live: AgentSessionWrapper): boolean => {
        detach?.();
        detach = undefined;
        attached = live;
        const dispose = live.onEvent(forward, { keepAlive: entriesOnly });
        if (sse.closed) {
          dispose();
          return false;
        }
        detach = dispose;
        return true;
      };
      if (entriesOnly) {
        // Every later start of this id (a prompt, background run, external command or restart)
        // registers here before it can emit, so its agent_start and snapshots reach this stream.
        sse.onClose(watchRpcSessionStart(id, (next) => {
          if (next === attached || sse.closed || !attach(next)) return;
          if (next.inner.isStreaming) encode({ type: "agent_start" });
          syncLive(next);
        }));
      }
      // The session may have started while this request resolved its file.
      const current = session ?? liveSession(id);
      if (current && !attach(current)) return;
      replaying = false;
      if (!current) {
        encode({ type: "connected", sessionId: id });
        const file = savedFile;
        // Sync the saved transcript from its last line, reading the whole file only when the
        // client's cursor is behind it.
        if (file) void (async () => {
          const leaf = await readSavedLeafId(file);
          if (leaf === null || (leaf !== undefined && encodeURIComponent(leaf) === cursor) || sse.closed || attached) return;
          const saved = await readSavedSnapshot(file);
          // A start during the read has already synced from its live wrapper.
          if (saved && !sse.closed && !attached) sendSnapshot(saved.entryId, () => saved.context);
        })().catch((error) => {
          console.error("[pi-web] saved session snapshot failed", error);
          // EventSource reconnects with the same cursor and retries the sync.
          if (!attached) sse.end();
        });
      } else {
        // Take the pending-ID snapshot after subscribing, then replay the latest
        // dialog. Both operations are synchronous.
        const inner = current.inner;
        const chat = chatView && !entriesOnly;
        const pending = chat ? inner.agent.state?.pendingToolCalls : undefined;
        encode({
          type: "connected",
          sessionId: id,
          ...(chat ? { pendingToolCalls: [...(pending ?? [])], streaming: inner.isStreaming } : {}),
          ...(entriesOnly && inner.isStreaming ? { streaming: true } : {}),
          ...(!entriesOnly ? { pendingExtensionUiIds: current.getPendingExtensionUiIds() } : {}),
        });
        if (chat && inner.isStreaming) {
          const message = inner.agent.state?.streamMessage;
          if (message?.role === "assistant") encode({ type: "message_update", message });
          if (pending?.size) {
            // The SDK also retains updates for returned background calls. Only
            // replay calls still in flight, including quiet tools with no update.
            const updates = new Map(inner.activeToolExecutionUpdates?.().map(update => [update.toolCallId, update]));
            const names = new Map<string, string>();
            const messages = inner.messages;
            for (let i = messages.length - 1; i >= 0 && names.size < pending.size; i--) {
              const item = messages[i];
              if (item.role !== "assistant") continue;
              for (const block of item.content) {
                if (block.type === "toolCall" && pending.has(block.id) && !names.has(block.id)) names.set(block.id, block.name);
              }
            }
            for (const toolCallId of pending) {
              const update = updates.get(toolCallId);
              const toolName = update?.toolName ?? names.get(toolCallId);
              if (toolName) encode({ type: "tool_execution_start", toolCallId, toolName });
              if (update) {
                const progress = toToolProgressEvent(update);
                if (progress) encode(progress);
              }
            }
          }
        }
        for (const question of replayedRequests) forward({ ...question, replayed: true });
        if (replayedDialog) forward({ ...replayedDialog, replayed: true });
        if (entriesOnly) syncLive(current);
      }

      // Heartbeat every 30s to prevent server/proxy timeout (Next.js default ~120-150s)
      if (sse.closed) return;
      const heartbeat = setInterval(sse.heartbeat, 30_000);
      sse.onClose(() => clearInterval(heartbeat));
      // One process-wide 2s receipt poll serves every open stream; each stream still gets each new phase once.
      sse.onClose(subscribeUpdateMaintenance((maintenance) => encode({
        type: "update_maintenance",
        requestId: maintenance.requestId,
        phase: maintenance.phase,
        stageHash: maintenance.stageHash,
      })));
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "close",
    },
  });
}
