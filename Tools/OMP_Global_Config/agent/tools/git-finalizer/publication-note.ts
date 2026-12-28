import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Exec } from "../../extensions/lib/cross-review";

/** 방금 올린 것과 올린 곳. `previous`는 대상 브랜치의 앞 커밋이며 여러 커밋을 한 번에 올렸을 때 준다. 없으면 그 커밋 하나만 본다. */
export interface Push { commit: string; remote: string; ref: string; previous?: string; resumed?: boolean }

/**
 * 공개 미러(`.publicignore`와 `.github/workflows/publish-public.yml`)가 있는 저장소에서, 방금 push한 커밋이 미러에 닿는지와
 * 무엇을 기다려야 하는지 알려 준다. 2026-11-03: Main이 비공개 무결성 목록만 바꾼 커밋의 게시 실행을 10분 기다렸고(그런 커밋은
 * 게시·공개 CI가 생기지 않는다) 같은 내용의 10-21 기억이 있었지만 회상되지 않았다. 게시 워크플로처럼
 * `git ls-files -ci --exclude-from=.publicignore`로 비공개 파일을 가르되, 규칙과 경로는 작업 폴더가 아니라 push한
 * 커밋에서 읽는다: 그 커밋의 `.publicignore`, 그 커밋과 앞 커밋 트리(`--with-tree`, 지운 파일은 앞 커밋에만 있다). 게시 기준 파일
 * 자체는 워크플로가 건너뛰지 않으므로 늘 공개로 센다. 어느 조회든 실패하면 안내를 빼고 성공 응답은 그대로 둔다.
 */
export async function publicationNote(root: string, { commit, remote, ref, previous, resumed }: Push, exec: Exec): Promise<string | undefined> {
  const git = (args: string[]) => exec("git", ["-C", root, ...args], { cwd: root });
  if ((await git(["cat-file", "-e", `${commit}:.github/workflows/publish-public.yml`])).code !== 0) return undefined;
  const rules = await git(["show", `${commit}:.publicignore`]);
  if (rules.code !== 0) return undefined;
  // 게시 실행을 먼저 보고(2026-12-01 공개 CI만 기다리다 게시 실패를 놓쳤다), 공개 CI는 게시 로그의 공개 커밋으로 찾는다(2026-12-07 제목으로
  // 찾다 놓쳤다). 그 순서는 감시 스크립트가 지킨다. 전에는 gh 명령 여섯 개를 여기에 풀어 써 게시마다 980자가 붙었다.
  // 스크립트는 자기 안에 적힌 저장소의 main만 보므로 그곳에 올렸을 때만 명령을 적는다.
  const watcher = "Tools/CUELO_Setup/watch-ci.mjs";
  const script = await git(["show", `${commit}:${watcher}`]);
  const url = await git(["remote", "get-url", "--push", remote]);
  const slug = url.code === 0 ? /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\s*$/.exec(url.stdout)?.[1] : undefined;
  const watch = ref === "refs/heads/main" && slug !== undefined && script.code === 0 && script.stdout.includes(`source = '${slug}'`)
    ? `배포하면 \`update.sh --after-ci\`가 게시와 CI를 함께 확인하니 따로 기다리지 않는다. 배포하지 않으면 저장소 루트에서 \`bun ${watcher} ${commit}\` 하나로 끝까지 확인하고, 실패하면 바로 원인을 보고한다. 실행이 없다고 나오면 rule://deploy-ops의 「CI 없음」으로 판정한다.`
    : "이 커밋의 'Publish public mirror' 실행을 끝까지 본 뒤, 성공하면 그 로그에 나온 공개 커밋의 CI를 본다. 실패하면 바로 원인을 보고한다.";
  if (resumed) return `공개 미러: 미전송 커밋을 함께 보내 이 커밋만으로는 판정하지 않았다. 공개 파일이 포함됐을 수 있다. ${watch}`;
  const changed = await git(previous
    ? ["diff", "--name-only", "-z", "--no-renames", previous, commit]
    : ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--root", commit]);
  if (changed.code !== 0) return undefined;
  const files = changed.stdout.split("\0").filter(Boolean);
  if (files.length === 0) return undefined;
  const trees = [commit];
  if (previous) trees.push(previous);
  else {
    // `rev-list --parents`는 커밋과 부모들을 한 줄로 낸다. 조회 실패와 첫 커밋(부모 없음)을 구분한다.
    const lineage = await git(["rev-list", "--parents", "-n", "1", commit]);
    if (lineage.code !== 0) return undefined;
    trees.push(...lineage.stdout.trim().split(/\s+/).slice(1, 2));
  }
  const dir = await mkdtemp(join(tmpdir(), "omp-publication-note-"));
  try {
    const rulesPath = join(dir, "publicignore");
    await writeFile(rulesPath, rules.stdout, "utf8");
    const privateFiles = new Set<string>();
    for (const tree of trees) {
      const ignored = await git(["ls-files", "-z", "-ci", `--exclude-from=${rulesPath}`, `--with-tree=${tree}`, "--", ...files]);
      if (ignored.code !== 0) return undefined;
      for (const file of ignored.stdout.split("\0")) if (file) privateFiles.add(file);
    }
    const publicationInputs = [".publicignore", ".publicdeny", ".github/workflows/publish-public.yml"];
    const publicFiles = files.filter((file) => publicationInputs.includes(file) || !privateFiles.has(file));
    if (publicFiles.length === 0) {
      return "공개 미러: 이번에 올린 것은 비공개 파일만 바꿨다. 게시·공개 CI 실행이 생기지 않으니 기다리지 않는다(배포가 필요하면 앞 커밋의 공개 CI 결과를 그대로 쓴다).";
    }
    return `공개 미러: 공개 파일 ${publicFiles.length}개가 바뀌어 게시 실행과 공개 CI가 돈다. ${watch}`;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
