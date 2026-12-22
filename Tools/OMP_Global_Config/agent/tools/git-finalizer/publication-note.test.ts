import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnExec } from "../../extensions/lib/cross-review";
import { publicationNote } from "./index";

// 실제 git 저장소에 커밋을 만들고, 그 커밋이 공개 미러에 닿는지에 따른 git_finalize 결과 안내를 본다.
const roots: string[] = [];
const exec = spawnExec();

function git(cwd: string, args: string[]): string {
  const result = Bun.spawnSync({ cmd: ["git", ...args], cwd, stdout: "pipe", stderr: "pipe" });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString().trim();
}

async function put(root: string, path: string, text: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
}

async function commit(root: string, message: string): Promise<string> {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", message]);
  return git(root, ["rev-parse", "HEAD"]);
}

async function mirroredRepository(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "omp-publication-note-"));
  roots.push(root);
  git(root, ["init", "-q", "--initial-branch=main"]);
  git(root, ["config", "user.name", "Test"]);
  git(root, ["config", "user.email", "test@example.com"]);
  await put(root, ".publicignore", "doc/\nHANDOFF.md\nprivate-manifest.json\n");
  await put(root, ".github/workflows/publish-public.yml", "on: push\n");
  await put(root, "src/app.ts", "export {};\n");
  await put(root, "doc/record.md", "# record\n");
  await put(root, "HANDOFF.md", "# handoff\n");
  await put(root, "private-manifest.json", "{}\n");
  await commit(root, "initial");
  return root;
}

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

