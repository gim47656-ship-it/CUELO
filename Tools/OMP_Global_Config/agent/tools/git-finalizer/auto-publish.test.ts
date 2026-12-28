import { expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { spawnExec } from "../../extensions/lib/cross-review";
import { finalizeTool } from "./index";
import { fixture, git, integrate, pushOther, rebasing, refusedText, remoteFile, remoteRef, schemaNode, TIMEOUT, useIntegrateEnvironment, type Fixture } from "./integrate-fixture";

useIntegrateEnvironment();

interface PublishOptions { publishTarget?: string; cwd?: string; file?: Record<string, string>; branch?: unknown[]; outsideCwdReason?: string }

async function publish(f: Fixture, { publishTarget = "main", cwd = f.tree, file = { "b.txt": "session\n" }, branch = [], outsideCwdReason }: PublishOptions = {}) {
  const [[name, text]] = Object.entries(file) as [[string, string]];
  await writeFile(join(f.tree, name), text);
  const tool = finalizeTool({ cwd, exec: spawnExec(), zod: schemaNode } as never);
  const ctx = { sessionManager: { getArtifactManager: () => ({ dir: join(f.root, "artifacts") }), getBranch: () => branch } };
  const result = await tool.execute("publish", { files: [relative(cwd, join(f.tree, name))], message: "session", publishTarget, outsideCwdReason }, undefined, ctx as never);
  return { ...result.details, text: (result.content[0] as { text: string }).text };
}

/** A finished bash call as the session records it. */
const bashRun = (command: string, dir: string, exitCode = 0) => [
  { type: "message", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "toolCall", id: command, name: "bash", arguments: { command } }] } },
  { type: "custom", customType: "cross-review-run-dirs", data: { toolCallId: command, dirs: [dir] } },
  { type: "message", message: { role: "toolResult", toolCallId: command, toolName: "bash", isError: exitCode !== 0, content: [], details: { exitCode }, timestamp: Date.now() } },
];
const LIMITED = {
  "limit.mjs": "export const limit = 2;\n", "value.mjs": "export const value = 1;\n",
  "value.test.mjs": 'import { limit } from "./limit.mjs"; import { value } from "./value.mjs"; if (value > limit) throw new Error(`${value} is over ${limit}`);\n',
};

test("code is published after rerunning the session's last check on the integrated tree, and refused when it ran none", async () => {
  const f = await fixture(LIMITED);
  const main = remoteRef(f);
  expect(await publish(f, { file: { "value.mjs": "export const value = 0;\n" } })).toMatchObject({ ok: false, refused: { by: "finalize-checks" } });
  expect(remoteRef(f)).toBe(main);
  const result = await publish(f, { file: { "value.mjs": "export const value = 2;\n" }, branch: bashRun("node --test value.test.mjs 2>&1 | tail -3", f.tree) });
  expect(result).toMatchObject({ ok: true, commitSha: remoteRef(f), checks: [{ command: "node --test value.test.mjs" }] });
  expect(result.text).toContain("reran this session's last checks on the integrated tree: `node --test value.test.mjs`");
  expect(remoteFile(f, "value.mjs")).toBe("export const value = 2;");
}, TIMEOUT);

test("a reused check that fails on the integrated tree keeps the work off main", async () => {
  const f = await fixture(LIMITED);
  const main = await pushOther(f, { "limit.mjs": "export const limit = 1;\n" }, "lower the limit");
  await expect(publish(f, { file: { "value.mjs": "export const value = 2;\n" }, branch: bashRun("node --test value.test.mjs", f.tree) }))
    .rejects.toThrow(/2 is over 1[\s\S]*pass `checks` to git_integrate/);
  expect(remoteRef(f)).toBe(main);
}, TIMEOUT);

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
  expect(await publish(f, { publishTarget: "" })).toMatchObject({ ok: true });
  expect(remoteRef(f, "refs/heads/wt/x")).toBe(git(f.tree, ["rev-parse", "HEAD"]));
  expect(remoteRef(f, "refs/heads/wt/x")).not.toBe(main);
  expect(remoteRef(f)).toBe(main);
}, TIMEOUT);

