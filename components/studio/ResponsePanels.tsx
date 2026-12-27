"use client";

import { useLayoutEffect, useRef } from "react";
import { useI18n } from "@/hooks/useI18n";
import { useSoftKeyboardOpen } from "@/hooks/useViewportHeight";
import { usePhoneComposer } from "@/hooks/useIsMobile";
import { ExtensionCustomPanel, ExtensionDialog } from "../chat-window/ExtensionDialog";
import { QuestionInbox } from "../chat-window/QuestionInbox";
import type { useStudioQuestions } from "./questions";

type Props = NonNullable<ReturnType<typeof useStudioQuestions>["panels"]>;

// The center can move when either rail opens. Keep the panel above its
// composer without entering the Rust-owned tree or shrinking the rails.
function usePanelPosition() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const overlay = ref.current;
    const root = overlay?.closest<HTMLElement>(".studio-application");
    if (!overlay || !root) return;
    const measure = () => {
      const stage = root.querySelector<HTMLElement>("[data-ru=workspace] [data-ru=stage]");
      const compose = stage?.querySelector<HTMLElement>("[data-ru=compose]");
      overlay.hidden = !compose;
      if (!stage || !compose) return;
      const bounds = root.getBoundingClientRect();
      const center = stage.getBoundingClientRect();
      const edge = compose.getBoundingClientRect().top;
      overlay.style.left = `${center.left - bounds.left}px`;
      overlay.style.width = `${center.width}px`;
      overlay.style.bottom = `${bounds.bottom - edge}px`;
      overlay.style.maxHeight = `${Math.max(0, Math.min(center.height * 0.7, edge - center.top))}px`;
    };
    const sizes = new ResizeObserver(measure);
    const observe = () => {
      sizes.disconnect();
      nodes.disconnect();
      const workspace = root.querySelector<HTMLElement>("[data-ru=workspace]");
      const stage = workspace?.querySelector<HTMLElement>("[data-ru=stage]");
      const compose = stage?.querySelector<HTMLElement>("[data-ru=compose]");
      sizes.observe(root);
      if (stage) sizes.observe(stage);
      if (compose) sizes.observe(compose);
      // Observe structural changes, never streaming message contents.
      if (workspace) nodes.observe(workspace, { childList: true });
      else nodes.observe(root, { childList: true, subtree: true });
      if (stage) nodes.observe(stage, { childList: true });
      measure();
    };
    const nodes = new MutationObserver(observe);
    observe();
    return () => { sizes.disconnect(); nodes.disconnect(); };
  }, []);
  return ref;
}

// These surfaces keep ownership of form snapshots, explicit approvals,
// terminal input, and the mobile sheet. The Rune editor stays mounted.
export function ResponsePanels({ panel, inbox, custom, host, delivery, open, fold }: Props) {
  const { t } = useI18n();
  const floating = usePanelPosition();
  const closeButton = useRef<HTMLButtonElement>(null);
  const folded = useRef<Props["panel"]>(null);
  useLayoutEffect(() => {
    // First open belongs to ExtensionDialog's own focus policy (for
    // confirmation, Cancel). Reopening a retained panel does not remount it.
    if (open && !custom && folded.current === panel) closeButton.current?.focus({ preventScroll: true });
    folded.current = open ? null : panel;
  }, [open, custom, panel]);
  const mobile = usePhoneComposer();
  const keyboard = useSoftKeyboardOpen();
  return <>
    <div ref={floating} inert={!!custom} style={{ position: "absolute", zIndex: 80, minBlockSize: 0, overflow: "auto" }}>
      <div style={{ maxWidth: "var(--reading-measure)", margin: "0 auto", paddingInline: 16, background: "var(--bg)",
        boxShadow: "var(--shadow-float)", borderRadius: "var(--radius-surface)" }}>
        {panel && <div hidden={!open}>
          <button ref={closeButton} type="button" onClick={event => {
            fold();
            event.currentTarget.closest(".studio-application")?.querySelector<HTMLElement>("[data-ru=composer]")?.focus();
          }} style={{ display: "block", marginInlineStart: "auto", padding: 10 }}>
            {t("chat.close")}
          </button>
          <ExtensionDialog key={panel.id} request={panel} delivery={delivery}
            onRespond={(request, response) => { if (open && !custom && request === panel) host.respond(request, response); }}
            onActivity={host.notify} />
        </div>}
        {inbox.length > 0 && <QuestionInbox questions={inbox} onRespond={host.inbox}
          mobile={mobile} keyboardOpen={keyboard && mobile} />}
      </div>
    </div>
    {custom && <ExtensionCustomPanel request={custom} onInput={host.custom} />}
  </>;
}