describe("publicationNote", () => {
  test("비공개 파일만 바꾼 커밋은 게시·공개 CI를 기다리지 말라고 알린다", async () => {
    const root = await mirroredRepository();
    await put(root, "private-manifest.json", '{"v":2}\n');
    await put(root, "HANDOFF.md", "# handoff 2\n");
    const sha = await commit(root, "private only");
    expect(await publicationNote(root, sha, false, exec)).toContain("비공개 파일만 바꿨다");
  });

  test("공개 파일이 바뀐 커밋은 게시 실행을 먼저, 실패하면 즉시 보고한 뒤 성공해야 공개 미러 CI를 기다리라고 알린다", async () => {
    const root = await mirroredRepository();
    await put(root, "src/app.ts", "export const x = 1;\n");
    await put(root, "doc/record.md", "# record 2\n");
    const sha = await commit(root, "public change");
    const note = await publicationNote(root, sha, false, exec);
    expect(note).toContain("공개 파일 1개");
    expect(note).toContain("공개 미러 CI");
    // 2026-12-01 게시 실행이 실패했는데 공개 CI만 기다려 놓친 사고를 고정한다.
    expect(note).toContain(`gh run list -w "Publish public mirror" --commit ${sha} --json databaseId`);
    expect(note).toContain("gh run view <id> --log-failed");
    expect(note).not.toContain("게시 실행(Publish public mirror)과 웹 릴리스는 기다리지 않는다");
    expect(note.indexOf("Publish public mirror")).toBeLessThan(note.indexOf("공개 미러 CI를 run id로"));
    // 2026-12-01 사용자 결정: 배포 준비는 Linux 잡만 본다(macOS 대기가 배포를 막지 않는다).
    expect(note).toContain("Linux 잡만");
    expect(note).toContain("darwin");
    expect(note).toContain("대기·취소·생략");
    expect(note).toContain("Linux 배포를 막지 않고");
    expect(note).toContain("실패한 darwin 잡은 보고한다");
    expect(note.indexOf("즉시")).toBeLessThan(note.indexOf("성공한 뒤에만"));
    // 2026-12-07 사무실: 제목으로 공개 CI를 찾다 실패를 놓쳤다. 게시 로그의 공개 커밋으로 찾게 한다.
    expect(note).toContain("grep -m1 -oE 'PUBLIC_COMMIT=[^[:space:]]+'");
    expect(note).toContain("--workflow CI --commit <sha>");
  });

  test("origin이 GitHub이면 조회 명령에 비공개 저장소를 -R로 적는다", async () => {
    const root = await mirroredRepository();
    git(root, ["remote", "add", "origin", "https://github.com/owner/public-repo.git"]);
    git(root, ["remote", "set-url", "--push", "origin", "https://github.com/owner/private-repo.git"]);
    await put(root, "src/app.ts", "export const x = 2;\n");
    const sha = await commit(root, "public change");
    const note = await publicationNote(root, sha, false, exec);
    expect(note).toContain(`gh run list -R owner/private-repo -w "Publish public mirror" --commit ${sha}`);
    expect(note).toContain("gh run view <id> -R owner/private-repo --log-failed");
  });

  test("비공개 파일을 지운 커밋은 비공개로, 게시 기준 파일을 바꾼 커밋은 공개로 본다", async () => {
    const root = await mirroredRepository();
    git(root, ["rm", "-q", "doc/record.md"]);
    const removed = await commit(root, "remove private");
    expect(await publicationNote(root, removed, false, exec)).toContain("비공개 파일만 바꿨다");

    await put(root, ".publicignore", "doc/\nHANDOFF.md\nprivate-manifest.json\n.publicignore\n");
    const rules = await commit(root, "change publication rules");
    expect(await publicationNote(root, rules, false, exec)).toContain("공개 파일 1개");
  });

  test("판정은 작업 폴더가 아니라 push한 커밋의 규칙을 따른다", async () => {
    const root = await mirroredRepository();
    await put(root, "HANDOFF.md", "# handoff 2\n");
    const sha = await commit(root, "private");
    await put(root, ".publicignore", "");
    expect(await publicationNote(root, sha, false, exec)).toContain("비공개 파일만 바꿨다");
  });

  test("부모 커밋 조회가 실패하면 판정 안내를 붙이지 않는다", async () => {
    const root = await mirroredRepository();
    git(root, ["rm", "-q", "doc/record.md"]);
    const sha = await commit(root, "remove private");
    const failingLineage: typeof exec = (command, args, options) =>
      args.includes("rev-list") ? Promise.resolve({ code: 128, stdout: "", stderr: "lookup failed" }) : exec(command, args, options);
    expect(await publicationNote(root, sha, false, failingLineage)).toBeUndefined();
  });

  test("미전송 커밋을 함께 보낸 경우는 이 커밋만으로 판정하지 않는다", async () => {
    const root = await mirroredRepository();
    await put(root, "HANDOFF.md", "# handoff 3\n");
    const sha = await commit(root, "private");
    const note = await publicationNote(root, sha, true, exec);
    expect(note).toContain("판정하지 않았다");
    expect(note).toContain(`--commit ${sha}`);
    expect(note).toContain("gh run view <id> --log-failed");
    expect(note).not.toContain("게시 실행(Publish public mirror)과 웹 릴리스는 기다리지 않는다");
  });

  test("공개 미러가 없는 저장소에는 안내를 붙이지 않는다", async () => {
    const root = await mkdtemp(join(tmpdir(), "omp-publication-note-"));
    roots.push(root);
    git(root, ["init", "-q", "--initial-branch=main"]);
    git(root, ["config", "user.name", "Test"]);
    git(root, ["config", "user.email", "test@example.com"]);
    await put(root, "a.txt", "a\n");
    const sha = await commit(root, "plain");
    expect(await publicationNote(root, sha, false, exec)).toBeUndefined();
  });

  test(".finalize-checks.json의 public-notes 검사는 CHANGELOG·README를 고르고 금지어를 거절한다", async () => {
    const repoRoot = join(import.meta.dir, "../../../../..");
    const config = JSON.parse(await Bun.file(join(repoRoot, ".finalize-checks.json")).text());
    const check = config.checks.find((entry: { name: string }) => entry.name === "public-notes");
    expect(check.command).toEqual(["node", "bin/ci-local.mjs", "public-notes"]);
    expect(check.paths).toEqual(expect.arrayContaining(["CHANGELOG.md", "README.md", ".github/scripts/public-notes-scan.py"]));
    // git_finalize는 이 명령을 후보 트리 루트에서 돌린다. 같은 명령을 임시 트리에서 그대로 돌려 통과와 거절을 본다.
    const tree = await mkdtemp(join(tmpdir(), "omp-public-notes-"));
    roots.push(tree);
    await put(tree, "bin/ci-local.mjs", await Bun.file(join(repoRoot, "bin/ci-local.mjs")).text());
    await put(tree, ".github/scripts/public-notes-scan.py", await Bun.file(join(repoRoot, ".github/scripts/public-notes-scan.py")).text());
    const run = () => Bun.spawnSync({ cmd: check.command, cwd: tree, stdout: "pipe", stderr: "pipe" });
    await put(tree, "CHANGELOG.md", "# Changelog\n\n새 기능을 추가했다.\n");
    expect(run().exitCode).toBe(0);
    await put(tree, "CHANGELOG.md", "# Changelog\n\nGemini 연동을 추가했다.\n");
    const refused = run();
    // 65: 같은 파일이면 다시 돌려도 거절된다는 뜻이라 finalize-checks가 재실행하지 않는다.
    expect(refused.exitCode).toBe(65);
    expect(refused.stdout.toString()).toContain("CHANGELOG.md:3: model name");
  });
});
