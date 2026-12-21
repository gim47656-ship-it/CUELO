import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { getAdditionalAllowedRoots } from "@/lib/allowed-roots";
import { POST } from "./route";

const root = realpathSync(mkdtempSync(join(tmpdir(), "cuelo-cwd-validate-")));
const home = join(root, "home", "alice");
const previousAgentDir = getAgentDir();
const previousHome = process.env.HOME;
beforeAll(() => {
  setAgentDir(join(root, "agent"));
  mkdirSync(join(home, ".ssh"), { recursive: true });
  mkdirSync(join(home, ".config", "gh"), { recursive: true });
  mkdirSync(join(home, ".omp", "agent"), { recursive: true });
  mkdirSync(join(home, "src", "app"), { recursive: true });
  symlinkSync("/etc", join(home, "src", "etc-link"));
  process.env.HOME = home;
});
afterAll(() => {
  setAgentDir(previousAgentDir);
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

const sameOrigin = { host: "127.0.0.1:30141", origin: "http://127.0.0.1:30141", "sec-fetch-site": "same-origin" };

async function post(body: string, headers: Record<string, string>) {
  const response = await POST(new Request("http://127.0.0.1:30141/api/cwd/validate", { method: "POST", headers, body }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

function validate(cwd: unknown) {
  return post(JSON.stringify({ cwd }), { ...sameOrigin, "content-type": "application/json" });
}

test("an empty path is rejected", async () => {
  expect(await validate("  ")).toEqual({ status: 400, body: { error: "Path is required" } });
});

test("a missing directory is reported as not existing", async () => {
  const missing = join(root, "missing");
  expect(await validate(missing)).toEqual({ status: 400, body: { error: `Directory does not exist: ${missing}` } });
});

test("a regular file is reported as not a directory", async () => {
  const file = join(root, "file.txt");
  writeFileSync(file, "x");
  expect(await validate(file)).toEqual({ status: 400, body: { error: `Path is not a directory: ${file}` } });
});

test("a directory is accepted, returned by its canonical path and becomes browsable", async () => {
  const real = join(root, "real");
  mkdirSync(real);
  const link = join(root, "link");
  symlinkSync(real, link);
  expect(await validate(real)).toEqual({ status: 200, body: { success: true, cwd: realpathSync(real) } });
  expect(await validate(link)).toEqual({ status: 200, body: { success: true, cwd: realpathSync(real) } });
  expect(getAdditionalAllowedRoots().has(realpathSync(real))).toBe(true);
});

test("a project under home is accepted", async () => {
  const project = join(home, "src", "app");
  expect(await validate(project)).toEqual({ status: 200, body: { success: true, cwd: project } });
});

test("root, system trees, home, its parents, the agent profile and credential folders are refused", async () => {
  for (const cwd of ["/", "/etc", "/proc", home, join(root, "home"), join(home, ".ssh"), join(home, ".omp"), join(home, ".omp", "agent"), join(home, ".config"), join(home, "src", "etc-link")]) {
    const result = await validate(cwd);
    expect({ cwd, ...result }).toEqual({ cwd, status: 403, body: { error: `This folder cannot be a project folder: ${cwd}` } });
  }
  for (const refused of ["/", "/etc", home, join(home, ".ssh")]) {
    expect(getAdditionalAllowedRoots().has(refused)).toBe(false);
  }
});

test("a cross-site browser request is refused before the path is touched", async () => {
  const result = await post(JSON.stringify({ cwd: join(home, "src", "app") }), {
    host: "127.0.0.1:30141",
    origin: "https://attacker.example",
    "sec-fetch-site": "cross-site",
    "content-type": "application/json",
  });
  expect(result).toEqual({ status: 403, body: { error: "Untrusted API request" } });
});

test("a non-JSON body type is refused", async () => {
  const result = await post(JSON.stringify({ cwd: join(home, "src", "app") }), { ...sameOrigin, "content-type": "text/plain" });
  expect(result).toEqual({ status: 415, body: { error: "Content-Type must be application/json" } });
});

test("malformed JSON and non-object bodies are a 400, not a server error", async () => {
  const headers = { ...sameOrigin, "content-type": "application/json" };
  expect(await post("{", headers)).toEqual({ status: 400, body: { error: "Expected a JSON object." } });
  expect(await post("[]", headers)).toEqual({ status: 400, body: { error: "Expected a JSON object." } });
});

test("a directory whose name normalizes to a credential folder is refused (R1-OAI-2)", async () => {
  const lookalike = `${home}\\.ssh`;
  mkdirSync(lookalike);
  expect(await validate(lookalike)).toEqual({ status: 403, body: { error: `This folder cannot be a project folder: ${lookalike}` } });
  expect(getAdditionalAllowedRoots().has(join(home, ".ssh"))).toBe(false);
});

test("a protected folder that cannot be read is still a 403, not a missing directory (R1-OAI-6)", async () => {
  const locked = join(home, ".gnupg");
  mkdirSync(join(locked, "private"), { recursive: true });
  chmodSync(locked, 0o000);
  try {
    const target = join(locked, "private");
    expect(await validate(target)).toEqual({ status: 403, body: { error: `This folder cannot be a project folder: ${target}` } });
  } finally {
    chmodSync(locked, 0o700);
  }
});
