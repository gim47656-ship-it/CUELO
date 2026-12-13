import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import type { ExtensionContext, SessionManager } from "@oh-my-pi/pi-coding-agent";
// The SDK declares the optional batch metadata via module augmentation, not its root barrel.
import type {} from "@oh-my-pi/pi-coding-agent/tools/context";

/**
 * 도구 없는 helper 모델 호출(preflight·skim·cross_review 리뷰어·통역·consult)의 시도별 비용 장부 기록기.
 * 19.4.0은 완료된 시도를 `onAttempt`로 전달한다. 19.4.2는 loop guard의 이어쓰기
 * 비용을 최종 응답에 합쳐 돌려주므로 그 응답을 한 번 기록한다.
 * 각 항목은 그 시도에 실제로 응답한 provider/model과 usage, stopReason, errorMessage를 담고, 호출을 시작한 세션과
 * leaf에 묶는다. 응답 없이 던진 실패는 관측한 usage가 없어 항목을 만들지 않는다(0원으로 적지 않고 미기록).
 */
export interface HelperAttemptMeta {
  purpose: string;
  /** 모델 slot 이름. 정확한 경로·고정 모델 호출이면 생략한다. */
  role?: string;
  /** 호출 대상. 응답이 자기 provider/model/api를 싣지 않았을 때만 쓴다. */
  model: Model<Api>;
  /** 장부에 남기기 전에 오류 문구에서 비밀 값을 가린다. 호출자가 표시할 때 이미 가리는 문구라면 장부에도 같은 규칙을 쓴다. */
  scrub?: (errorMessage: string) => string;
}

export interface HelperAttemptRecorder {
  onAttempt: (attempt: AssistantMessage) => void;
  /** Session entry for the final recorded response; earlier provider retries are not in its usage. */
  readonly lastAttemptId: string | undefined;
  complete<TApi extends Api>(model: Model<TApi>, context: Context, options: SimpleStreamOptions): Promise<AssistantMessage>;
  /**
   * 장부 저장이 실패했으면 그 오류를 던진다. 저장 실패는 삼키지 않지만, core가 아직 재시도를 도는 중에 던져
   * 그 호출을 공급자 실패로 오인하지 않도록 호출이 끝난 뒤 한 번 확인한다.
   */
  assertSaved: () => void;
}

export function helperAttemptRecorder(ctx: ExtensionContext, meta: HelperAttemptMeta): HelperAttemptRecorder {
  const manager = ctx.sessionManager as Partial<Pick<SessionManager, "appendModelUsage" | "getLeafId" | "getSessionId">>;
  // 모든 시도는 호출을 시작한 leaf에 매달려, 재시도가 더한 항목끼리 서로 사슬로 이어지지 않는다.
  const owner = manager.appendModelUsage && manager.getSessionId
    ? { sessionId: manager.getSessionId(), parentId: manager.getLeafId?.() ?? null }
    : undefined;
  let failure: { error: unknown } | undefined;
  const call = ctx.toolContext?.toolCall;
  const toolCallId = call?.toolCalls[call.index]?.id;
  let lastAttemptId: string | undefined;
  function onAttempt(attempt: AssistantMessage, elapsed?: number) {
    if (!owner) return;
    try {
      lastAttemptId = manager.appendModelUsage!({
        purpose: meta.purpose, role: meta.role,
        api: attempt.api ?? meta.model.api, provider: attempt.provider ?? meta.model.provider, model: attempt.model ?? meta.model.id,
        usage: attempt.usage, stopReason: attempt.stopReason,
        duration: attempt.duration, ttft: attempt.ttft,
        // Time between callbacks can include retry backoff, unlike the SDK's per-attempt duration.
        ...(attempt.duration === undefined && elapsed !== undefined ? { callbackElapsedMs: elapsed } : {}),
        ...(toolCallId ? { toolCallId } : {}),
        errorMessage: attempt.errorMessage === undefined || !meta.scrub ? attempt.errorMessage : meta.scrub(attempt.errorMessage),
      }, owner);
    } catch (error) {
      failure ??= { error };
    }
  }
  return {
    get lastAttemptId() { return lastAttemptId; },
    async complete(model, context, options) {
      const { completeSimple } = await import("@oh-my-pi/pi-ai");
      let observed = false;
      let start = performance.now();
      const request = { ...options, onAttempt: (attempt: AssistantMessage) => {
        observed = true;
        const now = performance.now();
        onAttempt(attempt, now - start);
        start = now;
      } };
      const result = await completeSimple(model, context, request);
      if (!observed) {
        onAttempt(result, performance.now() - start);
      }
      return result;
    },
    onAttempt,
    assertSaved() {
      if (failure) throw failure.error;
    },
  };
}
