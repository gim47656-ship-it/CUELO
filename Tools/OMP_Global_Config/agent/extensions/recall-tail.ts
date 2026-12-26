import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

// core(pi-ai utils.ts `systemPromptCacheAnchor`)는 `<project-context>`나 `<memories>`로 시작하는 첫 블록 앞에 cache breakpoint를
// 건다. 그 뒤 블록과 대화는 바이트가 같아야 캐시가 이어진다. 첫 턴에는 회상이 코어 블록의 맨 끝에 오지만, 압축이나 재시작 뒤 머리말을 다시 만들면
// 같은 글이 기억 안내 블록 가운데로 들어간다. 자리가 바뀌면 다음 사용자 턴에서 대화 전체 캐시를 다시 쓰고 Opus 5.6은
// 앞 추론 블록까지 버린다(2026-12-22 실측: 하루 5회, 65만 토큰). 첫 턴과 같은 자리로 되돌려 바이트를 그대로 유지한다.
const MOVED_RECALL = /(?:^|\n\n)(<memories>\nThis agent has local Mnemopi long-term memory\.[\s\S]*?\n<\/memories>)(?=\n\n|$)/;

export function restoreTrailingRecall(systemPrompt: readonly string[]): string[] {
  // 다시 만든 머리말과 첫 턴의 바이트가 같도록 회상이 제자리에 있어도 블록 끝 공백은 똑같이 다듬는다.
  const blocks = systemPrompt.map((block) => block.trim()).filter((block) => block.length > 0);
  if (blocks.at(-1)?.startsWith("<memories>")) return blocks;
  const index = blocks.findIndex((block) => MOVED_RECALL.test(block));
  if (index < 0) return blocks;
  const recall = MOVED_RECALL.exec(blocks[index]!)![1]!;
  const rest = blocks[index]!.replace(MOVED_RECALL, "").trim();
  return [...blocks.slice(0, index), ...(rest ? [rest] : []), ...blocks.slice(index + 1), recall];
}

export default function recallTail(pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event) => ({ systemPrompt: restoreTrailingRecall(event.systemPrompt) }));
}
