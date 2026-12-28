import { NextResponse } from "next/server";
import { access } from "fs/promises";

const pathExists = (target: string) => access(target).then(() => true, () => false);
import { addWorktree, listWorktrees, RemoteBranchRefusal, removeMergedRemoteBranch, removeWorktree, resolveProject } from "@/lib/worktree";
import { allowFileRoot, getAllowedFileRoots, isExistingFilePathAllowed, isFilePathAllowed } from "@/lib/file-access";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { getLiveSessionWorktreeUses, reserveWorktreeRemoval } from "@/lib/rpc-manager";
import { sweepUnusedSessionWorktrees } from "@/lib/session-worktree/runtime";
import { createBackgroundSweeper } from "./background-sweep";

const SWEEP_COOLDOWN_MS = 60_000;

/** Opportunistic cleanup of unused session worktrees. Listing never waits for
 *  it; each project is swept at most once per cooldown, never concurrently. */
const scheduleSweep = createBackgroundSweeper({
  sweep: sweepUnusedSessionWorktrees,
  cooldownMs: SWEEP_COOLDOWN_MS,
  onError: (error) => console.error("[session-worktree] opportunistic cleanup failed:", error),
});

/** Same gate as /api/files: only session cwds / project roots / explicitly
 *  allowed dirs may be inspected or mutated through this endpoint. */
async function checkCwdAllowed(cwd: string): Promise<NextResponse | null> {
  const allowedRoots = await getAllowedFileRoots();
  if (!isFilePathAllowed(cwd, allowedRoots) || !isExistingFilePathAllowed(cwd, allowedRoots)) {
    return NextResponse.json({ error: "Access denied" }, { status: 403 });
  }
  return null;
}

// GET /api/worktrees?cwd=  →  { projectRoot, isGit, isTopLevel, worktrees }
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  try {
    const cwd = new URL(req.url).searchParams.get("cwd");
    if (!cwd) {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(cwd);
    if (denied) return denied;

    const project = await resolveProject(cwd);
    let worktrees: Awaited<ReturnType<typeof listWorktrees>> = [];
    let isGit = true;
    try {
      // For a removed-worktree cwd (session of a deleted worktree), fall back
      // to the inferred project root so the switcher still shows the project.
      const target = (await pathExists(cwd)) ? cwd : project.projectRoot;
      void scheduleSweep(project.projectRoot, target);
      worktrees = await listWorktrees(target);
    } catch {
      isGit = false;
    }
    // Every listed path is a git-verified worktree of this project; allow the
    // file explorer to browse them even before they have any session (the
    // in-memory allowlist from addWorktree does not survive server restarts).
    for (const w of worktrees) allowFileRoot(w.path);
    return NextResponse.json({
      projectRoot: project.projectRoot,
      isGit,
      isTopLevel: project.isTopLevel,
      worktrees,
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// POST /api/worktrees  body: { cwd, branch }  →  { path, branch }
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  try {
    const body = await req.json() as { cwd?: string; branch?: string };
    if (!body.cwd || typeof body.cwd !== "string") {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    if (!body.branch || typeof body.branch !== "string") {
      return NextResponse.json({ error: "branch is required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;
    if (!(await pathExists(body.cwd))) {
      return NextResponse.json({ error: `Directory does not exist: ${body.cwd}` }, { status: 400 });
    }

    const result = await addWorktree(body.cwd, body.branch);
    return NextResponse.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return NextResponse.json({ error: message }, { status: 400 });
  }
}

/** Sessions working on `branch`, also from another clone of the repository. */
async function sessionsOnBranch(branch: string): Promise<string[]> {
  const busy: string[] = [];
  for (const { id, cwd } of getLiveSessionWorktreeUses()) {
    if ((await resolveProject(cwd)).branch === branch) busy.push(id);
  }
  return busy;
}

// DELETE /api/worktrees  body: { cwd, path, force? } or { cwd, remoteBranch }
export async function DELETE(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }

  try {
    const body = await req.json() as { cwd?: string; path?: string; force?: boolean; remoteBranch?: string };
    if (!body.cwd || typeof body.cwd !== "string") {
      return NextResponse.json({ error: "cwd is required" }, { status: 400 });
    }
    const { path, remoteBranch } = body;
    if (remoteBranch !== undefined) {
      if (typeof remoteBranch !== "string" || path !== undefined) {
        return NextResponse.json({ error: "Pass either path or remoteBranch" }, { status: 400 });
      }
      const denied = await checkCwdAllowed(body.cwd);
      if (denied) return denied;
      return NextResponse.json({ success: true, ...await removeMergedRemoteBranch(body.cwd, remoteBranch, sessionsOnBranch) });
    }
    if (!path || typeof path !== "string") {
      return NextResponse.json({ error: "path is required" }, { status: 400 });
    }
    const denied = await checkCwdAllowed(body.cwd);
    if (denied) return denied;

    // force는 git의 미커밋 변경만 무시한다. 그 폴더에서 아직 도는 세션·Maker·job은 force로도 지우지 않는다.
    const reservation = reserveWorktreeRemoval(path);
    if (reservation.busy.length > 0) {
      return NextResponse.json({
        error: `Worktree still has running sessions; not removed: ${reservation.busy.join(", ")}`,
        dirty: false,
        busy: reservation.busy,
      }, { status: 409 });
    }
    try {
      await removeWorktree(body.cwd, path, body.force === true);
    } finally {
      reservation.release();
    }
    return NextResponse.json({ success: true });
  } catch (error) {
    if (error instanceof RemoteBranchRefusal) return NextResponse.json({ error: error.message }, { status: error.status });
    const message = error instanceof Error ? error.message : String(error);
    // git refuses to remove dirty worktrees without --force; surface that so
    // the UI can offer a force-remove confirmation.
    const dirty = /contains modified or untracked files|is dirty/i.test(message);
    return NextResponse.json({ error: message, dirty }, { status: dirty ? 409 : 400 });
  }
}
