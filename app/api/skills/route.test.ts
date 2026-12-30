import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as realOs from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";

// Bun caches os.homedir() at startup; stand in a temp home so ~/.agents/skills is controlled by the test.
const root = realpathSync(mkdtempSync(join(realOs.tmpdir(), "cuelo-skills-")));
const realHome = realOs.homedir();
let home = join(root, "home");
const agentDir = join(root, "agent");
mock.module("os", () => ({ ...realOs, default: { ...realOs, homedir: () => home }, homedir: () => home }));
const { GET, PATCH } = await import("./route");
const { loadSkillsWithInstallInfo } = await import("@/lib/skills-service");
const { invalidateSessionListCache } = await import("@/lib/session-reader");
const previousRoots = globalThis.__ompAllowedRootsCache;
const previousAgentDir = getAgentDir();
beforeAll(() => {
  mkdirSync(home, { recursive: true });
  setAgentDir(agentDir);
  globalThis.__ompAllowedRootsCache = undefined;
  invalidateSessionListCache();
});
afterAll(() => {
  // Bun keeps the os module mock in subsequent files in this test process.
  home = realHome;
  setAgentDir(previousAgentDir);
  globalThis.__ompAllowedRootsCache = previousRoots;
  invalidateSessionListCache();
  rmSync(root, { recursive: true, force: true });
});

