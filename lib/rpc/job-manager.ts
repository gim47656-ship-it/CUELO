

/**
 * 세션이 소유한 async job manager의 drain용 좁은 모양. 코어 `AgentSession.asyncJobManager`다.
 * 코어(18.9.0 이후 upstream)는 top-level 세션마다 자기 manager를 만들고 child에는 부모의 manager를
 * 그대로 넘기므로, manager 전체가 곧 이 세션 트리다.
 */
interface DrainableJobManager {
  cancelAll(filter?: undefined, reason?: unknown): void;
  waitForAll(): Promise<void>;
}

export const DRAIN_SETTLE_POLL_MS = 100;

export function drainJobManagerOf(inner: object): DrainableJobManager | undefined {
  const manager = "asyncJobManager" in inner ? inner.asyncJobManager : undefined;
  if (!manager || typeof manager !== "object" || !("cancelAll" in manager) || !("waitForAll" in manager)) return undefined;
  if (typeof manager.cancelAll !== "function" || typeof manager.waitForAll !== "function") return undefined;
  // 두 메서드를 위에서 확인했다. AgentSessionLike는 이 코어 멤버를 계약에 두지 않는다.
  const checked = manager as DrainableJobManager;
  return checked;
}

/** 안전 idle 판정에 쓰는 async job manager의 좁은 모양(같은 코어 `asyncJobManager`). */
interface BackgroundJobManager {
  getRunningJobs(): unknown[];
  hasPendingDeliveries(): boolean;
  waitForAll(): Promise<void>;
}

export function backgroundJobManagerOf(inner: object): BackgroundJobManager | undefined {
  const manager = "asyncJobManager" in inner ? inner.asyncJobManager : undefined;
  if (!manager || typeof manager !== "object") return undefined;
  if (!("getRunningJobs" in manager) || typeof manager.getRunningJobs !== "function") return undefined;
  if (!("hasPendingDeliveries" in manager) || typeof manager.hasPendingDeliveries !== "function") return undefined;
  if (!("waitForAll" in manager) || typeof manager.waitForAll !== "function") return undefined;
  // 세 메서드를 위에서 확인했다. AgentSessionLike는 이 코어 멤버를 계약에 두지 않는다.
  return manager as BackgroundJobManager;
}

export function delay(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

/** `work`가 `deadline` 전에 끝나면 true. 늦으면 기다리지 않고 false다. */
export async function settlesBefore(work: Promise<unknown>, deadline: number): Promise<boolean> {
  const { promise: expired, resolve } = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
  try {
    return await Promise.race([work.then(() => true), expired]);
  } finally {
    clearTimeout(timer);
  }
}
