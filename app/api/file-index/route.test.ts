import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { allowFileRoot } from "@/lib/file-access";
import { NextRequest } from "next/server";
import { GET } from "./route";

const root = mkdtempSync(join(tmpdir(), "cuelo-file-index-"));
const previousAgentDir = getAgentDir();
beforeAll(() => {
  setAgentDir(join(root, "agent"));
  allowFileRoot(root);
});
afterAll(() => {
  setAgentDir(previousAgentDir);
  rmSync(root, { recursive: true, force: true });
});

async function index(cwd: string, q?: string) {
  const url = new URL("http://127.0.0.1:30141/api/file-index");
  url.searchParams.set("cwd", cwd);
  if (q) url.searchParams.set("q", q);
  const response = await GET(new NextRequest(url, { headers: { host: "127.0.0.1:30141" } }));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

test("a missing directory is 404 and a file is 400", async () => {
  expect(await index(join(root, "missing"))).toEqual({ status: 404, body: { error: "Directory not found" } });
  const file = join(root, "plain.txt");
  writeFileSync(file, "x");
  expect(await index(file)).toEqual({ status: 400, body: { error: "Not a directory" } });
});

test("a directory outside every allowed root is denied", async () => {
  expect((await index("/proc")).status).toBe(403);
});

test("an aborted lookup has no body and does not prevent a later search", async () => {
  const dir = join(root, "cancel");
  mkdirSync(dir);
  const url = `http://127.0.0.1:30141/api/file-index?cwd=${encodeURIComponent(dir)}&q=after`;
  const stopped = await GET(new NextRequest(url, {
    headers: { host: "127.0.0.1:30141" }, signal: AbortSignal.abort(),
  }));
  expect(stopped.status).toBe(499);
  expect(await stopped.text()).toBe("");
  writeFileSync(join(dir, "after.ts"), "ok");
  expect(await index(dir, "after")).toEqual({ status: 200, body: { matches: [{ path: "after.ts", isDir: false }] } });
});

test("a non-git directory is listed by walking it, skipping ignored names", async () => {
  const dir = join(root, "walk");
  mkdirSync(join(dir, "src", "deep"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(dir, "a.txt"), "a");
  writeFileSync(join(dir, "src", "b.ts"), "b");
  writeFileSync(join(dir, "src", "deep", "c.ts"), "c");
  writeFileSync(join(dir, "node_modules", "pkg", "x.js"), "x");
  const listed = await index(dir);
  expect(listed.status).toBe(200);
  expect([...(listed.body.files as string[])].sort()).toEqual(["a.txt", "src/b.ts", "src/deep/c.ts"]);
  const matched = await index(dir, "c.ts");
  expect(matched.status).toBe(200);
  expect((matched.body.matches as { path: string }[]).map((m) => m.path)).toContain("src/deep/c.ts");
});

test("the listing and the matches are gzipped for a client that takes it", async () => {
  for (const query of ["", "&q=plain"]) {
    const url = `http://127.0.0.1:30141/api/file-index?cwd=${encodeURIComponent(root)}${query}`;
    const get = (encoding: string) => GET(new NextRequest(url, { headers: { host: "127.0.0.1:30141", "accept-encoding": encoding } }));
    const zipped = await get("gzip");
    expect(zipped.headers.get("content-encoding")).toBe("gzip");
    expect(zipped.headers.get("content-type")).toBe("application/json");
    expect(zipped.headers.get("vary")).toBe("Accept-Encoding");
    const plain = await get("identity");
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(JSON.parse(Buffer.from(Bun.gunzipSync(await zipped.arrayBuffer())).toString())).toEqual(await plain.json());
  }
});