test("a session working in a subfolder publishes its branch to main", async () => {
  const f = await fixture();
  const sub = join(f.tree, "Projects", "one");
  await mkdir(sub, { recursive: true });
  expect(await publish(f, { cwd: sub })).toMatchObject({ ok: true, upstreamRef: "refs/heads/main", commitSha: remoteRef(f) });
  expect(remoteFile(f, "b.txt")).toBe("session");
}, TIMEOUT);

test("a session outside the checkout is refused before commit", async () => {
  const f = await fixture();
  const main = remoteRef(f);
  for (const [tree, cwd] of [[f.tree, f.work], [f.work, f.tree]] as const) {
    expect(await publish({ ...f, tree }, { cwd })).toMatchObject({ ok: false });
    expect(git(tree, ["rev-parse", "HEAD"])).toBe(main);
  }
  expect(remoteRef(f)).toBe(main);
}, TIMEOUT);

test("a worktree outside the session is published on the user's instruction, also after a conflict", async () => {
  const f = await fixture();
  const cwd = join(f.root, "elsewhere"), outsideCwdReason = "the user asked to change this repository too";
  await mkdir(cwd);
  const main = await pushOther(f, { "b.txt": "other\n" }, "other");
  const stopped = await publish(f, { cwd, outsideCwdReason });
  expect(stopped).toMatchObject({ ok: false, stage: "conflict" });
  expect(stopped.text).toContain(`pass worktree ${JSON.stringify(f.tree)} and outsideCwdReason`);
  await writeFile(join(f.tree, "b.txt"), "both\n");
  const resume = { action: "continue", worktree: f.tree };
  await symlink(f.tree, join(cwd, "link"));
  for (const params of [resume, { action: "abort", worktree: "link" }]) {
    expect(refusedText(await integrate(cwd, params), "repository")).toContain("explicit instruction");
  }
  expect(rebasing(f)).toBe(true);
  expect(remoteRef(f)).toBe(main);
  expect((await integrate(cwd, { ...resume, outsideCwdReason })).output?.details).toMatchObject({ ok: true, commitSha: remoteRef(f) });
  expect(remoteFile(f, "b.txt")).toBe("both");
}, TIMEOUT);

test("a checkout already on main publishes with its own push", async () => {
  const f = await fixture();
  const main = remoteRef(f);
  expect(await publish({ ...f, tree: f.work })).toMatchObject({ ok: true });
  expect(remoteRef(f)).toBe(git(f.work, ["rev-parse", "HEAD"]));
  expect(remoteRef(f)).not.toBe(main);
}, TIMEOUT);

test("explicit main refuses a nightly or non-session branch before commit", async () => {
  for (const branch of ["wt/nightly-20261222", "topic"]) {
    const f = await fixture();
    git(f.tree, ["switch", "-q", "-c", branch]);
    const main = remoteRef(f);
    expect(await publish(f)).toMatchObject({ ok: false, refused: { by: "repository" } });
    expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(main);
    expect(remoteRef(f)).toBe(main);
    // Tracking origin/main does not turn a nightly branch into a main checkout.
    if (branch === "topic") continue;
    git(f.tree, ["branch", "-q", "-u", "origin/main"]);
    expect(await publish(f)).toMatchObject({ ok: false, refused: { by: "repository" } });
    expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(main);
  }
}, TIMEOUT);

test("unexpected publication target stops before commit", async () => {
  const f = await fixture();
  for (const target of ["release", " ", " main", "main "]) {
    expect(await publish(f, { publishTarget: target })).toMatchObject({ ok: false, refused: { by: "repository" } });
  }
  expect(git(f.tree, ["rev-parse", "HEAD"])).toBe(remoteRef(f));
}, TIMEOUT);
