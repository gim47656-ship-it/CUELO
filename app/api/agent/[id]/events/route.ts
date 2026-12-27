import { Forward, Projection, requestEffect, RequestEffect, RequestFact, Route, Sync } from "@/lib/native/agent";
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

function toClientEvent(effect: Forward, event: AgentEvent): AgentEvent | null {
  if (effect === Forward.Skip) return null;
  if (effect === Forward.Progress) return toToolProgressEvent(event);
  if (effect === Forward.LoopEnd) {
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
  const view = searchParams.get("view");

  // Fast path: already-running session
  let session = liveSession(id);
  let savedFile: string | null = null;
  const route = entriesOnly ? Route.Entries : Route.Events;
  let action = requestEffect(route, RequestEffect.Done, session ? RequestFact.Live : 0);
  if (action === RequestEffect.Resolve) {
    savedFile = await resolveSessionPath(id);
    action = requestEffect(route, action, savedFile ? RequestFact.Found : 0);
    if (action === RequestEffect.Missing || !savedFile) {
      return new Response("Session not found", { status: 404 });
    }
    if (action === RequestEffect.Passive) {
      // Watching a saved session never boots it; a later real start attaches this stream below.
      if (getUpdateTurnAdmissionBlock(id)) return maintenanceRetry();
    } else if (action === RequestEffect.Start) {
      try {
        ({ session } = await startRpcSession(id, savedFile, undefined));
      } catch (error) {
        if (error instanceof UpdateTurnAdmissionError) return maintenanceRetry();
        return new Response("Failed to start agent", { status: 500 });
      }
    }
    action = requestEffect(route, action, 0);
  }
  if (action !== RequestEffect.Subscribe) throw new Error("Unexpected SSE action");

  // A client that left during the session start above never fires `abort` on a listener added
  // now, so its subscription would keep the session alive and buffer events nobody reads.
  if (req.signal?.aborted) return new Response(null, { status: 204 });
  const stream = createSseStream(deviceRequestSignal(req), {
    entries: entriesOnly,
    chat: view === "chat",
    pending: view === "pending",
    start(sse) {
      const subscription = sse.stream;
      if (entriesOnly) {
        // EventSource reuses the original URL; a reconnect cursor takes precedence.
        const knownEntry = searchParams.get("knownEntry");
        const cursor = req.headers.get("last-event-id") || (knownEntry !== null ? encodeURIComponent(knownEntry) : null);
        if (cursor) subscription.sync(Sync.Advance, cursor);
      }
      const encode = (data: AgentEvent, knownProjection?: Projection) => {
        // The chat consumes results at message_end, not at the two earlier
        // notifications. Project only emitted frames, never the SDK originals.
        const message = data.message as AgentMessage | undefined;
        const projection = knownProjection ?? subscription.project(data.type, message?.role === "assistant");
        if (projection === Projection.Skip) return;
        // Cumulative frames overwrite each other while queued. Strip the raw
        // delta only from the frame actually being sent, never from SDK data.
        if ((projection & Projection.HideDelta) && "assistantMessageEvent" in data) {
          const { assistantMessageEvent: _raw, ...wire } = data;
          data = wire;
        }
        if (projection === Projection.HideResult) data = { ...data, result: undefined };
        if ((projection & Projection.OmitOpaque) && message?.role === "assistant" && Array.isArray(message.content)) {
          data = { ...data, message: omitOpaqueReplayData(message) };
        }
        if (includeTiming) data = { ...data, serverEmittedAt: Date.now() };
        let snapshotCursor: string | undefined;
        let prefix = "";
        if (projection === Projection.Snapshot && typeof data.entryId === "string") {
          snapshotCursor = encodeURIComponent(data.entryId);
          prefix = `id: ${snapshotCursor}\n`;
        }
        // Only a delivered snapshot moves the cursor, so a dropped frame is sent again on the next sync.
        if (sse.send(data, prefix) && snapshotCursor !== undefined) subscription.sync(Sync.Advance, snapshotCursor);
      };
      const sendSnapshot = (entryId: string | null, context: () => unknown) => {
        if (entryId && subscription.sync(Sync.Changed, encodeURIComponent(entryId))) {
          encode({ type: "session_snapshot", sessionId: id, entryId, context: context() });
        }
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

      let coalescer: ReturnType<typeof createMessageUpdateCoalescer> | undefined;
      const replayedRequests: AgentEvent[] = [];
      const forward = (event: AgentEvent) => {
        const effect = subscription.forward(event.type, event.method, event.background, replayedRequests.length + 1);
        if (effect === Forward.Replay) {
          replayedRequests.push(event);
          return;
        }
        if (effect === Forward.Snapshot) return encode(event, Projection.Snapshot);
        if (effect === Forward.Start) return encode({ type: "agent_start" }, Projection.Full);
        const clientEvent = toClientEvent(effect, event);
        if (!clientEvent) return;
        if (!coalescer) {
          coalescer = createMessageUpdateCoalescer(encode, sse.end, () => sse.backlogged);
          sse.onClose(coalescer.close);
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
        subscription.sync(Sync.Attach);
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
      const connection = subscription.sync(Sync.Connect);
      if (connection === 1) {
        encode({ type: "connected", sessionId: id });
        const file = savedFile;
        // Sync the saved transcript from its last line, reading the whole file only when the
        // client's cursor is behind it.
        if (file) void (async () => {
          const leaf = await readSavedLeafId(file);
          if (leaf === null || !subscription.sync(Sync.Saved, leaf === undefined ? undefined : encodeURIComponent(leaf))) return;
          const saved = await readSavedSnapshot(file);
          // A start during the read has already synced from its live wrapper.
          if (saved && subscription.sync(Sync.Detached)) sendSnapshot(saved.entryId, () => saved.context);
        })().catch((error) => {
          console.error("[pi-web] saved session snapshot failed", error);
          // EventSource reconnects with the same cursor and retries the sync.
          if (subscription.sync(Sync.Detached)) sse.end();
        });
      } else if (current) {
        // Take the pending-ID snapshot after subscribing, then replay the latest
        // dialog. Both operations are synchronous.
        const inner = current.inner;
        const chat = connection === 3;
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
        for (let slot = subscription.sync(Sync.Question); slot; slot = subscription.sync(Sync.Question)) {
          forward({ ...replayedRequests[slot - 1], replayed: true });
        }
        replayedRequests.length = 0;
        if (connection === 2) syncLive(current);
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