async function patch(body: unknown) {
  const response = await PATCH(new Request("http://127.0.0.1:30141/api/skills", {
    method: "PATCH",
    headers: { host: "127.0.0.1:30141", "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

function skill(dir: string, content = "---\nname: demo\ndescription: d\n---\nbody\n") {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  writeFileSync(file, content);
  return file;
}

test("a missing path is 404 and a wrong file name is 400", async () => {
  expect(await patch({ filePath: join(agentDir, "none", "SKILL.md"), disableModelInvocation: true })).toEqual({ status: 404, body: { error: "file not found" } });
  expect(await patch({ filePath: join(agentDir, "x.md"), disableModelInvocation: true })).toEqual({ status: 400, body: { error: "Only SKILL.md files can be changed" } });
});

test("a directory named SKILL.md is not a regular file", async () => {
  const dir = join(agentDir, "skills", "dirskill", "SKILL.md");
  mkdirSync(dir, { recursive: true });
  expect(await patch({ filePath: dir, disableModelInvocation: true })).toEqual({ status: 400, body: { error: "file must be a regular file" } });
});

test("a symlink whose target is not named SKILL.md is refused", async () => {
  const target = join(root, "elsewhere.md");
  writeFileSync(target, "x");
  mkdirSync(join(agentDir, "skills", "linked"), { recursive: true });
  const link = join(agentDir, "skills", "linked", "SKILL.md");
  symlinkSync(target, link);
  expect(await patch({ filePath: link, disableModelInvocation: true })).toEqual({ status: 400, body: { error: "Only SKILL.md files can be changed" } });
});

test("a skill outside the agent dir and global skills dir is denied and left untouched", async () => {
  const file = skill(join(root, "outside"));
  expect(await patch({ filePath: file, disableModelInvocation: true })).toEqual({ status: 403, body: { error: "Access denied" } });
  expect(readFileSync(file, "utf8")).toBe("---\nname: demo\ndescription: d\n---\nbody\n");
});

test("disabling model invocation inserts the key after the opening frontmatter line", async () => {
  const file = skill(join(agentDir, "skills", "demo"));
  expect(await patch({ filePath: file, disableModelInvocation: true })).toEqual({ status: 200, body: { success: true } });
  expect(readFileSync(file, "utf8")).toBe("---\ndisable-model-invocation: true\nname: demo\ndescription: d\n---\nbody\n");
});

test("enabling model invocation on a file that does not set the key rewrites the same bytes", async () => {
  const file = skill(join(agentDir, "skills", "enable"));
  expect(await patch({ filePath: file, disableModelInvocation: false })).toEqual({ status: 200, body: { success: true } });
  expect(readFileSync(file, "utf8")).toBe("---\nname: demo\ndescription: d\n---\nbody\n");
});

test("enabling model invocation removes an existing disable line", async () => {
  const file = skill(join(agentDir, "skills", "reenable"), "---\nname: demo\ndisable-model-invocation: true\ndescription: d\n---\nbody\n");
  expect(await patch({ filePath: file, disableModelInvocation: false })).toEqual({ status: 200, body: { success: true } });
  expect(readFileSync(file, "utf8")).toBe("---\nname: demo\ndescription: d\n---\nbody\n");
});

test("disabling a skill whose file says false overwrites that line instead of adding a second key", async () => {
  const file = skill(join(agentDir, "skills", "explicit"), "---\nname: demo\ndisable-model-invocation: false\n---\nbody\n");
  expect((await patch({ filePath: file, disableModelInvocation: true })).status).toBe(200);
  expect(readFileSync(file, "utf8")).toBe("---\nname: demo\ndisable-model-invocation: true\n---\nbody\n");
});

test("the skill list reports a skill the model may not invoke as disabled", async () => {
  skill(join(agentDir, "skills", "hidden"), "---\nname: hidden\ndescription: d\ndisable-model-invocation: true\n---\nbody\n");
  skill(join(agentDir, "skills", "open"), "---\nname: open\ndescription: d\n---\nbody\n");
  const { skills } = await loadSkillsWithInstallInfo(root);
  const flags = Object.fromEntries(skills.map((entry) => [entry.name, entry.disableModelInvocation]));
  expect([flags.hidden, flags.open]).toEqual([true, false]);
});

test("the palette reads only disabled skill names and reflects toggles without bypassing the directory check", async () => {
  const cwd = join(home, "omp-cwd-20261230");
  mkdirSync(cwd);
  const dir = join(agentDir, "skills", "palette");
  const file = skill(dir, "---\nname: palette\ndescription: fixture\nhide: true\n---\nbody\n");
  globalThis.__ompAllowedRootsCache = undefined;
  const request = (folder: string) => GET(new Request(`http://127.0.0.1:30141/api/skills?cwd=${encodeURIComponent(folder)}&view=dormant`, {
    headers: { host: "127.0.0.1:30141" },
  }));
  expect((await request(root)).status).toBe(403);
  const read = async () => {
    const response = await request(cwd);
    expect(response.status).toBe(200);
    const names = (await loadSkillsWithInstallInfo(cwd)).skills.filter(entry => entry.disableModelInvocation).map(entry => entry.name);
    expect(await response.json()).toEqual({ dormant: names });
    return names;
  };
  expect(await read()).not.toContain("palette");
  expect((await patch({ filePath: file, disableModelInvocation: true })).status).toBe(200);
  expect(await read()).toContain("palette");
  expect((await patch({ filePath: file, disableModelInvocation: false })).status).toBe(200);
  expect(await read()).not.toContain("palette");
});

test("a file without frontmatter gets one created", async () => {
  const file = skill(join(agentDir, "skills", "bare"), "just text\n");
  expect((await patch({ filePath: file, disableModelInvocation: true })).status).toBe(200);
  expect(readFileSync(file, "utf8")).toBe("---\ndisable-model-invocation: true\n---\njust text\n");
});

test("a globally installed skill reached through a symlink is allowed when ~/.agents/skills exists", async () => {
  const globalFile = skill(join(home, ".agents", "skills", "shared"));
  mkdirSync(join(agentDir, "skills"), { recursive: true });
  symlinkSync(join(home, ".agents", "skills", "shared"), join(agentDir, "skills", "shared"));
  expect(await patch({ filePath: join(agentDir, "skills", "shared", "SKILL.md"), disableModelInvocation: true })).toEqual({ status: 200, body: { success: true } });
  expect(readFileSync(globalFile, "utf8")).toContain("disable-model-invocation: true");
});

test("a read-only skill file surfaces the generic failure message", async () => {
  const file = skill(join(agentDir, "skills", "ro"));
  const { chmodSync } = await import("node:fs");
  chmodSync(file, 0o400);
  const result = await patch({ filePath: file, disableModelInvocation: true });
  chmodSync(file, 0o600);
  if (process.getuid?.() === 0) expect(result.status).toBe(200);
  else expect(result).toEqual({ status: 500, body: { error: "Unable to update skill metadata" } });
});
