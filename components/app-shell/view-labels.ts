import type { AuxiliaryDeckView } from "../workspace/AuxiliaryDeck";
import type { WorkspaceViewId } from "@/lib/workspace-layout";

/** Names of the workspace views for the palette, the rail and the inspector's tabs. */
export function getViewLabels(locale: string): Record<WorkspaceViewId, string> {
  return locale === "ko"
    ? { chat: "대화", process: "작업 과정", efficiency: "효율", subagents: "서브에이전트", files: "파일", resource: "계정과 모델", sidechat: "사이드챗", plugins: "플러그인", memory: "기억 추적" }
    : { chat: "Chat", process: "Process", efficiency: "Efficiency", subagents: "Subagents", files: "Files", resource: "Accounts and models", sidechat: "Side Chat", plugins: "Plugins", memory: "Memory trace" };
}

export function getInspectorViewLabels(viewLabels: Record<WorkspaceViewId, string>, turnLabel: string): Record<AuxiliaryDeckView, string> {
  return { ...viewLabels, turn: turnLabel };
}
