// 이 세션 Main이 띄운 이름 붙은 bash 서비스를 본다. maker-runtime이 정리 전 자기 job 점유를 막을 때 쓴다.
// 이름 붙은 서비스는 AsyncJobManager 행이 아니어서 bash·proc 결과로만 보인다.
import { didNotSucceed } from "./tool-outcome";

const STARTED = /^(?:running|ready|starting|restarting)$/u;
const LISTED_ACTIVE = /^(?:running|ready|starting|restarting|stopping)$/u;
const ENDED = /^(?:exited|failed)$/u;

function fieldOf(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
}

export interface ServiceToolResult {
  toolName: string;
  isError?: boolean;
  input?: unknown;
  details?: unknown;
}

/** 서비스 주 프로세스가 아직 있는지. 권한 없음(EPERM)은 살아 있는 것으로 본다. */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * 이 세션이 bash `name`으로 띄워 아직 끝났다고 관측되지 않은 서비스. 값은 띄운 명령이다.
 * 서비스가 스스로 끝나거나 `o2ctl services stop`으로 멈추면 bash·proc 결과가 오지 않아 이름이 남았고, 정리 가드가 끝난 서비스를 이유로
 * `rm`을 막았다(사무실 11-27 codex-login·hanse-filecb 4건). 띄울 때 받은 pid가 이미 없으면 읽을 때 뺀다. pid를 모르면 그대로 둔다.
 */
export class LiveServices {
  readonly #services = new Map<string, { command: string; pid?: number }>();
  readonly #isAlive: (pid: number) => boolean;

  constructor(isAlive: (pid: number) => boolean = processAlive) {
    this.#isAlive = isAlive;
  }

  /** bash 결과에는 그 호출의 명령을 함께 넘긴다. */
  observe(event: ServiceToolResult, command = ""): void {
    if (didNotSucceed(event)) return;
    if (event.toolName === "bash") {
      const service = fieldOf(event.details, "service");
      const name = fieldOf(service, "name");
      if (typeof name !== "string" || !name) return;
      const pid = fieldOf(service, "pid");
      if (STARTED.test(String(fieldOf(service, "state")))) {
        this.#services.set(name, { command, ...(typeof pid === "number" && Number.isInteger(pid) && pid > 0 ? { pid } : {}) });
      } else this.#services.delete(name);
      return;
    }
    if (event.toolName !== "read" && event.toolName !== "write") return;
    const path = fieldOf(event.input, "path");
    if (typeof path !== "string" || !/^proc:\/\//u.test(path)) return;
    const proc = fieldOf(event.details, "proc");
    const daemon = fieldOf(proc, "daemon");
    const name = fieldOf(daemon, "key") ?? fieldOf(daemon, "name");
    if (typeof name === "string" && ENDED.test(String(fieldOf(daemon, "state")))) this.#services.delete(name);
    else this.#refreshPid(daemon);
    if (event.toolName !== "read" || !/^proc:\/\/\/?$/u.test(path)) return;
    const daemons = fieldOf(proc, "daemons");
    if (!Array.isArray(daemons)) return;
    const active = new Set(daemons.flatMap((item) => {
      const serviceName = fieldOf(item, "key") ?? fieldOf(item, "name");
      return typeof serviceName === "string" && LISTED_ACTIVE.test(String(fieldOf(item, "state"))) ? [serviceName] : [];
    }));
    for (const serviceName of [...this.#services.keys()]) {
      if (!active.has(serviceName)) this.#services.delete(serviceName);
    }
    for (const item of daemons) this.#refreshPid(item);
  }

  /**
   * `proc://<name>/mode` detached 전환은 코어가 서비스를 다시 띄워 pid가 바뀐다. 살아 있다고 보인 서비스는 그 결과의 첫 pid로 바꾸고,
   * pid가 없으면 모르는 상태로 돌린다. 옛 pid만 보고 살아 있는 서비스를 빼지 않게 한다.
   */
  #refreshPid(daemon: unknown): void {
    const name = fieldOf(daemon, "key") ?? fieldOf(daemon, "name");
    const service = typeof name === "string" ? this.#services.get(name) : undefined;
    if (!service || !LISTED_ACTIVE.test(String(fieldOf(daemon, "state")))) return;
    const pids = fieldOf(daemon, "pids");
    const pid = Array.isArray(pids) ? pids[0] : undefined;
    if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) service.pid = pid;
    else delete service.pid;
  }

  /** 띄울 때 받은 pid가 이미 없는 서비스를 뺀 [이름, 명령]. */
  entries(): [string, string][] {
    return this.#live().map(([name, service]) => [name, service.command]);
  }

  names(): string[] {
    return this.#live().map(([name]) => name);
  }

  // 죽은 pid의 서비스는 보여 주지만 않고 지우지 않는다. detached 재실행에서 옛 pid가 끝난 뒤 mode 결과가 늦게 와도
  // 명령이 남아 있어야 새 pid로 되살아난다(12-01 교차 검토 R1-OAI-1).
  #live(): [string, { command: string; pid?: number }][] {
    return [...this.#services].filter(([, service]) => service.pid === undefined || this.#isAlive(service.pid));
  }

  clear(): void {
    this.#services.clear();
  }
}
