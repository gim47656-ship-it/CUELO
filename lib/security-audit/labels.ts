import type { AuditStatus, CheckResult, Severity } from "./types";

export const SEVERITY_LABELS: Record<Severity, string> = { critical: "심각", high: "높음", medium: "보통", low: "낮음", info: "참고" };
export const STATE_LABELS: Record<CheckResult["state"], string> = { pending: "대기", running: "진행 중", done: "완료", skipped: "건너뜀", error: "끝내지 못함" };
export const STATUS_LABELS: Record<AuditStatus, string> = { running: "진행 중", completed: "완료", failed: "실패", cancelled: "중지함", interrupted: "서버 종료로 중단" };
