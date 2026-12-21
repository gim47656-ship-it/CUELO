import { NextResponse } from "next/server";
import {
  EXPERIMENT_DEFAULT_SESSIONS,
  EXPERIMENT_MAX_SESSIONS,
  HARNESS_UNKNOWN_FILTER,
  type ExperimentGroupBy,
  type ExperimentScope,
} from "@/lib/run-xray-types";
import { listExperiments, syncStatsDb } from "@/lib/run-xray";
import { isApiRequestAllowed } from "@/lib/request-security";
import { listFailure, listLimit } from "../runs/list";

export const dynamic = "force-dynamic";

// GET /api/experiments?folder=<folder>&sessions=<n>&scope=all|attributed&groupBy=config|harness&harness=<revision>|unknown
// - 구성별 집계 비교. groupBy·harness를 생략하면 기존과 같은 구성별 묶음이다.
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  try {
    const params = new URL(req.url).searchParams;
    const rawFolder = params.get("folder");
    const folder = rawFolder && rawFolder.trim() ? rawFolder : null;
    const sessions = listLimit(params.get("sessions"), EXPERIMENT_DEFAULT_SESSIONS, EXPERIMENT_MAX_SESSIONS);
    // 아는 값 하나만 인정하고 나머지는 기본 범위로 떨어뜨린다.
    const scope: ExperimentScope = params.get("scope") === "attributed" ? "attributed" : "all";
    const groupBy: ExperimentGroupBy = params.get("groupBy") === "harness" ? "harness" : "config";
    // 하네스 필터는 40자 revision과 `unknown`만 인정한다. 그 밖의 값은 필터 없음이다.
    const rawHarness = params.get("harness");
    const harness = rawHarness === HARNESS_UNKNOWN_FILTER || (rawHarness !== null && /^[0-9a-f]{40}$/.test(rawHarness))
      ? rawHarness
      : null;
    await syncStatsDb();
    return NextResponse.json(await listExperiments(folder, sessions, scope, groupBy, harness));
  } catch (error) {
    return listFailure(error);
  }
}
