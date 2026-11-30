/**
 * vm_build가 통과한 VM 빌드(exit 0)를 정확한 커밋·트리와 함께 남기는 기록. Linux에서 빌드할 수 없는 프로젝트를
 * git_integrate가 합칠 때, 합칠 커밋과 트리가 같은 기록을 통합 검사 대신 받는다.
 * 한 줄에 JSON 하나(`~/.omp/vm-build/builds.jsonl`, 또는 `CUELO_VM_BUILD_LEDGER`)이고 덧붙이기만 한다.
 */
import { appendFile, mkdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface VmBuildRecord {
  version: 1;
  at: string;
  /** realpath한 git common dir. 같은 저장소의 main 체크아웃과 linked worktree가 같은 값을 갖는다. */
  commonDir: string;
  repo: string;
  host: string;
  vmPath: string;
  commit: string;
  tree: string;
  project: string;
  action: string;
  engine: string;
  configuration?: string;
  platform?: string;
  target?: string;
  exitCode: 0;
}

export function vmBuildLedgerPath(): string {
  return process.env.CUELO_VM_BUILD_LEDGER || join(homedir(), ".omp", "vm-build", "builds.jsonl");
}

export async function appendVmBuildRecord(path: string, record: VmBuildRecord): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await appendFile(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
}

const SHA = /^[0-9a-f]{40,64}$/;

function parseRecord(line: string): VmBuildRecord | undefined {
  try {
    const value = JSON.parse(line) as Partial<VmBuildRecord>;
    if (value?.version !== 1 || value.exitCode !== 0 || typeof value.commonDir !== "string" || typeof value.project !== "string") return undefined;
    if (typeof value.commit !== "string" || !SHA.test(value.commit) || typeof value.tree !== "string" || !SHA.test(value.tree)) return undefined;
    return value as VmBuildRecord;
  } catch {
    return undefined;
  }
}

/** 같은 저장소(common dir)의 통과 기록을 오래된 것부터 돌려준다. 기록 파일이 없으면 빈 배열이다. */
export async function readVmBuildRecords(path: string, commonDir: string): Promise<VmBuildRecord[]> {
  const text = await readFile(path, "utf8").catch(() => "");
  const repo = await realpath(commonDir).catch(() => commonDir);
  return text.split("\n").map(parseRecord).filter((record): record is VmBuildRecord => record?.commonDir === repo);
}
