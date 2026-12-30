import type { PanelState } from "./types";
import { noticeClass, classNames } from "./styles";

export function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-3 py-1.5">
      <dt className="text-xs text-text-muted">{label}</dt>
      <dd className="m-0 font-mono text-xs tabular-nums text-text">{value}</dd>
    </div>
  );
}

export function StateNotice({
  state,
  loading,
  subject,
}: {
  state: PanelState<{ generatedAt?: number }>;
  loading: boolean;
  subject: string;
}) {
  if (loading && state.status === "idle") {
    return <div className="p-4 text-sm text-text-muted" role="status">{subject} 불러오는 중…</div>;
  }
  if (state.status === "error") {
    return (
      <div className="p-4 text-sm text-text" role="alert">
        <div className="font-medium">{subject} 조회에 실패했습니다.</div>
        <div className="mt-1 text-xs text-text-muted">
          {state.error.code === "models_unavailable" ? "잠시 후 새로고침을 눌러 다시 집계하세요." : state.error.message}
        </div>
        {state.error.kind === "network" && <div className="mt-2 text-xs text-text-dim">CUELO 서버가 실행 중인지 확인하세요.</div>}
      </div>
    );
  }
  if (state.status === "stale") {
    const last = state.data.generatedAt;
    return (
      <div className={classNames(noticeClass, "text-text-muted")} role="status">
        새로고침 실패: {state.error.message} {last ? `${new Date(last).toLocaleString()} 기준입니다.` : null}
      </div>
    );
  }
  return null;
}
