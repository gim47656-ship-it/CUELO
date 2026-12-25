import { SEVERITIES, countSeverities, type AuditRecord } from "./types";
import { CHECK_LABELS, MODE_GUIDE, explainFinding, overviewOf } from "./guide";
import { SEVERITY_LABELS, STATE_LABELS, STATUS_LABELS } from "./labels";

const kst = (iso: string) => new Date(iso).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", hour12: false });
/** Site-controlled text must not become Markdown structure. */
const inline = (value: string) => value.replace(/\s+/g, " ").replace(/[\\`*_[\]<>|#]/g, "\\$&");
const code = (value: string) => `\`\`\`text\n${value.replaceAll("```", "'''")}\n\`\`\``;

export function buildReport(record: AuditRecord): string {
  const counts = countSeverities(record.findings);
  const overview = overviewOf(record);
  const { unfinished } = overview.counts;
  const lines = [
    `# 보안점검 보고서: ${inline(record.project)}`, "",
    `**${overview.levelLabel}: ${inline(overview.headline)}**`, "",
    `지금 바로 고칠 문제 ${overview.counts.fixNow}건, 여유 있을 때 볼 항목 ${overview.counts.later}건, 이상 없는 항목 ${overview.counts.safe}개`, "",
    `먼저 할 일: ${inline(overview.nextStep)}`, "",
    `- 점검 번호: ${record.id}`,
    `- 상태: ${STATUS_LABELS[record.status]}`,
    `- 점검 방식: ${MODE_GUIDE[record.mode].label} (${record.mode})`,
    `- 시작: ${kst(record.startedAt)}`,
    `- 종료: ${record.finishedAt ? kst(record.finishedAt) : "-"}`,
    `- 대상: ${record.targets.map(inline).join(", ")}`,
    `- 보낸 요청: ${record.requests}회`, "",
  ];
  if (record.error) lines.push(`점검을 끝내지 못한 이유: ${inline(record.error)}`, "");
  lines.push("## 요약", "", "| 심각도 | 개수 |", "| --- | ---: |", ...SEVERITIES.map((severity) => `| ${SEVERITY_LABELS[severity]} | ${counts[severity]} |`), "");
  if (unfinished) lines.push(`확인하지 못한 항목이 ${unfinished}개 있습니다. 그 부분은 안전한지 알 수 없습니다.`, "");
  if (record.comparison) lines.push(
    `지난 점검(${record.comparison.previousId})과 비교: 해결됨 ${overview.changes?.resolved}건, 새로 발견됨 ${overview.changes?.added}건, 그대로 ${overview.changes?.unchanged}건, 비교 못 함 ${overview.changes?.notCompared}건`, "",
    ...record.comparison.resolved.map((finding) => `- 해결: ${inline(finding.title)} (${inline(finding.target)})`), "",
  );
  lines.push("## 점검 항목", "", "| 항목 | 결과 | 비고 |", "| --- | --- | --- |",
    ...record.checks.map((check) => `| ${CHECK_LABELS[check.id] ?? check.id} | ${STATE_LABELS[check.state]} | ${inline(check.note ?? "")} |`), "");
  lines.push("## 발견 사항", "");
  if (!record.findings.length) lines.push(overview.level === "safe" ? "끝낸 점검 항목에서 발견한 문제가 없습니다." : "확인하지 못한 부분은 판단을 보류합니다.", "");
  for (const [index, finding] of record.findings.entries()) {
    const guide = explainFinding(finding);
    lines.push(
      `### ${index + 1}. [${guide.riskLabel}] ${inline(guide.title)}`, "",
      `왜 위험한가요? ${guide.why}`, "",
      `어떻게 고치나요? ${guide.fix}`, "",
      `- 기술 이름: ${inline(finding.title)} (심각도 ${SEVERITY_LABELS[finding.severity]})`,
      `- 대상: ${inline(finding.target)}`,
      `- 규칙: ${inline(finding.ruleId)}${finding.cwe ? ` (${finding.cwe})` : ""}`, "",
      "증거:", "", code(finding.evidence), "",
      `기술 조치: ${finding.remediation}`, "",
    );
  }
  lines.push("## 한계", "", "자동 점검은 정해진 항목만 확인합니다. 업무 규칙의 허점이나 로그인한 뒤의 화면은 따로 확인해야 합니다.", "");
  return lines.join("\n");
}
