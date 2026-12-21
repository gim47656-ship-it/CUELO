import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { invalidateSessionListCache } from "@/lib/session-reader";
import { GET } from "./route";

// A real session file in an isolated agent directory; the route resolves it like any other.
const root = realpathSync(mkdtempSync(join(tmpdir(), "cuelo-export-test-")));
const sessionDir = join(root, "agent", "sessions", "export-project");
// The route's temporary folders go here, so other processes using /tmp cannot disturb the count.
const privateTmp = join(root, "tmp");
const previousAgentDir = getAgentDir();
const previousTmpdir = process.env.TMPDIR;
beforeAll(() => {
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(privateTmp);
  writeFileSync(join(sessionDir, "2026-12-21T00-00-00-000Z_export-session.jsonl"), [
    { type: "session", version: 3, id: "export-session", timestamp: "2026-12-21T00:00:00.000Z", cwd: root },
    { type: "message", id: "m1", parentId: null, timestamp: "2026-12-21T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "hello export" }], timestamp: 1 } },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  setAgentDir(join(root, "agent"));
  invalidateSessionListCache();
  process.env.TMPDIR = privateTmp;
});
afterAll(() => {
  if (previousTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmpdir;
  setAgentDir(previousAgentDir);
  invalidateSessionListCache();
  rmSync(root, { recursive: true, force: true });
});

const exportDirs = () => readdirSync(privateTmp);

async function exportSession(query: string, headers: Record<string, string> = {}) {
  return GET(
    new Request(`http://127.0.0.1:30141/api/sessions/export-session/export${query}`, { headers: { host: "127.0.0.1:30141", ...headers } }),
    { params: Promise.resolve({ id: "export-session" }) },
  );
}

const SANDBOX_POLICY = "sandbox allow-scripts; connect-src 'none'; frame-ancestors 'none'";

test("inline view is sandboxed without same-origin and leaves no temporary files", async () => {
  // A user opening the export from the PWA: a top-level, user-activated document navigation.
  const response = await exportSession("?inline=1", {
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "document",
    "sec-fetch-user": "?1",
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-security-policy")).toBe(SANDBOX_POLICY);
  expect(response.headers.get("content-security-policy")).not.toContain("allow-same-origin");
  expect(response.headers.get("content-disposition")).toStartWith("inline; filename=\"pi-session-2026-12-21T00-00-00-000Z_export-session.html\"");
  expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
  expect(await response.text()).toContain("<html");
  expect(exportDirs()).toEqual([]);
}, 60_000);

test("download stays an attachment with the same document policy", async () => {
  const response = await exportSession("");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-disposition")).toStartWith("attachment; filename=");
  expect(response.headers.get("content-security-policy")).toBe(SANDBOX_POLICY);
}, 60_000);

test("a cross-site fetch of the export is refused", async () => {
  const response = await exportSession("?inline=1", {
    origin: "https://attacker.example",
    "sec-fetch-site": "cross-site",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
  });
  expect(response.status).toBe(403);
});

test("an unknown session is a 404", async () => {
  const response = await GET(
    new Request("http://127.0.0.1:30141/api/sessions/missing/export", { headers: { host: "127.0.0.1:30141" } }),
    { params: Promise.resolve({ id: "missing" }) },
  );
  expect(response.status).toBe(404);
});
