"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { mountStudio, warmStudio, type StudioAction, type StudioFrame, type StudioHandle } from "@/native/studio/bridge";
import type { Receipt } from "./composer";
import { workspaceViews } from "@/lib/startup-reads";
import { getClipboardFiles } from "@/lib/document-attachments";
import { useManualCopy } from "./CopySelection";
import { isAnswer } from "./questions";

export function isStudioEntry(view: string | null): boolean {
  return !workspaceViews.includes(view ?? "");
}

// The server preloads the two same-origin assets. Begin compiling while
// client modules and session data load, and report failure in the island.
let firstBoot = typeof window !== "undefined" && isStudioEntry(new URLSearchParams(window.location.search).get("view"))
  ? warmStudio().then(() => true, () => false) : undefined;

export function isStudioAction(action: unknown): action is StudioAction {
  if (!action || typeof action !== "object" || !("key" in action) || typeof action.key !== "string" || !("type" in action)) return false;
  const ticket = "ticket" in action && typeof action.ticket === "string" && action.ticket.length > 0 && action.ticket.length <= 256;
  switch (action.type) {
    case "open": case "back": case "new": case "reload": case "stop": return true;
    case "focus": return "focused" in action && typeof action.focused === "boolean";
    case "draft": return "text" in action && typeof action.text === "string";
    case "complete": return ticket && "kind" in action
      && (action.kind === "slash" || action.kind === "history" || action.kind === "file" || action.kind === "prompt")
      && "query" in action && typeof action.query === "string" && "quoted" in action && typeof action.quoted === "boolean"
      && "start" in action && typeof action.start === "number" && Number.isSafeInteger(action.start) && action.start >= 0
      && "end" in action && typeof action.end === "number" && Number.isSafeInteger(action.end) && action.end >= action.start;
    case "dismissFiles": return ticket;
    case "pick": return ticket && "command" in action && (action.command === "save" || action.command === "manage");
    case "send": return "text" in action && typeof action.text === "string" && "queue" in action && typeof action.queue === "boolean"
      && (!("steer" in action) || (typeof action.steer === "boolean" && (!action.steer || action.queue)))
      && ticket;
    case "tool": case "detail": return "id" in action && typeof action.id === "string";
    case "answer": return isAnswer(action);
    case "link": return "url" in action && typeof action.url === "string";
    default: return false;
  }
}

interface Props {
  frame: StudioFrame;
  revealInspector?: object;
  onAction: (action: StudioAction, takeDraft?: () => void) => Promise<Receipt> | void;
  openWorkspace: () => void;
  reconnect: () => void;
  onFiles?: (files: File[]) => void;
}

/** A single live native island. Coalesce bursts of SDK updates to the last
 * committed snapshot; editor changes go straight to draft storage instead. */
