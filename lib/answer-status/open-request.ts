import type { AgentMessage, OpenRequestEvidence, ToolResultMessage, TrackerTodoRecords } from "@/lib/types";
import { countToolCallBlocks } from "@/lib/message-display";
import { continuesRequest } from "./delivery";
import { collectPriorCiHeads, collectTurnBlocks, summarizeRequest } from "./turn-summary";
import { checkIdentity } from "./work-flow";

/** 같은 가지의 원 기록. 화면에 실리지 않는 tracker 변경도 기록 순서대로 읽는다. */
export type RequestItem = { message: AgentMessage; entryId: string } | { trackerTodo: unknown[] };

/**
 * 압축 경계를 가로지르는 요청을 서버의 전체 기록으로 한 번 판정한다. 호출과 결과, job 완료가 경계 양쪽에
 * 있어도 기존 분류기에 함께 들어간다. 다음 실제 사용자 요청 전까지만 읽고, 결과는 화면의 끝 메시지 ID에 묶는다.
 */
export function readOpenRequest(
  hidden: readonly RequestItem[],
  displayed: readonly RequestItem[],
  cwd?: string,
): OpenRequestEvidence | null {
  if (hidden.length === 0) return null;
  const messages: (AgentMessage & TrackerTodoRecords)[] = [];
  const append = (item: RequestItem) => {
    if ("message" in item) {
      messages.push(item.message);
    } else {
      const last = messages.at(-1);
      if (last) messages[messages.length - 1] = { ...last, trackerTodos: [...(last.trackerTodos ?? []), item.trackerTodo] };
    }
  };
  let opener = -1;
  for (const item of hidden) {
    if ("message" in item && item.message.role === "user" && !continuesRequest(item.message)) opener = messages.length;
    append(item);
  }
  const hiddenEnd = messages.length;
  let throughEntryId: string | null = null;
  for (const item of displayed) {
    if ("message" in item) {
      if (item.message.role === "user" && !continuesRequest(item.message)) break;
      throughEntryId = item.entryId;
    }
    append(item);
  }
  if (throughEntryId === null) return null;
  const toolResults = new Map<string, ToolResultMessage>();
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (message.role !== "toolResult") continue;
    // The open request reads each result several times. Snapshot just its
    // hidden portion once; prior CI lookups can read older results on demand.
    const result = index > opener && index < hiddenEnd ? { ...message } : message;
    toolResults.set(message.toolCallId, result);
  }
  const prior = collectPriorCiHeads(messages, toolResults, opener + 1);
  const { files, checks, remaining, span, flow } = summarizeRequest(messages, toolResults, opener + 1, messages.length, cwd, prior);
  if (flow.steps.length === 0 && remaining === null) return null;

  // 판정이 끝난 뒤에만 본문과 실행 폴더를 생략한다. 같은 폴더에서 같은 명령을 다시 돌린 검사 묶음은 그 둘을 드러내지 않는
  // 순번 식별자로 보존한다. stages는 steps의 같은 사건을 가리키므로 이 변경은 두 표현 모두에 적용된다.
  const commands = new Map<string, string>();
  for (const step of flow.steps) {
    if (!("command" in step)) continue;
    const identity = checkIdentity(step);
    let key = commands.get(identity);
    if (key === undefined) {
      key = String(commands.size);
      commands.set(identity, key);
    }
    step.commandKey = key;
    step.command = "";
    delete step.cwd;
  }
  for (const check of checks) check.command = "";
  return {
    throughEntryId,
    hiddenToolCalls: countToolCallBlocks(collectTurnBlocks(messages, opener + 1, hiddenEnd)),
    summary: { files, checks, remaining, span, flow },
    ciHeads: collectPriorCiHeads(messages, toolResults, messages.length, opener + 1, prior),
  };
}
