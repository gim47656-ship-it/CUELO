/**
 * 하위 에이전트에는 `wait`가 없어, background 작업을 띄운 뒤 `sleep 59`를 되풀이하며 모델 호출과 시간을 썼다
 * (2026-12-27 한 작업에서 299회). 코어는 작업이 끝나면 그 세션을 다시 깨우므로 이런 sleep은 필요 없다.
 * 실행 중인 작업이 있고 명령이 sleep뿐일 때만 막는다. 다른 명령과 함께 쓴 짧은 대기는 그대로 둔다.
 */
const MIN_SECONDS = 10;
const UNIT: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600, d: 86400 };
const ONLY_SLEEP = /^(?:set \+e\s*[;\n]\s*)*sleep[ \t]+(\d+(?:\.\d+)?)([smhd]?)\s*(?:[;\n]\s*(?:true|:)?\s*)?$/;

export function matchIdleSleep(
  input: { command: string; name?: unknown },
  running: readonly { id: string }[],
  kind: string | undefined,
): string | undefined {
  const match = ONLY_SLEEP.exec(input.command.trim());
  if (!match || Number(match[1]) * UNIT[match[2]!]! < MIN_SECONDS || input.name || running.length === 0) return undefined;
  const jobs = running.slice(0, 5).map((job) => `\`${job.id}\``).join(", ");
  const next = kind === "main"
    ? "Call `wait`: it returns as soon as one finishes."
    : "End this turn with one short line and no tool call, without `yield`: the result wakes you by itself.";
  return `[SleepGuard] Sleeping does not make a background job finish sooner. Still running: ${jobs}. Do other useful work first. If nothing is left: ${next}`;
}