export function StudioCanvas({ frame, onAction, openWorkspace, reconnect, onFiles, revealInspector }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const ko = frame.locale === "ko";
  const { offer, selection } = useManualCopy(frame.active, ko);
  const latest = useRef({ frame, onAction, revealInspector, offer });
  const refresh = useRef<(() => void) | null>(null);
  const [attempt, retry] = useState(0);
  const [status, setStatus] = useState<"starting" | "ready" | "failed">("starting");
  useLayoutEffect(() => {
    latest.current = { frame, onAction, revealInspector, offer };
    refresh.current?.();
  }, [frame, onAction, revealInspector, offer]);

  useEffect(() => {
    const parent = container.current;
    if (!parent) return;
    // A retired StrictMode mount must not acquire a second island when its
    // asynchronous import finishes after a new mount has started.
    const host = document.createElement("div");
    host.className = "studio-host";
    parent.appendChild(host);
    let active = true;
    let island: StudioHandle | undefined;
    let scheduled: number | undefined;
    let urgentQueued = false;
    let begin: (() => void) | undefined;
    let last = latest.current.frame;
    // Consume a reveal only on publication. Later stream deltas or receipts
    // must not reopen the inspector after the user has closed it.
    let revealed: object | undefined;
    const outgoing = (frame: StudioFrame): StudioFrame => {
      const token = latest.current.revealInspector;
      if (token === revealed) return frame;
      revealed = token;
      return token ? { ...frame, openInspector: true } : frame;
    };
    const stop = () => {
      active = false;
      refresh.current = null;
      begin = undefined;
      if (scheduled !== undefined) window.clearTimeout(scheduled);
      const handle = island;
      island = undefined;
      try { handle?.unmount(); } finally { host.remove(); }
    };
    const fail = () => {
      if (!active) return;
      setStatus("failed");
      stop();
    };
    const flush = () => {
      urgentQueued = false;
      scheduled = undefined;
      if (!active || !island) return;
      const current = latest.current.frame;
      if (current === last) return;
      last = current;
      try { island.update(outgoing(current)); } catch { fail(); }
    };
    refresh.current = () => {
      const next = latest.current.frame;
      if (begin && (!next.loading || next.messages.length || next.error)) begin();
      if (!island || next === last || urgentQueued) return;
      // Native actions may synchronously commit React work. Never call back
      // into a borrowed Wasm workspace during its own event dispatch.
      const urgent = last.active !== next.active || last.question !== next.question || last.draftPatch !== next.draftPatch
        || last.running !== next.running || last.canQueue !== next.canQueue || last.canSend !== next.canSend
        || last.canSendFiles !== next.canSendFiles || latest.current.revealInspector !== revealed
        || last.completion !== next.completion || !next.running;
      if (scheduled !== undefined) {
        if (!urgent) return;
        window.clearTimeout(scheduled);
        scheduled = undefined;
      }
      if (urgent) {
        // Leave the borrowed workspace, but publish the selected conversation
        // before the next paint instead of adding a timer to every switch.
        urgentQueued = true;
        queueMicrotask(flush);
      } else scheduled = window.setTimeout(flush, 60);
    };
    const receive = (action: StudioAction, takeDraft?: () => void) => {
      if (!active || !isStudioAction(action)) return;
      // The renderer may still be showing the previous request while a
      // replacement frame waits for its flush, even if the SDK reused an ID.
      if (action.type === "answer" && last.question !== latest.current.frame.question) return;
      // Text also contains code and image destinations. Only actual links
      // emitted by the current Markdown renderer can request navigation.
      if (action.type === "link" && !Array.from(host.querySelectorAll("a[data-link]"))
        .some(node => node.getAttribute("data-link") === action.url)) return;
      const delivery = latest.current.onAction(action, takeDraft);
      if (!delivery) return;
      // A receipt is an event, not a projection. Do not coalesce it away
      // when another pane opens or two commands settle on the same frame.
      void delivery.then(receipt => {
        if (!active || !island) return;
        last = latest.current.frame;
        try { island.update(outgoing({ ...last, delivery: receipt })); } catch { fail(); }
      });
    };
    // Let module compilation and SDK reads race. Start with the newest
    // complete frame, not an obsolete empty inbox from the first render.
    const ready = firstBoot ?? warmStudio().then(() => true);
    firstBoot = undefined;
    void ready.then(started => {
      if (!active) return;
      if (!started) { fail(); return; }
      const mount = () => {
        if (scheduled !== undefined) window.clearTimeout(scheduled);
        scheduled = undefined;
        begin = undefined;
        void attach().catch(fail);
      };
      // A first paint of a blank list followed by the restored chat stalls
      // the same main thread that is receiving it. Skip that transient frame
      // on fast reads; a slow server must still leave navigation usable.
      const current = latest.current.frame;
      if (current.loading && !current.messages.length && !current.error) {
        begin = mount;
        scheduled = window.setTimeout(mount, 100);
      } else mount();
    }).catch(fail);
    async function attach() {
      last = latest.current.frame;
      const handle = await mountStudio(host, outgoing(last), receive, text => {
        return active && last.active === latest.current.frame.active && host.isConnected && latest.current.offer(text);
      });
      if (!active) { handle.unmount(); return; }
      island = handle;
      setStatus("ready");
      flush();
    }
    return stop;
  }, [attempt]);

  return (
    <div className="studio-stage" aria-label="CUELO">
      <div className="studio-island" ref={container}
        onPaste={event => {
          if (!(event.target instanceof HTMLTextAreaElement)) return;
          const files = getClipboardFiles(event.clipboardData);
          if (!files.length) return;
          event.preventDefault();
          onFiles?.(files);
        }}
        onDragOver={event => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
        onDrop={event => {
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          if (!frame.running) onFiles?.(Array.from(event.dataTransfer.files));
        }}
      />
      {status === "ready" && selection}
      {status !== "ready" && <div className="studio-start" role={status === "failed" ? "alert" : "status"}>
        <strong>CUELO</strong>
        <p>{status === "failed"
          ? ko ? "대화 화면을 열지 못했습니다. 작업 도구에서 대화를 이어갈 수 있습니다." : "The conversation view couldn’t start. Continue in the workspace."
          : ko ? "대화를 불러오는 중입니다." : "Loading conversations…"}</p>
        <div>
          {status === "failed" && <button type="button" onClick={() => { reconnect(); setStatus("starting"); retry(n => n + 1); }}>
            {ko ? "다시 시도" : "Try again"}
          </button>}
          <button type="button" onClick={openWorkspace}>{ko ? "작업 도구 열기" : "Open workspace"}</button>
        </div>
      </div>}
    </div>
  );
}
