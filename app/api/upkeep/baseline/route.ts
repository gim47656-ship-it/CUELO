import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { replaceBaseline } from "@/lib/upkeep/baseline";
import { findRepo, refreshUpkeepAfterMarkChange } from "@/lib/upkeep/collect";
import { readDeploymentHistory } from "@/lib/deployment-history";

export const dynamic = "force-dynamic";
const exec = promisify(execFile);

/**
 * POST { reason } → 「안정 기준 대비」의 기준판을 현재 설치가 확인된 리비전으로 바꾼다. 사용자가 화면에서
 * 사유를 적어 고를 때만 부른다. 이전 기준과 사유는 기준선 파일의 이력에 남고, 새 기준은 그 리비전 실행분이 쌓인 뒤 고정된다.
 */
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  if (!hasJsonContentType(req)) return NextResponse.json({ error: "application/json body required" }, { status: 415 });
  let reason: unknown;
  try {
    reason = ((await req.json()) as { reason?: unknown } | null)?.reason;
  } catch {
    return NextResponse.json({ error: "Malformed JSON body" }, { status: 400 });
  }
  if (typeof reason !== "string") return NextResponse.json({ error: "reason must be a string" }, { status: 400 });
  const agentDir = getAgentDir();
  const { ready, current } = await readDeploymentHistory(agentDir);
  const deployed = current?.revision;
  const repo = findRepo();
  if (!deployed || !repo) return NextResponse.json({ error: "배포 기록이나 저장소를 찾지 못했습니다." }, { status: 400 });
  let version: string;
  try {
    const text = (await exec("git", ["-C", repo, "show", `${deployed}:package.json`], { timeout: 10000 })).stdout;
    version = String((JSON.parse(text) as { version?: unknown }).version ?? "");
    if (!version) throw new Error("version missing");
  } catch {
    return NextResponse.json({ error: `배포 리비전 ${deployed.slice(0, 12)}의 버전을 읽지 못했습니다(git fetch가 필요할 수 있습니다).` }, { status: 400 });
  }
  try {
    replaceBaseline(agentDir, { version, privateSha: deployed, publicSha: current?.publicRevision ?? null, reason }, ready, new Date());
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400 });
  }
  try { return NextResponse.json(await refreshUpkeepAfterMarkChange()); }
  catch { return NextResponse.json({ error: "Upkeep scan failed" }, { status: 500 }); }
}
