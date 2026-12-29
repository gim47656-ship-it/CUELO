import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CiRun } from "./deploy";
import { PUBLIC_MIRROR, publicRevision as parsePublication } from "./public-revision.mjs";

const exec = promisify(execFile);
const SOURCE = "gim47656-ship-it/CUELO-private";
const PUBLISH = "Publish public mirror";
const SHA = /^[a-f0-9]{40}$/;
const timeout = 10_000;

async function privateCommit(repo: string, revision: string): Promise<string | null> {
  const prefix = revision.toLowerCase();
  if (SHA.test(prefix)) return prefix;
  if (!/^[a-f0-9]{7,39}$/.test(prefix)) return null;
  try {
    const { stdout } = await exec("git", ["-C", repo, "rev-parse", "--verify", `${prefix}^{commit}`], { timeout });
    const commit = stdout.trim();
    return SHA.test(commit) && commit.startsWith(prefix) ? commit : null;
  } catch {
    return null;
  }
}

// 두 건 이상이면 어느 push의 실행인지 확정할 수 없다. 실행이 없는 경우와 조회 오류는 구분한다.
async function pushRun(repo: string, commit: string, workflow: string) {
  const { stdout } = await exec("gh", ["run", "list", "--repo", repo, "--branch", "main", "--event", "push",
    "--workflow", workflow, "--commit", commit, "--limit", "2", "--json",
    "databaseId,headSha,headBranch,event,workflowName,status,conclusion,createdAt"], { timeout });
  const runs: unknown = JSON.parse(stdout);
  if (!Array.isArray(runs) || runs.length > 1) throw Error("Expected at most one push run");
  if (!runs.length) return null;
  const run: Record<string, unknown> = runs[0];
  if (run?.headSha !== commit || run.headBranch !== "main" || run.event !== "push" || run.workflowName !== workflow) {
    throw Error("Unexpected push run");
  }
  const { databaseId, status, conclusion, createdAt } = run;
  if (typeof databaseId !== "number" || !Number.isSafeInteger(databaseId) || databaseId <= 0 ||
      typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt)) ||
      typeof status !== "string" || !status || (conclusion != null && typeof conclusion !== "string") ||
      (status === "completed" && !conclusion?.trim())) {
    throw Error("Unverified push run");
  }
  return { databaseId, status, conclusion: conclusion ?? undefined, headSha: commit, createdAt };
}

async function mirrorCommit(commit: string): Promise<string | null> {
  const publication = await pushRun(SOURCE, commit, PUBLISH);
  if (publication?.status !== "completed" || publication.conclusion !== "success") return null;
  const { stdout } = await exec("gh", ["run", "view", String(publication.databaseId), "--repo", SOURCE, "--log"],
    { timeout, maxBuffer: 32 * 1024 * 1024 });
  return parsePublication(stdout);
}

async function ci(repo: string, commit: string): Promise<CiRun | null> {
  const run = await pushRun(repo, commit, "CI");
  if (!run) return null;
  const { headSha, createdAt, status, conclusion } = run;
  return { headSha, createdAt, status, conclusion, workflowName: repo === SOURCE ? "비공개 CI" : "공개 CI" };
}

async function publicCi(commit: string, receipt?: string | null): Promise<CiRun | null> {
  const mirror = receipt ?? await mirrorCommit(commit);
  if (mirror === null) return null;
  if (!SHA.test(mirror)) throw Error("Expected full public SHA");
  return ci(PUBLIC_MIRROR, mirror);
}

/** 수령증의 공개 SHA가 없으면 같은 비공개 push의 게시 로그만 근거로 삼는다. */
export async function ciForRevision(repo: string, revision: string, publicRevision?: string | null): Promise<CiRun[] | null> {
  const commit = await privateCommit(repo, revision);
  if (!commit) return null;
  const results = await Promise.allSettled([ci(SOURCE, commit), publicCi(commit, publicRevision)]);
  const runs = results.flatMap(result => result.status === "fulfilled" && result.value ? [result.value] : []);
  // 반대편 조회 오류로 이미 확인한 CI 실패까지 지우지 않는다.
  if (results.some(result => result.status === "rejected") && !runs.some(run => run.status === "completed" && run.conclusion !== "success")) return null;
  return runs;
}
