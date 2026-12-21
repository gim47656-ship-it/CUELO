import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { MAX_ADDITIONAL_ALLOWED_ROOTS, getAdditionalAllowedRoots } from "./allowed-roots";
import { allowFileRoot, getAllowedFileRoots, isSensitiveWorkspaceRoot } from "./file-access";
import { invalidateSessionListCache, listAllSessions } from "./session-reader";

// Windows and WSL profile paths are assembled from parts so no user folder appears literally.
const winProfile = (...parts: string[]) => ["C:", "Users", "alice", ...parts].join("\\");
const wslProfile = (...parts: string[]) => ["/mnt/c", "Users", "alice", ...parts].join("/");

const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cuelo-file-access-")));
const home = join(scratch, "home", "alice");
mkdirSync(join(home, ".ssh"), { recursive: true });
mkdirSync(join(home, ".omp", "agent"), { recursive: true });
mkdirSync(join(home, "src", "app"), { recursive: true });
symlinkSync("/etc", join(home, "src", "etc-link"));

const savedRoots = new Set(getAdditionalAllowedRoots());
afterEach(() => {
  const roots = getAdditionalAllowedRoots();
  roots.clear();
  for (const root of savedRoots) roots.add(root);
  globalThis.__ompAllowedRootsCache = undefined;
});
const previousAgentDir = getAgentDir();
beforeAll(() => setAgentDir(join(scratch, "agent")));
afterAll(() => {
  setAgentDir(previousAgentDir);
  invalidateSessionListCache();
  rmSync(scratch, { recursive: true, force: true });
});

test("filesystem root, system trees and parents of every user's files are sensitive", () => {
  for (const target of ["/", "/etc", "/etc/ssh", "/proc/self", "/usr", "/usr/lib/x", "/var/lib/docker", "/home", "/mnt", "/mnt/c", "/tmp", "/root/.ssh"]) {
    expect({ target, sensitive: isSensitiveWorkspaceRoot(target, [home]) }).toEqual({ target, sensitive: true });
  }
});

test("the home folder, its ancestors, the agent profile and credential folders are sensitive", () => {
  for (const target of [home, join(scratch, "home"), scratch, join(home, ".ssh"), join(home, ".omp"), join(home, ".omp", "agent"), join(home, ".aws", "x"), join(home, ".config", "gh")]) {
    expect({ target, sensitive: isSensitiveWorkspaceRoot(target, [home]) }).toEqual({ target, sensitive: true });
  }
});

test("a folder that contains a credential folder is sensitive, since granting it grants the secrets", () => {
  for (const target of [join(home, ".config"), join(home, ".local"), join(home, ".local", "share"), "/var/lib/..", "/usr/lib/.."]) {
    expect({ target, sensitive: isSensitiveWorkspaceRoot(target, [home]) }).toEqual({ target, sensitive: true });
  }
  // Siblings of a credential folder are ordinary.
  for (const target of [join(home, ".config", "myapp"), join(home, ".local", "share", "project")]) {
    expect({ target, sensitive: isSensitiveWorkspaceRoot(target, [home]) }).toEqual({ target, sensitive: false });
  }
});

test("a child whose name starts with two dots is inside its parent, not above it", () => {
  expect(isSensitiveWorkspaceRoot(join(home, "src", "..data"), [home])).toBe(false);
  expect(isSensitiveWorkspaceRoot("/etc/..hidden", [home])).toBe(true);
  expect(isSensitiveWorkspaceRoot(join(home, ".ssh", "..keys"), [home])).toBe(true);
});

test("a symlink into a system tree is judged by where it points", () => {
  expect(isSensitiveWorkspaceRoot(join(home, "src", "etc-link"), [home])).toBe(true);
});

test("ordinary project folders stay usable", () => {
  for (const target of [join(home, "src", "app"), join(home, "src"), wslProfile("project"), "/opt/project", "/usr/local/src/app", join(scratch, "elsewhere")]) {
    expect({ target, sensitive: isSensitiveWorkspaceRoot(target, [home]) }).toEqual({ target, sensitive: false });
  }
});

test("Windows drive roots, profile folders and system folders are sensitive", () => {
  for (const target of ["C:\\", "D:/", "C:\\Users", winProfile(), "C:\\Windows\\System32", "C:\\Program Files\\x"]) {
    expect({ target, sensitive: isSensitiveWorkspaceRoot(target, [home]) }).toEqual({ target, sensitive: true });
  }
  expect(isSensitiveWorkspaceRoot(winProfile("src", "app"), [home])).toBe(false);
  expect(isSensitiveWorkspaceRoot("C:\\Windows..old\\app", [home])).toBe(false);
});

test("allowFileRoot refuses sensitive roots and grants ordinary ones", async () => {
  expect(allowFileRoot("/")).toBe(false);
  expect(allowFileRoot("/etc")).toBe(false);
  expect(getAdditionalAllowedRoots().has("/etc")).toBe(false);
  const project = join(scratch, "project");
  mkdirSync(project, { recursive: true });
  expect(allowFileRoot(project)).toBe(true);
  expect((await getAllowedFileRoots()).has(project)).toBe(true);
});

