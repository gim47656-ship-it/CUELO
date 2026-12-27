import { agent as runtime, carry } from "../native/agent";
/**
 * 업데이트 drain이 세션을 멈출 때 새 서버로 넘기는 상태. 대기열과 목표 이어 가기는 wrapper 메모리에만 있어, 기록하지 않으면
 * 서버 교체와 함께 사라진다. `pending-resume.json`에 세션별로 적고, 재개가 새 wrapper에 되돌린 뒤 재개 prompt를 보낸다.
 */
import { isDeepStrictEqual } from "node:util";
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
function carried(agent: DrainQueueAgent, lane: number): AgentMessage[] | undefined {
  const messages = new Set<AgentMessage>();
  const vm = runtime();
  for (let i = 0; ; ++i) {
    const source = vm.queue_source(lane, i);
    if (!source) break;
    const batch = source === 1 ? agent.peekLiveSteeredMessages()
      : source === 2 ? agent.peekDeliveringMessages("steering")
      : source === 3 ? agent.peekSteeringQueue()
      : source === 4 ? agent.peekDeliveringMessages("followUp") : agent.peekFollowUpQueue();
    for (const message of batch) messages.add(message);
  }
  const kept: AgentMessage[] = [];
  for (const message of messages) {
    if (!carry(message.role === "developer", isDisplayableQueuedMessage(message), isHiddenUserCompanion(message))) continue;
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
  const steering = carried(agent, 0);
  const followUp = carried(agent, 1);
  return { ...(steering ? { steering } : {}), ...(followUp ? { followUp } : {}) };
}

export function restoreQueue(agent: DrainQueueAgent, state: DrainState) {
  const vm = runtime();
  for (let i = 0; ; ++i) {
    const lane = vm.queue_restore(+!!state.steering, +!!state.followUp, i);
    if (!lane) return;
    if (lane === 1 && state.steering) agent.replaceQueue("steering", [...state.steering, ...agent.peekSteeringQueue()]);
    if (lane === 2 && state.followUp) agent.replaceQueue("followUp", [...state.followUp, ...agent.peekFollowUpQueue()]);
  }
}

export function isEmptyDrainState(state: DrainState): boolean {
  return !state.steering && !state.followUp && !state.goal;
}

/** The previous process may have delivered part of the queue before it could clear
 * the recovery file. Match each recorded submission once, never by text alone. */
export function undeliveredQueue(state: DrainState, messages: readonly AgentMessage[]): DrainState {
  const vm = runtime();
  const replay = vm.replay_open();
  const missing = (queued: AgentMessage) => {
    if (!("timestamp" in queued) || !("content" in queued)) return true;
    const index = messages.findLastIndex((message, i) =>
      message.role === queued.role && "timestamp" in message && message.timestamp === queued.timestamp
      && "content" in message
      && (queued.role !== "custom" || (message.role === "custom" && queued.customType === message.customType))
      && (queued.role !== "user" || (message.role === "user" && !!queued.steering === !!message.steering))
      && isDeepStrictEqual(message.content, queued.content) && !!vm.replay_claim(replay, i));
    return index < 0;
  };
  try {
    const steering = state.steering?.filter(missing);
    const followUp = state.followUp?.filter(missing);
    return { ...(steering?.length ? { steering } : {}), ...(followUp?.length ? { followUp } : {}) };
  } finally {
    vm.replay_free(replay);
  }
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
