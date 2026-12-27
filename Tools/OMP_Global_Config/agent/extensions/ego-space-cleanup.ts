import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { closesSpacesAfterReply, defaultExec, type Exec } from "../tools/ego-browser/index";
import { addClaims, claimKeys, dropClaims, egoCommandRunning, type KeptSpace, parentClaimKey, readClaims, sweepSpaces } from "../tools/ego-browser/spaces";

const RECHECK_MS = 30_000;

const WHY = {
  unsaved: "저장하지 않은 입력이 있어 닫지 않았습니다.",
  unknown: "페이지가 답하지 않아 입력이 남았는지 확인하지 못해 닫지 않았습니다.",
  left: "앞선 답변에서 사용자에게 넘긴 뒤 아직 열려 있습니다.",
};

function noticeText(kept: readonly KeptSpace[]): string {
  const lines = kept.map(({ claim, titles, reason }) => `- ${titles.join(", ") || claim.name} (공간 「${claim.name}」): ${WHY[reason]}`);
  return `ego에 남겨 둔 화면이 있습니다. 필요 없으면 닫아 주세요.\n${lines.join("\n")}`;
}

/** 답변이 끝날 때마다 넘긴 공간이 몇 번째 답변을 지났는지 적는다. 정리가 미뤄지거나 실패해도 세고, 도는 명령의 기록을 잃지 않게 덧붙이기만 한다. */
function countReply(keys: readonly string[]): void {
  const marks = readClaims(...keys).flatMap(({ id, host, handed, ended, due }) =>
    !handed || due === handed ? [] : [{ id, host, ...(ended === handed ? { due: handed } : { ended: handed }) }]);
  if (marks.length > 0) addClaims(keys[0], marks);
}

/** 사용자에게 넘긴 바로 다음 답변에서 에이전트가 스스로 정리하게 알리는 글. 그 답변 뒤에도 열려 있으면 사용자에게 알린다. */
function handedReminder(keys: readonly string[]): string | undefined {
  const spaces = readClaims(...keys).filter(({ host, name, handed, ended, due }) =>
    name && handed && ended === handed && due !== handed && existsSync(`/proc/${host}`));
  if (spaces.length === 0) return undefined;
  return `앞선 답변에서 사용자에게 넘긴 ego 공간: ${spaces.map(({ id, name }) => `「${name}」(id ${id})`).join(", ")}.
이번 메시지로 보아 용도가 끝났으면(로그인 완료, 화면 확인 완료, 다른 일로 넘어감) 답변을 마치기 전에 닫는다. \`ego-browser nodejs\`에서 listTaskSpaces()의 ownership이 "user"면 claimTaskSpace(id), "agentDelegatedToUser"면 takeOverTaskSpace(id)로 받아 task.finish({ keep: [] })를 부른다. 사용자가 연 탭은 남는다. 목록에 없으면 이미 닫힌 것이다.
아직 로그인이나 결제 중이거나 사용자가 그 화면을 더 볼 수 있으면 건드리지 않는다.`;
}

const logError = (error: unknown) => console.error("[ego-space-cleanup]", error instanceof Error ? error.message : error);

/**
 * 답변이 완전히 끝나면 이 세션이 만든 공식 ego TaskSpace를 닫는다. 이어질 답변, 백그라운드 작업, 아직 도는 `ego-browser` 명령이 있으면 미룬다.
 * 사용자에게 넘긴 공간은 닫지 않는다. 넘긴 답변에서는 로그인이나 결제 중일 수 있어 조용히 둔다. 다음 답변을 시작할 때 에이전트에게
 * 용도가 끝났으면 닫으라고 알리고, 그 답변 뒤에도 열려 있으면 사용자에게 한 번 알린다.
 * 그 밖의 PC에서는 `ego_browser`가 세션 종료 때 정리한다.
 */
