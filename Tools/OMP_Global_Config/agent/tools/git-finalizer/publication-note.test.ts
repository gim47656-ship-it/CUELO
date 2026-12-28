import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnExec } from "../../extensions/lib/cross-review";
import { publicationNote } from "./publication-note";

// 실제 git 저장소에 커밋을 만들고, 그 커밋이 공개 미러에 닿는지에 따른 git_finalize 결과 안내를 본다.
const roots: string[] = [];
const exec = spawnExec();
const main = (commit: string) => ({ commit, remote: "origin", ref: "refs/heads/main" });
const repository = join(import.meta.dir, "../../../../..");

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
  await put(root, "Tools/CUELO_Setup/watch-ci.mjs", "const source = 'owner/private';\n");
  git(root, ["remote", "add", "origin", "https://github.com/owner/private.git"]);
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
    expect(await publicationNote(root, main(sha), exec)).toContain("비공개 파일만 바꿨다");
  });

  test("공개 파일이 바뀐 커밋은 게시와 CI를 차례로 확인하는 명령 하나를 그 커밋으로 알린다", async () => {
    const root = await mirroredRepository();
    await put(root, "src/app.ts", "export const x = 1;\n");
    await put(root, "doc/record.md", "# record 2\n");
    const sha = await commit(root, "public change");
    const note = await publicationNote(root, main(sha), exec);
    expect(note).toContain("공개 파일 1개");
    expect(note).toContain(`bun Tools/CUELO_Setup/watch-ci.mjs ${sha}`);
    expect(note).toContain("--after-ci");
  });

  // 이름만 맞고 인자를 받지 않는 스크립트를 안내하지 않게, 실제 스크립트가 전체 SHA 하나를 받고 자기 저장소를 같은 꼴로 적는지 본다.
  test.skipIf(!existsSync(join(repository, ".publicignore")))("안내하는 감시 스크립트가 실제로 그 인자를 받는다(공개 미러에는 스크립트가 없어 건너뛴다)", async () => {
    const script = join(repository, "Tools/CUELO_Setup/watch-ci.mjs");
    const usage = Bun.spawnSync({ cmd: ["bun", script], stderr: "pipe" });
    expect(usage.exitCode).not.toBe(0);
    expect(usage.stderr.toString()).toContain("<full private main SHA>");
    expect(await Bun.file(script).text()).toMatch(/source = '[\w-]+\/[\w-]+'/);
  });

  test("감시 스크립트가 보지 않는 저장소나 브랜치에는 그 명령을 적지 않는다", async () => {
    const root = await mirroredRepository();
    await put(root, "src/app.ts", "export const x = 1;\n");
    const sha = await commit(root, "public change");
    const general = async (push = main(sha)) => {
      const note = await publicationNote(root, push, exec);
      expect(note).toContain("공개 파일 1개");
      expect(note).toContain("Publish public mirror");
      expect(note).not.toContain("watch-ci.mjs");
    };
    await general({ ...main(sha), ref: "refs/heads/release" });
    // 다른 원격의 main에 올렸으면 origin이 맞아도 그 저장소가 아니다.
    git(root, ["remote", "add", "backup", "https://github.com/someone/backup.git"]);
    await general({ ...main(sha), remote: "backup" });
    git(root, ["remote", "set-url", "origin", "https://github.com/someone/fork.git"]);
    await general();
    git(root, ["remote", "remove", "origin"]);
    await general();
    // 스크립트가 없는 저장소도 미러가 있으면 기다릴지 알려 준다.
    git(root, ["rm", "-q", "Tools/CUELO_Setup/watch-ci.mjs"]);
    await put(root, "doc/record.md", "# record 2\n");
    await commit(root, "drop script");
    await put(root, "doc/record.md", "# record 3\n");
    expect(await publicationNote(root, main(await commit(root, "private")), exec)).toContain("비공개 파일만 바꿨다");
  });

  test("여러 커밋을 함께 올리면 앞 커밋과 견줘 모두 센다", async () => {
    const root = await mirroredRepository();
    const previous = git(root, ["rev-parse", "HEAD"]);
    await put(root, "src/app.ts", "export const x = 1;\n");
    await commit(root, "public change");
    await put(root, "doc/record.md", "# record 2\n");
    const sha = await commit(root, "private");
    expect(await publicationNote(root, main(sha), exec)).toContain("비공개 파일만 바꿨다");
    expect(await publicationNote(root, { ...main(sha), previous }, exec)).toContain("공개 파일 1개");
  });

  test("비공개 파일을 지운 커밋은 비공개로, 게시 기준 파일을 바꾼 커밋은 공개로 본다", async () => {
    const root = await mirroredRepository();
    git(root, ["rm", "-q", "doc/record.md"]);
    const removed = await commit(root, "remove private");
    expect(await publicationNote(root, main(removed), exec)).toContain("비공개 파일만 바꿨다");

    await put(root, ".publicignore", "doc/\nHANDOFF.md\nprivate-manifest.json\n.publicignore\n");
    const rules = await commit(root, "change publication rules");
    expect(await publicationNote(root, main(rules), exec)).toContain("공개 파일 1개");
  });

  test("판정은 작업 폴더가 아니라 push한 커밋의 규칙을 따른다", async () => {
    const root = await mirroredRepository();
    await put(root, "HANDOFF.md", "# handoff 2\n");
    const sha = await commit(root, "private");
    await put(root, ".publicignore", "");
    expect(await publicationNote(root, main(sha), exec)).toContain("비공개 파일만 바꿨다");
  });

  test("부모 커밋 조회가 실패하면 판정 안내를 붙이지 않는다", async () => {
    const root = await mirroredRepository();
    git(root, ["rm", "-q", "doc/record.md"]);
    const sha = await commit(root, "remove private");
    const failingLineage: typeof exec = (command, args, options) =>
      args.includes("rev-list") ? Promise.resolve({ code: 128, stdout: "", stderr: "lookup failed" }) : exec(command, args, options);
    expect(await publicationNote(root, main(sha), failingLineage)).toBeUndefined();
  });

  test("미전송 커밋을 함께 보낸 경우는 이 커밋만으로 판정하지 않는다", async () => {
    const root = await mirroredRepository();
    await put(root, "HANDOFF.md", "# handoff 3\n");
    const sha = await commit(root, "private");
    const note = await publicationNote(root, { ...main(sha), resumed: true }, exec);
    expect(note).toContain("판정하지 않았다");
    expect(note).toContain(`bun Tools/CUELO_Setup/watch-ci.mjs ${sha}`);
  });

  test("공개 미러가 없는 저장소에는 안내를 붙이지 않는다", async () => {
    const root = await mkdtemp(join(tmpdir(), "omp-publication-note-"));
    roots.push(root);
    git(root, ["init", "-q", "--initial-branch=main"]);
    git(root, ["config", "user.name", "Test"]);
    git(root, ["config", "user.email", "test@example.com"]);
    await put(root, "a.txt", "a\n");
    const sha = await commit(root, "plain");
    expect(await publicationNote(root, main(sha), exec)).toBeUndefined();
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
