import assert from "node:assert/strict";
import test from "node:test";
import { SUPER_MODE_HEADER, SUPER_MODE_MARKER, OPENAI_PERSISTENT_HEADER } from "./harness-contracts/super-mode";
import { composeDocumentPrompt } from "./document-attachments";
import { requestPreview } from "./request-preview";

const AUTONOMY = "[자율 진행] 전체 문제를 이해하고 가장 효과적인 방법으로 끝까지 해결해라. 구현과 작업 분할은 스스로 판단하고, 기존 동작을 지키며 실제 실행 결과로 검증해라. 통과한 검사는 반복하지 말고 미확인 사항은 밝혀라.\n\n";
const TASK = "표의 정렬을 고쳐 줘 🙂";

test("exact and stacked mode preambles give way to the request", () => {
  for (const prompt of [
    `${AUTONOMY}${TASK}`,
    `${SUPER_MODE_HEADER}\n\n${TASK}`,
    `${OPENAI_PERSISTENT_HEADER}\n\n${TASK}`,
    `${SUPER_MODE_HEADER}\n\n+persistent\n${TASK}`,
    `${AUTONOMY}${SUPER_MODE_HEADER}\n\n${TASK}`,
    `${SUPER_MODE_HEADER}\n\n${AUTONOMY}${TASK}`,
  ]) assert.equal(requestPreview(prompt), TASK);
});

test("plain, look-alike, quoted and empty-bodied text stays as written", () => {
  for (const text of [
    TASK,
    "+persistent",
    "[자율 진행] 내가 직접 쓴 안내\n\n본문",
    AUTONOMY.replace("끝까지", "천천히") + TASK,
    `> ${AUTONOMY}${TASK}`,
    `${SUPER_MODE_MARKER}\n직접 고친 문구\n\n${TASK}`,
    AUTONOMY,
    SUPER_MODE_HEADER,
  ]) assert.equal(requestPreview(text), text);
});

test("skill commands stay compact and attachment bodies stay out", () => {
  const skill = (args: string) => `<skill name="demo" location="/x/SKILL.md">\nReferences are relative to /x.\n\nbody\n</skill>\n\n${args}`;
  assert.equal(requestPreview(skill(`${AUTONOMY}${TASK}`)), `/skill:demo ${TASK}`);
  assert.equal(requestPreview(`${AUTONOMY}${skill(TASK)}`), `/skill:demo ${TASK}`);
  const docs = [{ name: "memo.txt", mimeType: "text/plain", size: 6, text: "SECRET" }] as const;
  assert.equal(requestPreview(composeDocumentPrompt(`${AUTONOMY}${TASK}`, docs)), TASK);
  assert.equal(requestPreview(composeDocumentPrompt("", docs)), "Attached: memo.txt");
});