export function createEgoSpaceCleanup(exec: Exec = defaultExec, commandRunning: (sessionId: string, sessionFile?: string) => boolean = egoCommandRunning) {
  return function egoSpaceCleanup(pi: ExtensionAPI): void {
    let sweeping: Promise<void> | undefined;
    let recheck: NodeJS.Timeout | undefined;
    // 기록에 `told`를 적지 못해도 이 프로세스에서는 되풀이하지 않는다.
    const told = new Set<string>();

    const sweep = async (ctx: ExtensionContext) => {
      const file = ctx.sessionManager.getSessionFile();
      const id = ctx.sessionManager.getSessionId();
      const keys = claimKeys(id, file);
      // 기록보다 먼저 본다. 도는 명령이 이제 첫 공간을 만들 수 있다.
      if (commandRunning(id, file)) {
        recheck = setTimeout(() => start(ctx, false), RECHECK_MS);
        recheck.unref();
        return;
      }
      // 부모가 만든 공간을 하위 에이전트가 되찾아 다시 넘긴 표시. 정리가 지우기 전에 읽어 둔다.
      const borrowed = readClaims(...keys).filter((claim) => !claim.name);
      const kept = await sweepSpaces(exec, keys);
      if (ctx.agent?.kind === "sub" && file) {
        // 하위 에이전트의 알림은 사용자에게 보이지 않는다. 남은 기록을 부모에게 넘겨 부모의 답변이 끝날 때 다시 보고 알린다.
        // 정리에 실패해 확인하지 못한 공간도 넘긴다. 이 하위 에이전트는 다시 돌지 않을 수 있다.
        const claims = [...readClaims(...keys), ...borrowed];
        if (claims.length === 0) return;
        addClaims(parentClaimKey(file), claims);
        for (const key of keys) dropClaims(key, claims);
        return;
      }
      const fresh = kept.filter(({ claim, reason }) => !claim.told && !told.has(`${claim.host} ${claim.id}`)
        && (reason !== "left" || (claim.handed && claim.due === claim.handed)));
      if (fresh.length > 0) {
        pi.sendMessage(
          { customType: "ego-space-kept", content: noticeText(fresh), display: true, attribution: "agent" },
          ctx.isIdle() ? undefined : { deliverAs: "nextTurn" },
        );
        for (const { claim } of fresh) told.add(`${claim.host} ${claim.id}`);
      }
      // 답변이 끝날 때 세지 못한 공간을 지금 센다. 사용자가 브라우저에서 직접 가져가 넘긴 기록이 없거나, 하위 에이전트의 기록이 답변보다 늦게 왔다.
      const uncounted = kept.filter(({ claim, reason }) => reason === "left" && (!claim.handed || claim.ended !== claim.handed));
      const marks = [
        ...uncounted.map(({ claim: { id, host, handed } }) => ({ id, host, ...(handed ? { ended: handed } : { handed: 1, ended: 1 }) })),
        ...fresh.map(({ claim: { id, host } }) => ({ id, host, told: true })),
      ];
      if (marks.length > 0) addClaims(keys[0], marks);
    };
    const start = (ctx: ExtensionContext, replied: boolean): Promise<void> => {
      clearTimeout(recheck);
      const before = sweeping;
      if (before && !replied) return before;
      const job = (async () => {
        // 세지 못해도 정리는 한다.
        if (replied && ctx.agent?.kind !== "sub") {
          try { countReply(claimKeys(ctx.sessionManager.getSessionId(), ctx.sessionManager.getSessionFile())); } catch (error) { logError(error); }
        }
        // 앞 답변의 정리가 아직 돌면, 그 정리가 보지 못한 이 답변의 기록으로 한 번 더 본다.
        await before;
        await sweep(ctx);
      })()
        .catch(logError)
        .finally(() => { if (sweeping === job) sweeping = undefined; });
      sweeping = job;
      return job;
    };

    pi.on("before_agent_start", (_event, ctx) => {
      if (ctx.agent?.kind === "sub") return;
      try {
        const content = handedReminder(claimKeys(ctx.sessionManager.getSessionId(), ctx.sessionManager.getSessionFile()));
        if (content) return { message: { customType: "ego-space-handed", content, display: false, attribution: "agent" } };
      } catch (error) { logError(error); }
    });
    pi.on("agent_start", () => clearTimeout(recheck));
    pi.on("agent_end", (event, ctx) => {
      // 답변 완료 표시를 늦추지 않는다.
      if (!event.willContinue && !event.awaitingAsyncWork) void start(ctx, true);
    });
    // 바로 이어진 답변이 닫히는 중인 공간을 다시 잡지 않게 한다.
    pi.on("tool_call", async (event) => {
      if (sweeping && /^(?:bash|eval|ego_browser)$/.test(event.toolName)) await sweeping;
    });
    pi.on("session_shutdown", (_event, ctx) => start(ctx, false));
  };
}

export default closesSpacesAfterReply() ? createEgoSpaceCleanup() : () => {};
