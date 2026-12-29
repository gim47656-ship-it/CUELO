import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb } from "@oh-my-pi/omp-stats/db";
import { NextResponse } from "next/server";
import { RunXrayError } from "@/lib/run-xray";

let statsSync: Promise<void> | null = null;

/**
 * 읽기 전에 세션 JSONL을 `stats.db`로 증분 동기화한다. 코어는 `/usage`·`omp stats`를 열 때만
 * 동기화하므로, 이것 없이는 그 뒤에 진행된 세션이 효율 탭에서 "기록 없음"으로 보인다.
 * 바뀐 파일만 읽고(`file_offsets`), 동시 요청은 진행 중인 한 번을 같이 기다린다. 실패하면
 * 이미 쌓인 기록으로 계속 보여준다.
 */
export function syncStatsDb(): Promise<void> {
  statsSync ??= (async () => {
    try {
      await syncAllSessions({ workers: 1 });
    } finally {
      closeDb();
    }
  })()
    .catch((error: unknown) => {
      console.warn("[run-xray] stats sync failed; serving existing stats.db", error);
    })
    .finally(() => {
      statsSync = null;
    });
  return statsSync;
}

export function listLimit(value: string | null, fallback: number, maximum: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), maximum) : fallback;
}

export function listFailure(error: unknown): NextResponse {
  const status = error instanceof RunXrayError ? error.status : 500;
  return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status });
}
