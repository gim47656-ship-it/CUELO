import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { configuredPlanner, renderPlan, type DispatchPlanner } from "./lib/agy-planner";

/**
 * `/agy-plan <할 일>`: Main 세션에서 Antigravity에게 계획만 받아 대화에 붙인다(2026-12-10 사용자 결정). `agy acp`로는 읽기 전용을
 * 강제할 수 없어서 headless 플래너를 추적 파일의 읽기 전용 사본에서 plan 모드로 실행한다.
 * 계획은 화면과 다음 턴의 맥락에 들어갈 뿐 턴을 시작하지 않고, 재시도, 수정, 커밋은 하지 않는다.
 */
export const AGY_PLAN_TYPE = "agy-plan";
const USAGE = "사용법: /agy-plan <계획을 받을 할 일>";

/** 플래너를 찾는 방법만 바꿔 끼우는 팩토리(시험용). 확장으로는 기본 export가 설정의 플래너를 쓴다. */
export function createAgyPlan(findPlanner: (cwd: string, ctx: ExtensionContext) => Promise<DispatchPlanner | undefined>) {
  return function agyPlan(pi: ExtensionAPI): void {
    const running = new Map<string, AbortController>();

    async function plan(args: string, ctx: ExtensionContext): Promise<void> {
      if (ctx.agent.kind !== "main") return;
      const brief = args.trim();
      if (!brief) {
        ctx.ui.notify(USAGE, "warning");
        return;
      }
      const key = ctx.sessionManager.getSessionId();
      if (running.has(key)) {
        ctx.ui.notify("이 세션의 /agy-plan이 아직 진행 중입니다.", "warning");
        return;
      }
      const controller = new AbortController();
      running.set(key, controller);
      try {
        const planner = await findPlanner(ctx.cwd, ctx);
        // 플래너를 찾는 사이 세션이 바뀌었거나 닫혔으면 알리지도, agy를 띄우지도 않는다.
        if (controller.signal.aborted) return;
        if (!planner) {
          ctx.ui.notify("modelRoles.manualPlanner 또는 modelRoles.dispatchPlanner가 agy/<모델>로 설정되어 있지 않아 /agy-plan을 쓸 수 없습니다.", "warning");
          return;
        }
        ctx.ui.notify("agy에게 계획을 묻는 중입니다(최대 10분).", "info");
        const outcome = await planner([{ title: "agy-plan", brief }], ctx.cwd, controller.signal);
        if (controller.signal.aborted) return;
        if (!outcome.ok) {
          ctx.ui.notify(`/agy-plan 실패: ${outcome.reason}`, "warning");
          return;
        }
        const scope = outcome.scope === "repo" ? "저장소 사본을 읽고 세운 계획" : "파일을 읽지 못하고 요청만으로 세운 계획";
        const content = `[agy 계획] ${outcome.model}, ${scope}\n요청: ${brief}\n\n${renderPlan(outcome.plan)}`;
        // 쉬는 세션은 바로 화면에 남기고 턴을 시작하지 않는다. 일하는 중이면 진행 중인 턴을 끊지 않고 다음 턴 맥락으로 넘긴다.
        pi.sendMessage(
          { customType: AGY_PLAN_TYPE, content, display: true, attribution: "user" },
          ctx.isIdle() ? undefined : { deliverAs: "nextTurn" },
        );
      } catch (error) {
        // 플래너는 실패를 `ok: false`로 돌려주지만, 사본을 만들 임시 폴더조차 못 만들면 예외로 끝난다. 명령은 기다려 주는 이가 없으니 여기서 알린다.
        if (!controller.signal.aborted) ctx.ui.notify(`/agy-plan 실패: ${error instanceof Error ? error.message : String(error)}`, "warning");
      } finally {
        if (running.get(key) === controller) running.delete(key);
      }
    }

    pi.registerCommand("agy-plan", {
      description: "Antigravity에게 계획만 받아 대화에 붙인다: /agy-plan <할 일>",
      handler: async (args, ctx) => {
        void plan(args, ctx);
      },
    });
    // 웹 입력은 확장 명령을 직접 부르지 않으므로 사용자가 보낸 RPC 입력만 여기서 받는다. 계획은 기다리지 않고 바로 처리됐다고 답한다.
    pi.on("input", async (event, ctx) => {
      if (ctx.agent.kind !== "main" || event.source !== "rpc") return;
      const match = /^\/agy-plan(?:[ \t]+([\s\S]*))?$/.exec(event.text.trim());
      if (!match) return;
      void plan(match[1] ?? "", ctx);
      return { handled: true };
    });
    const stopAll = () => {
      for (const controller of running.values()) controller.abort();
      running.clear();
    };
    pi.on("session_switch", stopAll);
    pi.on("session_shutdown", stopAll);
  };
}

export default createAgyPlan((cwd, ctx) => configuredPlanner(cwd, ctx, true));
