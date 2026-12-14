import { useOfficeCharacters } from "@/hooks/useAccountFaces";
import { accountIdentities, characterRoster, type UsageReport } from "@/lib/hanse-resource-client";
import { AccountAvatar } from "../AccountAvatar";
import { classNames } from "./styles";

export function CharacterRosterView({ reports, providerConnections }: {
  reports?: readonly UsageReport[];
  providerConnections?: ReadonlyMap<string, boolean> | null;
}) {
  useOfficeCharacters();
  const identities = accountIdentities(reports ?? []);
  return (
    <>
      <section className="character-roster-intro" aria-labelledby="character-roster-heading">
        <h2 id="character-roster-heading">호출 가능한 캐릭터</h2>
        <p>
          <strong>호출·불러·소환</strong>은 캐릭터를 SubAgent로 이 대화에 부릅니다.
          <strong> 교체</strong>는 이 대화의 Main을 바꿉니다.
        </p>
      </section>
      <div className="character-roster" role="list" aria-label="호출 가능한 캐릭터 목록">
        {characterRoster().map((character) => {
          const headingId = `character-roster-${character.seed}`;
          const statusId = `character-roster-${character.seed}-status`;
          const model = `${character.provider}/${character.model}`;
          let providerObserved = false;
          let providerEnabled = false;
          if (reports) {
            for (const [index, report] of reports.entries()) {
              if (report.provider !== character.provider) continue;
              providerObserved = true;
              if (character.provider === "openai-codex" && (report.accountRole === "auth-error"
                || identities[index].alias !== character.alias)) continue;
              if (report.disabled !== true) {
                providerEnabled = true;
                break;
              }
            }
          }
          // 사용량 report가 사라진 로그아웃도 인증 API의 명시적인 미연결 상태로 구분한다.
          const unavailable = providerConnections?.get(character.provider) === false || (providerObserved && !providerEnabled);
          return (
            <article
              key={character.alias}
              className={classNames("character-roster-item", unavailable && "is-unavailable")}
              role="listitem"
              aria-labelledby={headingId}
              aria-describedby={unavailable ? statusId : undefined}
            >
              <div className="character-roster-identity">
                <AccountAvatar seed={character.seed} size={76} provider={character.provider} />
                <div>
                  <h3 id={headingId}>{character.alias}</h3>
                  {unavailable ? (
                    <span id={statusId} className="character-roster-availability">연결 안 됨</span>
                  ) : null}
                  <p>{character.voice}</p>
                </div>
              </div>
              <dl className="character-roster-model">
                <div>
                  <dt>모델</dt>
                  <dd title={model}>{model}</dd>
                </div>
                {character.oauthPosition !== undefined ? (
                  <div>
                    <dt>계정</dt>
                    <dd>OAuth {character.oauthPosition}</dd>
                  </div>
                ) : null}
              </dl>
              <dl className="character-roster-examples">
                <div>
                  <dt>호출</dt>
                  <dd>
                    <code>{character.summonExample}</code>
                    <span>SubAgent로 이 대화에 부릅니다.</span>
                  </dd>
                </div>
                <div>
                  <dt>Main 교체</dt>
                  <dd>
                    <code>{character.switchExample}</code>
                    <span>이 대화의 Main을 바꿉니다.</span>
                  </dd>
                </div>
              </dl>
            </article>
          );
        })}
      </div>
    </>
  );
}
