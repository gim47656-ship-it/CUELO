import { buildSessionContext, omitOpaqueReplayData, resolveSessionPath } from "@/lib/session-reader";
import type { AgentMessage } from "@/lib/types";
import { createMessageUpdateCoalescer, getRpcSession, startRpcSession, toToolProgressEvent, type AgentEvent } from "@/lib/rpc-manager";
import { isApiRequestAllowed } from "@/lib/request-security";
import { getUpdateMutationBlock, UpdateTurnAdmissionError } from "@/lib/update-maintenance";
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


// GET /api/agent/[id]/events - SSE stream of agent events
export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  if (!isApiRequestAllowed(req)) {
    return new Response("Untrusted API request", { status: 403 });
  }


  // Fast path: already-running session
  let session = getRpcSession(id);
  if (!session || !session.isAlive()) {
    const filePath = await resolveSessionPath(id);
    if (!filePath) {
      return new Response("Session not found", { status: 404 });
    }
    try {
      ({ session } = await startRpcSession(id, filePath, undefined));
    } catch (error) {
      if (error instanceof UpdateTurnAdmissionError) {
        // Native EventSource retries a valid stream that closes, not a 500.
        return new Response("retry: 1000\n\n", {
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
        });
      }
      return new Response("Failed to start agent", { status: 500 });
    }
  }

  const searchParams = new URL(req.url).searchParams;
  const includeTiming = searchParams.get("timing") === "1";
  const entriesOnly = searchParams.get("entries") === "1";
  const chatView = searchParams.get("view") === "chat";
  // A client that left during the session start above never fires `abort` on a listener added
  // now, so its subscription would keep the session alive and buffer events nobody reads.
  if (req.signal?.aborted) return new Response(null, { status: 204 });
  let cleanup: (closeController?: boolean) => void = () => {};
  const stream = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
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
        // Native EventSource retries reuse the original URL even after newer snapshots.
        const cursor = entriesOnly && data.type === "session_snapshot" && typeof data.entryId === "string"
          ? `id: ${encodeURIComponent(data.entryId)}\n` : "";
        const text = `${cursor}data: ${JSON.stringify(data)}\n\n`;
        controller.enqueue(encoder.encode(text));
      };

      const coalescer = createMessageUpdateCoalescer(encode);
      let replaying = true;
      let replayedDialog: AgentEvent | undefined;
      const replayedInbox: AgentEvent[] = [];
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
        // The client has one dialog slot. Replaying an older request first
        // would replace the newer card and discard edits to it.
        if (replaying && event.type === "extension_ui_request" && event.method !== "custom") {
          if (event.method === "form" && event.background === true) replayedInbox.push(event);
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
      const unsubscribe = session.onEvent(forward, { keepAlive: entriesOnly });
      replaying = false;

      // Take the pending-ID snapshot after subscribing, then replay the latest
      // dialog. Both operations are synchronous.
      const inner = session.inner;
      const chat = chatView && !entriesOnly;
      const pending = chat ? inner.agent.state?.pendingToolCalls : undefined;
      encode({
        type: "connected",
        sessionId: id,
        ...(chat ? { pendingToolCalls: [...(pending ?? [])], streaming: inner.isStreaming } : {}),
        ...(entriesOnly && inner.isStreaming ? { streaming: true } : {}),
        ...(!entriesOnly ? { pendingExtensionUiIds: session.getPendingExtensionUiIds() } : {}),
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
      for (const question of replayedInbox) forward({ ...question, replayed: true });
      if (replayedDialog) forward({ ...replayedDialog, replayed: true });
      if (entriesOnly) {
        const manager = session.inner.sessionManager;
        const entryId = manager.getLeafId();
        const lastEventId = req.headers.get("last-event-id");
        const unchanged = lastEventId
          ? entryId !== null && encodeURIComponent(entryId) === lastEventId
          : entryId === searchParams.get("knownEntry");
        if (entryId && !unchanged) {
          encode({
            type: "session_snapshot",
            sessionId: id,
            entryId,
            context: buildSessionContext(manager.getEntries() as never, entryId, {
              deferThinking: true,
              deferToolResultImages: true,
              cwd: session.cwd,
            }),
          });
        }
      }

      // Heartbeat every 30s to prevent server/proxy timeout (Next.js default ~120-150s)
      const heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(":\n\n"));
        } catch {
          // controller already closed
        }
      }, 30_000);
      let lastMaintenanceFrame = "";
      const maintenanceHeartbeat = setInterval(() => {
        try {
          const maintenance = getUpdateMutationBlock();
          const frame = maintenance ? `${maintenance.requestId}:${maintenance.phase}` : "";
          if (!maintenance || frame === lastMaintenanceFrame) return;
          lastMaintenanceFrame = frame;
          encode({
            type: "update_maintenance",
            requestId: maintenance.requestId,
            phase: maintenance.phase,
            stageHash: maintenance.stageHash,
          });
        } catch {
          // 공유 receipt를 읽지 못하면 ordinary SSE를 유지하고 worker 쪽 fail-closed 판정에 맡긴다.
        }
      }, 2_000);

      // Cleanup when client disconnects; abort and cancel both fire, so run it once. A cancelled
      // stream is already closed, so only the abort path closes the controller.
      let closed = false;
      cleanup = (closeController = true) => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        clearInterval(maintenanceHeartbeat);
        coalescer.close();
        unsubscribe();
        if (closeController) controller.close();
      };

      // Detect client disconnect via abort signal
      req.signal?.addEventListener("abort", () => cleanup());
    },
    cancel() {
      cleanup(false);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    },
  });
}
