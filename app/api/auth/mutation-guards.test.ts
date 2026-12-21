import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { POST as postApiKey } from "./api-key/[provider]/route";
import { POST as postLogin } from "./login/[provider]/route";
import { POST as postCwd } from "../cwd/validate/route";
import { POST as postGithub } from "../github/projects/route";
import { PATCH as patchMcp, PUT as putMcp } from "../mcp/route";
import { PATCH as patchSettings } from "../settings/route";

// State-changing JSON routes named in the gap audit (S8). Each must refuse an untrusted or non-JSON
// request before acting, and answer malformed JSON with a 400 instead of a 500.
const root = realpathSync(mkdtempSync(join(tmpdir(), "cuelo-mutation-guards-")));
const previousAgentDir = getAgentDir();
const previousWorkspace = process.env.CUELO_GITHUB_WORKSPACE;
beforeAll(() => {
  setAgentDir(join(root, "agent"));
  process.env.CUELO_GITHUB_WORKSPACE = join(root, "github");
});
afterAll(() => {
  setAgentDir(previousAgentDir);
  if (previousWorkspace === undefined) delete process.env.CUELO_GITHUB_WORKSPACE;
  else process.env.CUELO_GITHUB_WORKSPACE = previousWorkspace;
  rmSync(root, { recursive: true, force: true });
});

const provider = { params: Promise.resolve({ provider: "anthropic" }) };
const routes: { name: string; method: string; path: string; call: (req: Request) => Promise<Response>; malformedError: string }[] = [
  { name: "auth/api-key", method: "POST", path: "/api/auth/api-key/anthropic", call: (req) => postApiKey(req, provider), malformedError: "apiKey is required" },
  { name: "auth/login", method: "POST", path: "/api/auth/login/anthropic", call: (req) => postLogin(req, provider), malformedError: "token and code required" },
  { name: "cwd/validate", method: "POST", path: "/api/cwd/validate", call: postCwd, malformedError: "Expected a JSON object." },
  { name: "github/projects", method: "POST", path: "/api/github/projects", call: postGithub, malformedError: "Expected a JSON object." },
  { name: "mcp PATCH", method: "PATCH", path: "/api/mcp", call: patchMcp, malformedError: "Expected a JSON object." },
  { name: "mcp PUT", method: "PUT", path: "/api/mcp", call: putMcp, malformedError: "Expected a JSON object." },
  { name: "settings", method: "PATCH", path: "/api/settings", call: patchSettings, malformedError: "Expected a JSON object." },
];

const trusted = { host: "127.0.0.1:30141", origin: "http://127.0.0.1:30141", "sec-fetch-site": "same-origin" };

async function send(route: (typeof routes)[number], headers: Record<string, string>, body: string) {
  const response = await route.call(new Request(`http://127.0.0.1:30141${route.path}`, { method: route.method, headers, body }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

for (const route of routes) {
  describe(route.name, () => {
    test("refuses a cross-site browser request", async () => {
      expect(await send(route, { ...trusted, origin: "https://attacker.example", "sec-fetch-site": "cross-site", "content-type": "application/json" }, "{}"))
        .toEqual({ status: 403, body: { error: "Untrusted API request" } });
    });

    test("refuses an https page posting to the plain-http server", async () => {
      expect(await send(route, { ...trusted, origin: "https://127.0.0.1:30141", "sec-fetch-site": "same-site", "content-type": "application/json" }, "{}"))
        .toEqual({ status: 403, body: { error: "Untrusted API request" } });
    });

    test("refuses a form-encodable content type", async () => {
      expect(await send(route, { ...trusted, "content-type": "text/plain" }, "{}"))
        .toEqual({ status: 415, body: { error: "Content-Type must be application/json" } });
    });

    test("answers malformed JSON with a 400", async () => {
      expect(await send(route, { ...trusted, "content-type": "application/json" }, "{"))
        .toEqual({ status: 400, body: { error: route.malformedError } });
    });
  });
}
