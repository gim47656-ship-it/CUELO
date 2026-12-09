import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { allowFileRoot } from "@/lib/file-access";
import { GET, PATCH, PUT } from "./route";

const root = realpathSync(mkdtempSync(join(tmpdir(), "cuelo-mcp-")));
const agentDir = join(root, "agent");
const project = join(root, "project");
const userPath = join(agentDir, "mcp.json");
const projectPath = join(project, ".omp", "mcp.json");
const previousAgentDir = getAgentDir();
beforeAll(() => {
  mkdirSync(project, { recursive: true });
  setAgentDir(agentDir);
  allowFileRoot(root);
});
afterAll(() => {
  setAgentDir(previousAgentDir);
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(join(project, ".omp"), { recursive: true, force: true });
});

const headers = { host: "127.0.0.1:30141", "content-type": "application/json" };
const url = (cwd?: string) => `http://127.0.0.1:30141/api/mcp${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`;
type Body = { error?: string; user?: Scope; project?: Scope | null; scope?: Scope; success?: boolean };
type Scope = { path: string; error?: string; servers: { name: string; enabled: boolean; editable: boolean; config: Record<string, unknown> }[] };
const editable = (scope: Scope | null | undefined) => (scope?.servers ?? []).filter((server) => server.editable);

async function send(handler: (req: Request) => Promise<Response>, method: string, cwd?: string, body?: unknown) {
  const response = await handler(new Request(url(cwd), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }));
  return { status: response.status, body: await response.json() as Body };
}

function writeUser(content: string) {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(userPath, content);
}

const stdio = { command: "echo", args: ["a"], env: { API_TOKEN: "secret-value", PLAIN: "v" } };

test("GET with no config files reports empty editable scopes at the expected paths", async () => {
  const { status, body } = await send(GET, "GET", project);
  expect(status).toBe(200);
  expect(body.user?.path).toBe(userPath);
  expect(body.project?.path).toBe(projectPath);
  expect(editable(body.user)).toEqual([]);
  expect(editable(body.project)).toEqual([]);
  expect(body.user?.error).toBeUndefined();
});

test("GET reads both scopes, redacts secret env values and applies disabledServers/enabledServers", async () => {
  writeUser(JSON.stringify({ mcpServers: { alpha: stdio, beta: { command: "ls", enabled: false } }, disabledServers: ["alpha"], enabledServers: ["beta"] }));
  mkdirSync(join(project, ".omp"), { recursive: true });
  writeFileSync(projectPath, JSON.stringify({ mcpServers: { gamma: { url: "https://example.invalid/mcp", type: "http" } } }));
  const { status, body } = await send(GET, "GET", project);
  expect(status).toBe(200);
  const user = editable(body.user);
  expect(user.map((s) => [s.name, s.enabled])).toEqual([["alpha", false], ["beta", true]]);
  expect((user[0].config.env as Record<string, string>).API_TOKEN).toBe("••••••••");
  expect((user[0].config.env as Record<string, string>).PLAIN).toBe("v");
  expect(editable(body.project).map((s) => [s.name, s.enabled])).toEqual([["gamma", true]]);
});

test("GET reports invalid JSON in a scope as that scope's error and skips the effective-state pass", async () => {
  writeUser("{ not json");
  const { status, body } = await send(GET, "GET");
  expect(status).toBe(200);
  expect(typeof body.user?.error).toBe("string");
  expect(editable(body.user)).toEqual([]);
  expect(body.project).toBeNull();
});

test("GET refuses a cwd outside the allowed roots", async () => {
  expect(await send(GET, "GET", "/proc")).toEqual({ status: 403, body: { error: "Access denied" } });
});

test("PATCH toggles a server found in the scoped file and writes it back", async () => {
  writeUser(JSON.stringify({ mcpServers: { alpha: stdio } }));
  const result = await send(PATCH, "PATCH", undefined, { scope: "user", name: "alpha", enabled: false });
  expect(result).toEqual({ status: 200, body: { success: true } });
  const saved = JSON.parse(readFileSync(userPath, "utf8"));
  expect(JSON.stringify(saved)).toContain("alpha");
  const reread = await send(GET, "GET");
  expect(editable(reread.body.user).map((s) => [s.name, s.enabled])).toEqual([["alpha", false]]);
});

test("PATCH on a scope whose file is absent still succeeds and records the toggle in the user document", async () => {
  const result = await send(PATCH, "PATCH", project, { scope: "project", name: "ghost", enabled: false });
  expect(result.status).toBe(200);
  expect(existsSync(userPath)).toBe(true);
  expect(JSON.parse(readFileSync(userPath, "utf8")).disabledServers).toEqual(["ghost"]);
});

test("PATCH on an invalid scoped file answers 400 with the parse error", async () => {
  writeUser("{ not json");
  const result = await send(PATCH, "PATCH", undefined, { scope: "user", name: "alpha", enabled: true });
  expect(result.status).toBe(400);
  expect(typeof result.body.error).toBe("string");
});

test("PUT creates the missing directory, writes the document and returns the re-read scope", async () => {
  const result = await send(PUT, "PUT", project, { scope: "project", servers: [{ name: "gamma", config: stdio }] });
  expect(result.status).toBe(200);
  expect(result.body.success).toBe(true);
  expect(result.body.scope?.path).toBe(projectPath);
  expect(result.body.scope?.servers.map((s) => s.name)).toEqual(["gamma"]);
  const saved = JSON.parse(readFileSync(projectPath, "utf8"));
  expect(saved.mcpServers.gamma).toEqual(stdio);
  expect(saved.$schema).toContain("mcp-schema.json");
});

test("PUT restores redacted secrets from the existing document and keeps other document keys", async () => {
  writeUser(JSON.stringify({ $schema: "custom", disabledServers: ["x"], mcpServers: { alpha: stdio } }));
  const result = await send(PUT, "PUT", undefined, { scope: "user", servers: [{ name: "alpha", config: { ...stdio, env: { API_TOKEN: "••••••••", PLAIN: "w" } } }] });
  expect(result.status).toBe(200);
  const saved = JSON.parse(readFileSync(userPath, "utf8"));
  expect(saved.$schema).toBe("custom");
  expect(saved.disabledServers).toEqual(["x"]);
  expect(saved.mcpServers.alpha.env).toEqual({ API_TOKEN: "secret-value", PLAIN: "w" });
});

test("PUT refuses to overwrite an invalid existing file and leaves its bytes", async () => {
  writeUser("{ not json");
  const result = await send(PUT, "PUT", undefined, { scope: "user", servers: [{ name: "alpha", config: stdio }] });
  expect(result).toEqual({ status: 400, body: { error: `Cannot overwrite invalid JSON: ${userPath}` } });
  expect(readFileSync(userPath, "utf8")).toBe("{ not json");
});
