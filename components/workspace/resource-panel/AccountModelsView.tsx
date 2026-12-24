import { accountIdentities, MAIN_PRESETS, type UsageReport } from "@/lib/hanse-resource-client";
import { ProviderIcon } from "../../models-config/LazyProviderIcon";
import { classNames } from "./styles";

export function AccountModelsView({ reports, providerConnections }: {
  reports?: readonly UsageReport[];
  providerConnections?: ReadonlyMap<string, boolean> | null;
}) {
  const identities = accountIdentities(reports ?? []);
  return (
    <>
      <section className="account-models-intro" aria-labelledby="account-models-heading">
        <h2 id="account-models-heading">계정별 모델</h2>
        <p>이 대화의 Main은 입력창의 모델 메뉴에서 바꿉니다.</p>
      </section>
      <div className="account-models" role="list" aria-label="계정별 모델 목록">
        {MAIN_PRESETS.map((account) => {
          const headingId = `account-model-${account.provider}-${account.oauthPosition ?? 0}`;
          const statusId = `${headingId}-status`;
          const model = `${account.provider}/${account.model}`;
          let providerObserved = false;
          let providerEnabled = false;
          if (reports) {
            for (const [index, report] of reports.entries()) {
              if (report.provider !== account.provider) continue;
              providerObserved = true;
              if (account.provider === "openai-codex" && (report.accountRole === "auth-error"
                || identities[index].alias !== account.alias)) continue;
              if (report.disabled !== true) {
                providerEnabled = true;
                break;
              }
            }
          }
          // 사용량 report가 사라진 로그아웃도 인증 API의 명시적인 미연결 상태로 구분한다.
          const unavailable = providerConnections?.get(account.provider) === false || (providerObserved && !providerEnabled);
          return (
            <article
              key={account.alias}
              className={classNames("account-models-item", unavailable && "is-unavailable")}
              role="listitem"
              aria-labelledby={headingId}
              aria-describedby={unavailable ? statusId : undefined}
            >
              <div className="account-models-identity">
                <ProviderIcon id={account.provider} size={28} />
                <div>
                  <h3 id={headingId}>{account.alias}</h3>
                  {unavailable ? (
                    <span id={statusId} className="account-models-availability">연결 안 됨</span>
                  ) : null}
                </div>
              </div>
              <dl className="account-models-model">
                <div>
                  <dt>모델</dt>
                  <dd title={model}>{model}</dd>
                </div>
              </dl>
            </article>
          );
        })}
      </div>
    </>
  );
}
