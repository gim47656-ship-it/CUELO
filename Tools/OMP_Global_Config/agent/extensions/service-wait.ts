import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { canonicalProjectDir, daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import { projectScope } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { onSessionLifecycle } from "./lib/session-identity";

// 코어 `wait`는 job이 없어도 이 세션이 띄운 이름 붙은 서비스가 살아 있으면 그 종료를 기다린다. 모델이 앞 명령을 기다리려고 `wait`를 함께
// 부르고 그 명령이 이미 끝났으면, 끝나지 않는 시험 서버 때문에 최대 30분을 멈춘다(2026-12-25 두 건, doc/history/2026/12/25-service-wait).
// 준비를 마친 서버만 남았으면 바로, 끝날 수도 있는 서비스면 상한에서 wait를 끝낸다. 끝내는 길은 코어가 정한 aside 깨우기다.
const GRACE_MS = 1_000;
const CAP_MS = 5 * 60_000;

interface Waiting {
  /** 같은 묶음에서 먼저 시작해 아직 끝나지 않은 호출. 코어의 wait도 이들이 끝난 뒤에야 기다리기 시작한다. */
  earlier: Set<string>;
  timers: Timer[];
}

export function createServiceWait({ graceMs = GRACE_MS, capMs = CAP_MS } = {}) {
  return function serviceWait(pi: ExtensionAPI): void {
    const running = new Set<string>();
    const waiting = new Map<string, Waiting>();
    // `notify`를 건 서비스는 준비된 뒤에도 기다리는 출력이나 종료가 있다. 데몬 목록에는 이 값이 없어 띄울 때 적어 둔다.
    // 다른 세션에 다녀와도 서비스는 살아 있으므로 세션 id와 함께 남긴다.
    const notifying = new Set<string>();
    const serviceKey = (ctx: ExtensionContext, name: string) => `${ctx.sessionManager.getSessionId()}/${name}`;
    let runStartedAt: number | undefined;

    const finish = (id: string, ctx: ExtensionContext) => {
      for (const timer of waiting.get(id)?.timers ?? []) ctx.clearTimer(timer);
      waiting.delete(id);
    };
    const reset = (ctx: ExtensionContext) => {
      for (const id of [...waiting.keys()]) finish(id, ctx);
      running.clear();
      runStartedAt = undefined;
    };

    /** job도 답할 메시지도 없으면 코어 wait를 붙드는 것은 서비스뿐이다. */
    const onlyServicesHold = (ctx: ExtensionContext): boolean => {
      const jobs = ctx.getAsyncJobSnapshot();
      if (jobs && (jobs.running.length > 0 || jobs.delivery.queued > 0 || jobs.delivery.delivering)) return false;
      return IrcBus.global().unansweredSends(ctx.agent.id, runStartedAt ?? 0).length === 0;
    };
    const liveServices = async (ctx: ExtensionContext) => {
      const scope = projectScope(await canonicalProjectDir(ctx.cwd));
      const { units } = await (await daemonClient()).request({ op: "list", kind: "proc", scope });
      const owner = ctx.sessionManager.getSessionId();
      return units.filter((unit) => unit.owner === owner && unit.state !== "exited" && unit.state !== "failed");
    };
    const wake = (content: string) =>
      pi.sendMessage({ customType: "service-wait", content, display: false, attribution: "agent" }, { deliverAs: "aside" });

    const check = async (id: string, ctx: ExtensionContext) => {
      const wait = waiting.get(id);
      if (!wait || !onlyServicesHold(ctx)) return;
      // 데몬이 답하지 않으면 서비스 종류를 모르므로 상한에만 맡긴다.
      const services = await liveServices(ctx).catch(() => undefined);
      if (waiting.get(id) !== wait) return;
      if (services?.length && services.every((unit) => unit.state === "ready" && !notifying.has(serviceKey(ctx, unit.key))) && onlyServicesHold(ctx)) {
        const names = services.map((unit) => `\`${unit.key}\``).join(", ");
        wake(`That \`wait\` had nothing left to wait for: no background job is running, and only servers you started are up (${names}), which do not exit on their own. Earlier commands already returned their results; go on with them. Stop servers you no longer need. If you do expect one to exit, run \`pidwait -p PID\` with a timeout.`);
      }
    };
    const arm = (id: string, wait: Waiting, ctx: ExtensionContext) => {
      wait.timers.push(ctx.setTimeout(() => check(id, ctx), graceMs), ctx.setTimeout(() => {
        if (!waiting.has(id) || !onlyServicesHold(ctx)) return;
        wake(`No service you started finished within ${Math.max(1, Math.round(capMs / 60_000))} min, and no background job is running. Check it with \`read proc://\` before you call \`wait\` again.`);
      }, capMs));
    };

    onSessionLifecycle(pi, { start: reset });
    pi.on("session_shutdown", (_event, ctx) => reset(ctx));
    pi.on("agent_start", () => { runStartedAt ??= Date.now(); });
    pi.on("agent_end", (event, ctx) => { if (!event.willContinue) reset(ctx); });
    pi.on("tool_result", (event, ctx) => {
      if (event.toolName !== "bash" || typeof event.input.name !== "string") return;
      if (event.input.notify) notifying.add(serviceKey(ctx, event.input.name));
      else notifying.delete(serviceKey(ctx, event.input.name));
    });
    pi.on("tool_execution_start", (event, ctx) => {
      if (event.toolName === "wait" && ctx.agent.kind === "main") {
        const wait: Waiting = { earlier: new Set(running), timers: [] };
        waiting.set(event.toolCallId, wait);
        if (wait.earlier.size === 0) arm(event.toolCallId, wait, ctx);
      }
      running.add(event.toolCallId);
    });
    pi.on("tool_execution_end", (event, ctx) => {
      running.delete(event.toolCallId);
      finish(event.toolCallId, ctx);
      for (const [id, wait] of waiting) {
        if (wait.earlier.delete(event.toolCallId) && wait.earlier.size === 0) arm(id, wait, ctx);
      }
    });
  };
}

export default createServiceWait();
