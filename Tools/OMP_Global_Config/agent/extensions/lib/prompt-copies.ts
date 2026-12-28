// The publish workflow loads this file with no packages installed (.github/workflows/publish-public.yml), so it imports only node modules.
import { join } from "node:path";

const HEADER = /^<!-- source-fingerprint: ([0-9a-f]+) -->\r?\n/;

/** 원문 지문. 줄바꿈 차이와 앞뒤 공백은 무시한다. 사본 갱신 시 이 값을 사본 첫 줄에 적는다. */
export function sourceFingerprint(text: string): string {
  return Bun.hash(text.replace(/\r\n/g, "\n").trim()).toString(16);
}

/** 사본이 현재 원문에서 만든 것이면 본문을, 아니면 undefined를 돌려준다. */
export function freshCopy(source: string, copy: string): string | undefined {
  const header = HEADER.exec(copy);
  if (!header || header[1] !== sourceFingerprint(source)) return undefined;
  return copy.slice(header[0].length).trim();
}

export interface CompactTarget {
  source: string;
  copy: string;
  open: string;
  close: string;
}

export const TARGETS: readonly CompactTarget[] = [
  // 코어는 전역 AGENTS.md를 <file path="…"> 안에 싣고 표 공백을 다듬는다. 경로 태그로 찾아 본문만 바꾼다.
  { source: "AGENTS.md", copy: "prompt-copies/AGENTS.en.md", open: `<file path="${join(import.meta.dir, "../../AGENTS.md")}">`, close: "</file>" },
  { source: "RULES.md", copy: "prompt-copies/RULES.en.md", open: "<generic-rules>", close: "</generic-rules>" },
];
