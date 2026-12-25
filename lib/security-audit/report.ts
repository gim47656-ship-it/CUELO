import { CHECKS, SEVERITIES, countSeverities, type AuditRecord } from "./types";
import { SEVERITY_LABELS, STATE_LABELS, STATUS_LABELS } from "./labels";

const kst = (iso: string) => new Date(iso).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", hour12: false });
/** Site-controlled text must not become Markdown structure. */
const inline = (value: string) => value.replace(/\s+/g, " ").replace(/[\\`*_[\]<>|#]/g, "\\$&");
const code = (value: string) => `\`\`\`text\n${value.replaceAll("```", "'''")}\n\`\`\``;

export function buildReport(record: AuditRecord): string {
  const counts = countSeverities(record.findings);
  const unfinished = record.checks.filter((check) => check.state === "error");
  const lines = [
    `# 보안점검 보고서: ${inline(record.project)}`, "",
    `- 점검 번호: ${record.id}`,
    `- 상태: ${STATUS_LABELS[record.status]}`,
    `- 모드: ${record.mode}`,
    `- 시작: ${kst(record.startedAt)}`,
    `- 종료: ${record.finishedAt ? kst(record.finishedAt) : "-"}`,
    `- 대상: ${record.targets.map(inline).join(", ")}`,
    `- 보낸 요청: ${record.requests}회`, "",
  ];
  if (record.error) lines.push(`점검을 끝내지 못한 이유: ${inline(record.error)}`, "");
  lines.push("## 요약", "", "| 심각도 | 개수 |", "| --- | ---: |", ...SEVERITIES.map((severity) => `| ${SEVERITY_LABELS[severity]} | ${counts[severity]} |`), "");
  if (unfinished.length) lines.push(`끝내지 못한 항목이 ${unfinished.length}개 있어, 발견 사항이 없는 부분도 안전하다고 볼 수 없습니다.`, "");
  if (record.comparison) lines.push(
    `지난 점검(${record.comparison.previousId})과 비교하면 새로 나온 문제는 ${record.findings.filter((finding) => finding.isNew).length}건, 더는 나오지 않는 문제는 ${record.comparison.resolved.length}건입니다.`, "",
    ...record.comparison.resolved.map((finding) => `- 해결: ${inline(finding.title)} (${inline(finding.target)})`), "",
  );
  lines.push("## 점검 항목", "", "| 항목 | 결과 | 비고 |", "| --- | --- | --- |",
    ...record.checks.map((check) => `| ${CHECKS.find((entry) => entry.id === check.id)?.label ?? check.id} | ${STATE_LABELS[check.state]} | ${inline(check.note ?? "")} |`), "");
  lines.push("## 발견 사항", "");
  if (!record.findings.length) lines.push("끝낸 점검 항목에서 발견한 문제가 없습니다.", "");
  record.findings.forEach((finding, index) => lines.push(
    `### ${index + 1}. [${SEVERITY_LABELS[finding.severity]}] ${inline(finding.title)}`, "",
    `- 대상: ${inline(finding.target)}`,
    `- 규칙: ${inline(finding.ruleId)}${finding.cwe ? ` (${finding.cwe})` : ""}`, "",
    "증거:", "", code(finding.evidence), "",
    `수정안: ${finding.remediation}`, "",
  ));
  lines.push("## 한계", "", "자동 점검은 정해진 항목만 확인합니다. 업무 규칙의 허점이나 로그인한 뒤의 화면은 따로 확인해야 합니다.", "");
  return lines.join("\n");
}