test("additional roots are capped, forgetting the least recently allowed first", async () => {
  getAdditionalAllowedRoots().clear();
  const first = join(scratch, "root-0");
  allowFileRoot(first);
  for (let index = 1; index < MAX_ADDITIONAL_ALLOWED_ROOTS; index++) allowFileRoot(join(scratch, `root-${index}`));
  // Re-allowing the first root makes it the most recent, so root-1 is the one evicted next.
  allowFileRoot(first);
  await getAllowedFileRoots();
  allowFileRoot(join(scratch, "root-new"));

  const roots = getAdditionalAllowedRoots();
  expect(roots.size).toBe(MAX_ADDITIONAL_ALLOWED_ROOTS);
  expect(roots.has(first)).toBe(true);
  expect(roots.has(join(scratch, "root-1"))).toBe(false);
  expect(roots.has(join(scratch, "root-new"))).toBe(true);
  // The cached lookup set no longer grants the evicted root.
  expect((await getAllowedFileRoots()).has(join(scratch, "root-1"))).toBe(false);
});

test("sessions started in a sensitive folder grant no file access; ordinary session folders do", async () => {
  const sessions = join(scratch, "agent", "sessions");
  const project = join(scratch, "session-project");
  mkdirSync(project, { recursive: true });
  const write = (name: string, id: string, cwd: string) => {
    mkdirSync(join(sessions, name), { recursive: true });
    writeFileSync(
      join(sessions, name, `2026-12-21T00-00-00-000Z_${id}.jsonl`),
      `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-21T00:00:00.000Z", cwd })}\n`,
    );
  };
  write("project", "s-project", project);
  write("root", "s-root", "/");
  write("etc", "s-etc", "/etc");
  write("home", "s-home", homedir());
  invalidateSessionListCache();
  globalThis.__ompAllowedRootsCache = undefined;
  expect((await listAllSessions()).map((session) => session.cwd).sort()).toEqual(["/", "/etc", homedir(), project].sort());

  const roots = await getAllowedFileRoots();
  expect(roots.has(project)).toBe(true);
  expect([...roots].filter((root) => ["/", "/etc", homedir()].includes(root))).toEqual([]);
});

test("credential folders reached through a symlinked parent are protected at their real path (R1-OAI-1)", () => {
  const bob = join(scratch, "home", "bob");
  mkdirSync(join(bob, "dotfiles", "gh"), { recursive: true });
  mkdirSync(join(bob, "dotfiles", "myapp"), { recursive: true });
  symlinkSync(join(bob, "dotfiles"), join(bob, ".config"));
  expect(isSensitiveWorkspaceRoot(join(bob, "dotfiles"), [bob])).toBe(true);
  expect(isSensitiveWorkspaceRoot(join(bob, "dotfiles", "gh"), [bob])).toBe(true);
  expect(isSensitiveWorkspaceRoot(join(bob, "dotfiles", "myapp"), [bob])).toBe(false);
});

test("allowFileRoot judges the form it stores, so a backslash cannot turn into a sensitive path (R1-OAI-2)", () => {
  expect(allowFileRoot("\\etc")).toBe(false);
  expect(getAdditionalAllowedRoots().has("/etc")).toBe(false);
});

test("Windows profiles keep their credential folders and agent profile protected (R1-OAI-3)", () => {
  for (const target of [winProfile(".ssh").replace(/\\/g, "/"), winProfile(".omp", "agent"), winProfile(".config"), winProfile(".local", "share")]) {
    expect({ target, sensitive: isSensitiveWorkspaceRoot(target, [home]) }).toEqual({ target, sensitive: true });
  }
  expect(isSensitiveWorkspaceRoot(winProfile(".config", "myapp"), [home])).toBe(false);
});

test("WSL drive paths get the same Windows protection (R1-OAI-4)", () => {
  for (const target of ["/mnt/c/Windows/System32", "/mnt/c/Program Files/x", "/mnt/c/Users", wslProfile(), wslProfile(".ssh"), "/mnt/d"]) {
    expect({ target, sensitive: isSensitiveWorkspaceRoot(target, [home]) }).toEqual({ target, sensitive: true });
  }
  expect(isSensitiveWorkspaceRoot(wslProfile("project"), [home])).toBe(false);
});

test("a home inside a system tree exempts only itself, not the rest of the tree (R1-OAI-5)", () => {
  expect(isSensitiveWorkspaceRoot("/var/lib/docker", ["/var/lib/cuelo"])).toBe(true);
  expect(isSensitiveWorkspaceRoot("/var/lib", ["/var/lib/cuelo"])).toBe(true);
  expect(isSensitiveWorkspaceRoot("/var/lib/cuelo", ["/var/lib/cuelo"])).toBe(true);
  expect(isSensitiveWorkspaceRoot("/var/lib/cuelo/project", ["/var/lib/cuelo"])).toBe(false);
  expect(isSensitiveWorkspaceRoot("/root/project", ["/root"])).toBe(false);
  expect(isSensitiveWorkspaceRoot("/root/.ssh", ["/root"])).toBe(true);
});

test("a home that contains a system tree exempts nothing in it (R2-OAI-1)", () => {
  expect(isSensitiveWorkspaceRoot("/etc", ["/"])).toBe(true);
  expect(isSensitiveWorkspaceRoot("/var/log", ["/var"])).toBe(true);
  expect(isSensitiveWorkspaceRoot("/var/lib/docker", ["/var"])).toBe(true);
});
