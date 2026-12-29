import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { readCloudHistory } from "./cloud-deployment-history";

/** 빌드 시간이 아니라 서버가 실제로 교체된 구간. */
export interface DeployCutover { from: number; to: number }
export interface DeployReady { revision: string; at: number; publicRevision?: string }
export interface HarnessDeployEvent {
  at: number;
  kind: "start" | "ready" | "rolled-back" | "rollback-failed";
  /** start는 갱신 전, 나머지는 그 시각부터 실행되는 프로필. */
  revision: string | null;
}
export interface DeploymentHistory {
  cutovers: DeployCutover[];
  coveredFrom: number | null;
  ready: DeployReady[];
  /** 기록이 끊기거나 복구에 실패하면 이전 성공 기록이 있어도 현재판은 알 수 없다. */
  current: DeployReady | null;
  events: HarnessDeployEvent[];
  warnings: string[];
}

// PC의 갱신기가 남긴 단계 줄만 읽는다. 빌드 출력에 섞인 READY 문구는 설치 근거가 아니다.
const STEP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z) (START|DRAINED|READY|ROLLED_BACK|ROLLBACK_FAILED)(?:[ \t]+(\S+))?(?:[ \t].*)?\r?$/gm;
function parsePcLog(text: string) {
  const events: HarnessDeployEvent[] = [];
  let start: number | null = null, drained: number | null = null, end: number | null = null;
  for (const [, iso, stage, value] of text.matchAll(STEP)) {
    const at = Date.parse(iso);
    if (!Number.isFinite(at)) continue;
    if (stage === "START") {
      start ??= at;
      if (value?.startsWith("old=")) events.push({ at, kind: "start", revision: /^old=[a-f0-9]{40}$/.test(value) ? value.slice(4) : null });
    } else if (stage === "DRAINED") {
      drained ??= at;
    } else if (stage === "ROLLBACK_FAILED") {
      events.push({ at, kind: "rollback-failed", revision: null });
    } else {
      end = at;
      const revision = /^[a-f0-9]{7,40}$/.test(value) ? value : null;
      events.push({ at, kind: stage === "READY" ? "ready" : "rolled-back", revision });
    }
  }
  const from = drained ?? start;
  const cutover = from !== null && end !== null && from <= end ? { from, to: end } : null;
  return { start, cutover, events };
}

type PcLog = ReturnType<typeof parsePcLog>;
const logs = new Map<string, { size: number; mtimeMs: number; parsed: PcLog }>();
async function readPcLog(path: string): Promise<PcLog> {
  const { size, mtimeMs } = await stat(path);
  const cached = logs.get(path);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.parsed;
  const parsed = parsePcLog(await readFile(path, "utf8"));
  logs.set(path, { size, mtimeMs, parsed });
  return parsed;
}

export async function readDeploymentHistory(agentDir: string): Promise<DeploymentHistory> {
  const cloud = await readCloudHistory(agentDir);
  if (cloud) return cloud;

  const dir = join(agentDir, "..", "wsl-update");
  const history: DeploymentHistory = { cutovers: [], coveredFrom: null, ready: [], current: null, events: [], warnings: [] };
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => /^\d{8}T\d{6}Z\.log$/.test(name)).sort();
  } catch {
    history.warnings.push("배포 로그를 읽지 못했습니다.");
    return history;
  }
  for (const name of names) {
    let log: PcLog;
    try {
      log = await readPcLog(join(dir, name));
    } catch {
      history.current = null;
      history.coveredFrom = null;
      if (!history.warnings.length) history.warnings.push("일부 배포 로그를 읽지 못했습니다.");
      continue;
    }
    if (log.start !== null) history.coveredFrom ??= log.start;
    if (log.cutover) history.cutovers.push(log.cutover);
    for (const event of log.events) {
      const { revision, at, kind } = event;
      // 옛 PC 로그의 짧은 SHA는 저장소에서 풀어야 한다. 하네스별 통계에는 전체 SHA만 쓴다.
      history.events.push(revision && revision.length !== 40 ? { ...event, revision: null } : event);
      if (kind === "ready" && revision) {
        history.current = { revision, at };
        history.ready.push(history.current);
      } else if (!revision || !history.current || !revision.startsWith(history.current.revision)) {
        history.current = null;
      }
    }
  }
  history.cutovers.sort((a, b) => a.from - b.from);
  history.ready.sort((a, b) => a.at - b.at);
  if (!history.current && !history.warnings.length) history.warnings.push("현재 배포판의 READY 기록을 확인하지 못했습니다.");
  return history;
}
