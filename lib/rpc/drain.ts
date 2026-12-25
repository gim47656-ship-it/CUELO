/**
 * 업데이트 drain이 세션을 멈출 때 새 서버로 넘기는 상태. 대기열과 목표 이어 가기는 wrapper 메모리에만 있어, 기록하지 않으면
 * 서버 교체와 함께 사라진다. `pending-resume.json`에 세션별로 적고, 재개가 새 wrapper에 되돌린 뒤 재개 prompt를 보낸다.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isDisplayableQueuedMessage, isHiddenUserCompanion } from "@oh-my-pi/pi-coding-agent/session/queued-messages";

export interface DrainState {
  steering?: AgentMessage[];
  followUp?: AgentMessage[];
  /** drain 직전에 스스로 이어 가던 목표가 있었다. abort와 재기동이 목표를 일시 정지하므로 재개가 다시 켠다. */
  goal?: true;
}

export interface DrainQueueAgent {
  replaceQueue(queue: "steering" | "followUp", messages: readonly AgentMessage[]): void;
  peekLiveSteeredMessages(): readonly AgentMessage[];
  peekDeliveringMessages(queue: "steering" | "followUp"): readonly AgentMessage[];
  peekSteeringQueue(): readonly AgentMessage[];
  peekFollowUpQueue(): readonly AgentMessage[];
}

/** 사용자가 넣었거나 화면에 보이는 대기 메시지와 그에 딸린 숨은 첨부 안내만 옮긴다. 코어가 스스로 넣은 지시는 다시 만들어진다. */
function carried(messages: readonly AgentMessage[]): AgentMessage[] | undefined {
  const kept: AgentMessage[] = [];
  for (const message of new Set(messages)) {
    if (message.role === "developer" || !(isDisplayableQueuedMessage(message) || isHiddenUserCompanion(message))) continue;
    try {
      // 저장할 수 있는 사본. 한 메시지를 적지 못한다고 세션 정지 전체가 실패하면 안 된다.
      kept.push(JSON.parse(JSON.stringify(message)) as AgentMessage);
    } catch (error) {
      console.error("[update-drain] queued message cannot be saved:", error);
    }
  }
  return kept.length > 0 ? kept : undefined;
}

/** 모델이 받아 갔지만 아직 기록에 남지 않은 메시지까지, 전달 순서대로 읽는다. */
export function captureQueue(agent: DrainQueueAgent): DrainState {
  const steering = carried([...agent.peekLiveSteeredMessages(), ...agent.peekDeliveringMessages("steering"), ...agent.peekSteeringQueue()]);
  const followUp = carried([...agent.peekDeliveringMessages("followUp"), ...agent.peekFollowUpQueue()]);
  return { ...(steering ? { steering } : {}), ...(followUp ? { followUp } : {}) };
}

export function isEmptyDrainState(state: DrainState): boolean {
  return !state.steering && !state.followUp && !state.goal;
}

function parseMessages(value: unknown): AgentMessage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const messages = value.filter((entry): entry is AgentMessage => entry !== null && typeof entry === "object"
    && typeof entry.role === "string" && (typeof entry.content === "string" || Array.isArray(entry.content)));
  return messages.length > 0 ? messages : undefined;
}

export function parseDrainState(value: unknown): DrainState | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const steering = parseMessages(raw.steering);
  const followUp = parseMessages(raw.followUp);
  const state: DrainState = { ...(steering ? { steering } : {}), ...(followUp ? { followUp } : {}), ...(raw.goal === true ? { goal: true } : {}) };
  return isEmptyDrainState(state) ? null : state;
}
