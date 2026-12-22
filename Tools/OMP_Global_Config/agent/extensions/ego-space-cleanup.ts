import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { closesSpacesAfterReply, defaultExec, type Exec } from "../tools/ego-browser/index";
import { addClaims, claimKeys, dropClaims, egoCommandRunning, type KeptSpace, parentClaimKey, readClaims, sweepSpaces } from "../tools/ego-browser/spaces";

const RECHECK_MS = 30_000;

function noticeText(kept: readonly KeptSpace[]): string {
  const lines = kept.map((space) => {
    const why = space.reason === "unsaved" ? "저장하지 않은 입력이 있어" : "페이지가 답하지 않아 입력이 남았는지 확인하지 못해";
    return `- ${space.titles.join(", ") || space.name} (공간 「${space.name}」): ${why} 닫지 않았습니다.`;
  });
  return `ego에 남겨 둔 화면이 있습니다. 필요 없으면 닫아 주세요.\n${lines.join("\n")}`;
}

/**
 * 답변이 완전히 끝나면 이 세션이 만든 공식 ego TaskSpace를 닫는다. 이어질 답변, 백그라운드 작업, 아직 도는 `ego-browser` 명령이 있으면 미룬다.
 * 그 밖의 PC에서는 `ego_browser`가 세션 종료 때 정리한다.
 */
export function createEgoSpaceCleanup(exec: Exec = defaultExec, commandRunning: (sessionId: string, sessionFile?: string) => boolean = egoCommandRunning) {
  return function egoSpaceCleanup(pi: ExtensionAPI): void {
    let sweeping: Promise<void> | undefined;
    let recheck: NodeJS.Timeout | undefined;
    const notified = new Set<string>();

    const sweep = async (ctx: ExtensionContext) => {
      const file = ctx.sessionManager.getSessionFile();
      const id = ctx.sessionManager.getSessionId();
      const keys = claimKeys(id, file);
      // 기록보다 먼저 본다. 도는 명령이 이제 첫 공간을 만들 수 있다.
      if (commandRunning(id, file)) {
        recheck = setTimeout(() => start(ctx), RECHECK_MS);
        recheck.unref();
        return;
      }
      const kept = await sweepSpaces(exec, keys);
      if (ctx.agent?.kind === "sub" && file) {
        // 하위 에이전트의 알림은 사용자에게 보이지 않는다. 부모 기록으로 넘겨 부모의 답변이 끝날 때 다시 보고 알린다.
        const claims = keys.flatMap(readClaims).filter((claim) => kept.some((space) => space.id === claim.id));
        if (claims.length === 0) return;
        addClaims(parentClaimKey(file), claims);
        for (const key of keys) dropClaims(key, claims);
        return;
      }
      const fresh = kept.filter((space) => !notified.has(`${space.id} ${space.name}`));
      if (fresh.length === 0) return;
      for (const space of fresh) notified.add(`${space.id} ${space.name}`);
      pi.sendMessage(
        { customType: "ego-space-kept", content: noticeText(fresh), display: true, attribution: "agent" },
        ctx.isIdle() ? undefined : { deliverAs: "nextTurn" },
      );
    };
    const start = (ctx: ExtensionContext) => {
      clearTimeout(recheck);
      sweeping ??= sweep(ctx)
        .catch((error: unknown) => console.error("[ego-space-cleanup]", error instanceof Error ? error.message : error))
        .finally(() => { sweeping = undefined; });
      return sweeping;
    };

    pi.on("agent_start", () => clearTimeout(recheck));
    pi.on("agent_end", (event, ctx) => {
      // 답변 완료 표시를 늦추지 않는다.
      if (!event.willContinue && !event.awaitingAsyncWork) void start(ctx);
    });
    // 바로 이어진 답변이 닫히는 중인 공간을 다시 잡지 않게 한다.
    pi.on("tool_call", async (event) => {
      if (sweeping && /^(?:bash|eval|ego_browser)$/.test(event.toolName)) await sweeping;
    });
    pi.on("session_shutdown", (_event, ctx) => start(ctx));
  };
}

export default closesSpacesAfterReply() ? createEgoSpaceCleanup() : () => {};
