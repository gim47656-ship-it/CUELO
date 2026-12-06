import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { TOOL_RUN_FIND_EVENT, TOOL_RUN_REVEAL_EVENT, type ToolRunGroupPlan, type ToolRunMember } from "@/lib/tool-run-summary";

type Translate = (key: string, params?: Record<string, string | number>) => string;
type StepMember = Extract<ToolRunMember, { kind: "step" }>;
type NoteMember = Extract<ToolRunMember, { kind: "note" }>;

export function formatRunDuration(ms: number, t: Translate): string {
  const total = Math.max(1, Math.round(ms / 1000));
  if (total < 60) return t("toolRunGroup.seconds", { seconds: total });
  return t("toolRunGroup.minutes", { minutes: Math.floor(total / 60), seconds: total % 60 });
}

/** The line text without the duration: `5 tools · File search 2 · … · Interim notes 3`. */
export function toolRunParts(group: ToolRunGroupPlan, t: Translate): string[] {
  const parts = group.kinds.map(({ kind, count }) => `${t(`toolRunGroup.kind.${kind}`)} ${count}`);
  if (group.noteCount > 0) parts.push(`${t("toolRunGroup.notes")} ${group.noteCount}`);
  return parts;
}

/**
 * A turn's tool calls and interim narration as one line that expands to the
 * existing rows. Failed calls and calls still waiting (a running tool, a
 * question) stay visible under the collapsed line. The transcript owns the
 * open state so a hand toggle survives the line moving as its turn settles; a
 * jump or in-chat find opens the group through DOM events.
 */
export function ToolRunGroup({ group, open: chosenOpen, onOpenChange, t, renderNote, renderStep }: {
  group: ToolRunGroupPlan;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  t: Translate;
  renderNote: (member: NoteMember) => ReactNode;
  /** `pinnedOnly` draws just the calls that stay visible under a collapsed line. */
  renderStep: (member: StepMember, pinnedOnly: boolean) => ReactNode;
}) {
  const [findOpen, setFindOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const bodyId = useId();
  const onOpenChangeRef = useRef(onOpenChange);
  useLayoutEffect(() => {
    onOpenChangeRef.current = onOpenChange;
  });

  // A layout effect so the listeners exist before the transcript's own layout
  // effect (a parent) dispatches to a group mounted in the same commit.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const onReveal = () => onOpenChangeRef.current(true);
    const onFind = (event: Event) => setFindOpen((event as CustomEvent<boolean>).detail === true);
    element.addEventListener(TOOL_RUN_REVEAL_EVENT, onReveal);
    element.addEventListener(TOOL_RUN_FIND_EVENT, onFind);
    return () => {
      element.removeEventListener(TOOL_RUN_REVEAL_EVENT, onReveal);
      element.removeEventListener(TOOL_RUN_FIND_EVENT, onFind);
    };
  }, []);

  const open = findOpen || chosenOpen;
  const pinned = open ? [] : group.members.filter((member): member is StepMember => member.kind === "step" && member.pinned.length > 0);
  const parts = toolRunParts(group, t);

  return (
    <div
      ref={ref}
      className="tool-run"
      data-open={open ? "true" : "false"}
      data-running={group.running ? "" : undefined}
      data-tool-run-items={group.foldedPositions.join(" ")}
    >
      <button
        type="button"
        className="tool-run-line"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        title={open ? t("toolRunGroup.collapse") : t("toolRunGroup.expand")}
        onClick={() => {
          setFindOpen(false);
          onOpenChange(!open);
        }}
      >
        <b>{t("toolRunGroup.tools", { count: group.toolCount })}</b>
        {parts.length > 0 && <span className="tool-run-parts">{` · ${parts.join(" · ")}`}</span>}
        {group.failedCount > 0 && <span className="tool-run-failed">{` · ${t("toolRunGroup.failed", { count: group.failedCount })}`}</span>}
        <span className="tool-run-grow" />
        {group.running
          ? <span className="tool-run-time">{t("toolRunGroup.running")}</span>
          : group.elapsedMs !== null && <span className="tool-run-time">{formatRunDuration(group.elapsedMs, t)}</span>}
        <span className="tool-run-chevron" aria-hidden="true">›</span>
      </button>
      {open ? (
        <div id={bodyId} className="tool-run-body">
          {group.members.map((member) => (member.kind === "note" ? renderNote(member) : renderStep(member, false)))}
        </div>
      ) : pinned.length > 0 && (
        <div className="tool-run-pinned">
          {pinned.map((member) => renderStep(member, true))}
        </div>
      )}
    </div>
  );
}
