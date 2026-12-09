import { useOfficeCharacters } from "@/hooks/useAccountFaces";
import { useNow } from "@/hooks/useNow";
import { accountIdentities, type SessionAccountState, type UsageReport, type UsageSnapshot } from "@/lib/hanse-resource-client";
import type { PanelState, CredentialActionKind, CredentialFeedback, Translate } from "./types";
import { noticeClass, classNames } from "./styles";
import { StateNotice } from "./Primitives";
import { currentCredentialId } from "./reset";
import { UsageAccount } from "./UsageAccount";

export function UsageView({
  state,
  loading,
  accountState,
  pendingActions,
  feedbackByCredential,
  onToggle,
  onReset,
  t,
}: {
  state: PanelState<UsageSnapshot>;
  loading: boolean;
  accountState: SessionAccountState | null;
  pendingActions: ReadonlyMap<number, CredentialActionKind>;
  feedbackByCredential: ReadonlyMap<number, CredentialFeedback>;
  onToggle: (report: UsageReport) => void;
  onReset: (report: UsageReport, creditId: string) => Promise<void>;
  t: Translate;
}) {
  // 리셋·만료 카운트다운은 분 단위라 10초 시계로 충분하다.
  const now = useNow(10_000);
  // 사무실 모드가 바뀌면 계정 별칭을 다시 배정해야 한다.
  useOfficeCharacters();
  const data = state.data;
  const activeCredentialId = currentCredentialId(accountState);
  // 별칭·얼굴은 화면에 뜬 계정 전체를 한 번에 보고 배정해야 서로 겹치지 않는다.
  const identities = accountIdentities(data?.reports ?? []);
  const activeReportIndex = activeCredentialId == null
    ? -1
    : data?.reports.findIndex((report) => report.credentialId === activeCredentialId) ?? -1;
  return (
    <>
      <StateNotice state={state} loading={loading} subject="사용량" />
      {data?.brokerOk === false ? (
        <div className={classNames(noticeClass, "text-text-muted")} role="status">
          제어 서버에 연결할 수 없어 계정 전환과 리셋 사용을 잠시 쓸 수 없습니다. 사용량 표시는 계속 갱신됩니다.
        </div>
      ) : null}
      <div className="flex min-h-7 items-center gap-4 px-4 text-[11px] font-semibold text-text-muted" aria-label="사용량 그래프 범례">
        <span className="inline-flex items-center gap-1.5"><span className="size-2 bg-metric" aria-hidden="true" />누적</span>
        <span className="inline-flex items-center gap-1.5"><span className="size-2 bg-metric-recent" aria-hidden="true" />이번 구간</span>
        <span className="inline-flex items-center gap-1.5"><span className="h-3 w-0.5 bg-text" aria-hidden="true" />페이스</span>
      </div>
      {data && data.reports.length === 0 ? (
        <div className="p-4 text-sm text-text-muted">인증된 계정의 사용량 정보가 없습니다. `omp usage`로 확인하세요.</div>
      ) : null}
      {data?.reports.map((report, index) => {
        const credentialId = report.credentialId;
        return (
          <UsageAccount
            key={`${report.provider}:${credentialId ?? report.metadata?.accountId ?? report.metadata?.email ?? index}`}
            report={report}
            brokerOk={data.brokerOk === true}
            now={now}
            active={index === activeReportIndex}
            identity={identities[index]}
            recommendation={credentialId == null
              ? undefined
              : accountState?.resetRecommendations.find((item) => item.credentialId === credentialId)}
            pendingAction={credentialId == null ? null : pendingActions.get(credentialId) ?? null}
            feedback={credentialId == null ? undefined : feedbackByCredential.get(credentialId)}
            onToggle={onToggle}
            onReset={onReset}
            t={t}
          />
        );
      })}
    </>
  );
}
