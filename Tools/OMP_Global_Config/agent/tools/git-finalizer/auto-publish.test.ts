import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnExec } from "../../extensions/lib/cross-review";
import { finalizeTool } from "./index";
import { fixture, git, pushOther, rebasing, remoteFile, remoteRef, schemaNode, TIMEOUT, useIntegrateEnvironment, type Fixture } from "./integrate-fixture";

useIntegrateEnvironment();

async function publish(f: Fixture, publishTarget = "main") {
  await writeFile(join(f.tree, "b.txt"), "session\n");
  const tool = finalizeTool({ cwd: f.tree, exec: spawnExec(), zod: schemaNode } as never);
  const ctx = { sessionManager: { getArtifactManager: () => ({ dir: join(f.root, "artifacts") }) } };
  const result = await tool.execute("publish", { files: ["b.txt"], message: "session", publishTarget }, undefined, ctx as never);
  return result.details;
}

test("one call publishes the rebased SHA and preserves concurrent main work", async () => {
  const f = await fixture();
  await pushOther(f, { "a.txt": "other\n" }, "other");
  const result = await publish(f);
  expect(result).toMatchObject({ ok: true, stage: "complete", upstreamRef: "refs/heads/main", commitSha: remoteRef(f) });
  expect(result.sessionCommitSha).not.toBe(result.commitSha);
  expect(remoteFile(f, "a.txt")).toBe("other");
  expect(remoteFile(f, "b.txt")).toBe("session");
}, TIMEOUT);

test("conflict pauses integration without reporting the session push as main success", async () => {
  const f = await fixture();
  const main = await pushOther(f, { "b.txt": "other\n" }, "other");
  expect(await publish(f)).toMatchObject({ ok: false, stage: "conflict" });
  expect(remoteRef(f)).toBe(main);
  expect(rebasing(f)).toBe(true);
}, TIMEOUT);

test("mandatory check failure preserves the session push but not on main", async () => {
  const f = await fixture({ ".finalize-checks.json": JSON.stringify({ version: 1, checks: [
    { name: "reject", paths: ["b.txt"], command: [process.execPath, "-e", "process.exit(6)"] },
  ] }) }, "omp-publish-", homedir());
  const main = remoteRef(f);
  const result = await publish(f);
  expect(result).toMatchObject({ ok: false, refused: { by: "finalize-checks" }, sessionCommitSha: remoteRef(f, "refs/heads/wt/x") });
  expect(remoteRef(f)).toBe(main);
}, TIMEOUT);

test("empty publication target pushes only the session branch", async () => {
  const f = await fixture();
  const main = remoteRef(f);
  expect(await publish(f, "")).toMatchObject({ ok: true });
  expect(remoteRef(f, "refs/heads/wt/x")).toBe(git(f.tree, ["rev-parse", "HEAD"]));
  expect(remoteRef(f, "refs/heads/wt/x")).not.toBe(main);
  expect(remoteRef(f)).toBe(main);
}, TIMEOUT);

test("explicit main refuses a non-session branch before commit", async () => {
  const f = await fixture();
  const main = remoteRef(f);
  expect(await publish({ ...f, tree: f.work }, "main")).toMatchObject({ ok: false, refused: { by: "repository" } });
  expect(git(f.work, ["rev-parse", "HEAD"])).toBe(main);
  expect(remoteRef(f)).toBe(main);
}, TIMEOUT);

test("unexpected publication target stops before commit", async () => {
  const f = await fixture();
  for (const target of ["release", " ", " main", "main "]) {
    expect(await publish(f, target)).toMatchObject({ ok: false, refused: { by: "repository" } });
  }
  expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(remoteRef(f));
}, TIMEOUT);
