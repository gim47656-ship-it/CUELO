/**
 * 작업이 끝난 뒤 남은 작업 공간(2026-10-31 사용자 결정): 세션 기록이 끊긴 worktree, origin/main에 이미 들어간 원격
 * `wt/*` 브랜치, worktree용 기억 bank(`wt-*`). 지금 상태를 보는 값이라 기간 비교도 고침 표시도 하지 않는다.
 */
import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { reviewLeftovers, type LeftoverReview } from "../session-worktree/leftovers";
import { lastReflogAt, listWorktrees } from "../worktree";
import { nightlyBranchRetained, STALE_WORKTREE_MS } from "./criteria";

const exec = promisify(execFile);

export type WorkspaceLeftovers = {
  /**
   * 마지막 사용이 STALE_WORKTREE_MS보다 오래된 worktree. `lastActive`는 마지막 세션 기록 시각(ms), 14일 안에 없으면 null.
   * `review`는 남은 변경을 받아 둔 origin/main과 견준 결과이고, 견주지 못했으면 null이다.
   */
  worktrees: { path: string; branch: string | null; lastActive: number | null; activeAt?: number | null; review?: LeftoverReview | null }[] | null;
  /** origin/main에 병합된 원격 `wt/*` 브랜치 */
  branches: string[] | null;
  /** `wt-`로 시작하는 기억 bank 이름 */
  banks: string[] | null;
  warnings: string[];
};

/**
 * `cwdActivity`는 세션 스캔이 모은 세션 cwd별 마지막 기록 시각이다. 그 worktree나 하위 폴더에서 연 세션을 사용으로 본다.
 * 다른 cwd의 세션이 만들거나 고친 worktree는 세션 기록이 없으므로 그 worktree의 git 활동 시각(HEAD, reflog)도 사용으로 본다.
 * index는 `git status`만으로도 바뀌어 뺀다.
 * 그래야 방금 만든 worktree를 「3일 넘게 기록 없음」으로 세지 않는다(2026-11-16 점검: 11:43에 만든 worktree가 16:29에 잡혔다).
 * 세션 기록을 다 읽지 못했으면 null을 받아 worktree는 확인하지 않는다(쓰이는 worktree를 남은 것으로 세지 않게).
 * 원격 브랜치는 받아 둔 origin 참조로만 본다(fetch 안 함). 보존 기간 안의 야간 브랜치는 아침 보고가 쓰므로 세지 않는다.
 */
export async function inspectWorkspace(repo: string | null, agentDir: string, cwdActivity: Record<string, number> | null, now: number): Promise<WorkspaceLeftovers> {
  const warnings: string[] = [];
  let worktrees: WorkspaceLeftovers["worktrees"] = null, branches: WorkspaceLeftovers["branches"] = null, banks: WorkspaceLeftovers["banks"] = null;
  if (repo) {
    if (!cwdActivity) warnings.push("세션 기록을 다 읽지 못해 worktree가 쓰이는지 확인하지 못했습니다.");
    else {
      try {
        const activity = Object.entries(cwdActivity);
        const lastActive = (path: string) => activity.reduce<number | null>((last, [cwd, at]) =>
          (cwd === path || cwd.startsWith(`${path}/`)) && at > (last ?? -Infinity) ? at : last, null);
        const candidates = (await listWorktrees(repo))
          .filter((w) => !w.isMain)
          .map((w) => ({ path: w.path, branch: w.branch, lastActive: lastActive(w.path) }))
          .filter((w) => w.lastActive === null || now - w.lastActive > STALE_WORKTREE_MS);
        worktrees = [];
        for (const w of candidates) {
          const at = await gitActivity(w.path);
          // activeAt: 탐지기가 쓰는 두 기준(세션 기록, HEAD·reflog) 중 더 늦은 시각. 야간 묶음의 「3일보다 젊은 오검출」 집계가 쓴다.
          const activeAt = Math.max(w.lastActive ?? -Infinity, at ?? -Infinity);
          if (at !== null && now - at <= STALE_WORKTREE_MS) continue;
          const review = await reviewLeftovers(w.path, "refs/remotes/origin/main").catch(() => null);
          worktrees.push({ ...w, activeAt: Number.isFinite(activeAt) ? activeAt : null, review });
        }
      } catch {
        warnings.push("worktree 목록을 읽지 못했습니다.");
      }
    }
    try {
      const { stdout } = await exec("git", ["-C", repo, "branch", "-r", "--merged", "origin/main", "--format=%(refname:short)"], { timeout: 10000 });
      branches = stdout.split("\n").map((x) => x.trim()).filter((x) => x.startsWith("origin/wt/") && !nightlyBranchRetained(x, now));
    } catch {
      warnings.push("origin/main에 병합된 원격 브랜치를 확인하지 못했습니다.");
    }
  } else warnings.push("저장소를 찾지 못해 worktree와 원격 브랜치를 확인하지 못했습니다.");
  try {
    banks = (await readdir(join(agentDir, "memories", "mnemopi", "banks"))).filter((name) => name.startsWith("wt-"));
  } catch (error) {
    // bank 디렉터리가 없으면 남은 bank도 없다.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") banks = [];
    else warnings.push("기억 bank 목록을 읽지 못했습니다.");
  }
  return { worktrees, branches, banks, warnings };
}

/** worktree 전용 HEAD 수정 시각과 reflog 마지막 항목 시각 중 더 늦은 것. reflog는 gc가 파일을 다시 써서 수정 시각을 쓰지 않는다. 둘 다 못 읽으면 null(남은 것으로 센다). */
async function gitActivity(path: string): Promise<number | null> {
  const gitPath = async (name: string) =>
    (await exec("git", ["-C", path, "rev-parse", "--path-format=absolute", "--git-path", name], { timeout: 10000 })).stdout.trim();
  let latest: number | null = null;
  try { latest = (await stat(await gitPath("HEAD"))).mtimeMs; } catch { /* 없는 파일은 건너뛴다 */ }
  try {
    const at = await lastReflogAt(await gitPath("logs/HEAD"));
    if (at !== null && (latest === null || at > latest)) latest = at;
  } catch { /* 경로를 못 읽으면 건너뛴다 */ }
  return latest;
}

/** 야간 묶음에 싣는 남은 worktree 나이 집계(비식별 정수만). 탐지된 수와 그중 마지막 사용이 3일보다 젊은(= 오검출) 수. */
export interface WorkspaceAgeExport {
  detected: number;
  younger: number;
}

/** worktree 목록을 확인하지 못했으면 null(미측정). 탐지기가 3일 넘은 것만 남기므로 younger는 늘 0이어야 하고, 0이 아니면 오검출이다. */
export function workspaceAge(w: WorkspaceLeftovers, now: number): WorkspaceAgeExport | null {
  if (w.worktrees === null) return null;
  // 세션 기록도 git 시각도 읽지 못한 worktree는 나이를 알 수 없다: 「3일 안 0개」로 단정하지 않고 미측정으로 둔다.
  if (w.worktrees.some((t) => t.lastActive === null && (t.activeAt ?? null) === null)) return null;
  const younger = w.worktrees.filter((t) => {
    const at = Math.max(t.lastActive ?? -Infinity, t.activeAt ?? -Infinity);
    return Number.isFinite(at) && now - at < STALE_WORKTREE_MS;
  }).length;
  return { detected: w.worktrees.length, younger };
}
