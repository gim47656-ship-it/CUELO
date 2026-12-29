import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..", "..", "..", "..");

// The runtime keeps one credential store per process, so this runs in a child with its own HOME and agent dir.
test("a retired provider takes no new key, but its stored key stays readable and removable; other providers still save", () => {
  const home = mkdtempSync(join(tmpdir(), "cuelo-api-key-"));
  const agentDir = join(home, ".omp", "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.yml"), "providers:\n  fixture:\n    baseUrl: http://127.0.0.1:9/v1\n    api: openai-completions\n    apiKey: x\n    models:\n      - id: m1\n");
  const script = `
    (async () => {
      const { getOmpRuntime } = await import(${JSON.stringify(join(root, "lib", "omp-runtime.ts"))});
      const { GET, POST, DELETE } = await import(${JSON.stringify(join(import.meta.dir, "route.ts"))});
      const call = async (handler, method, provider, body) => {
        const response = await handler(new Request("http://127.0.0.1:30141/api/auth/api-key/" + provider, {
          method, headers: { host: "127.0.0.1:30141", "content-type": "application/json" }, body,
        }), { params: Promise.resolve({ provider }) });
        return { status: response.status, configured: (await response.json()).configured };
      };
      const key = JSON.stringify({ apiKey: "test-new" });
      const { authStorage } = await getOmpRuntime();
      const stored = (provider) => authStorage.credentials.list(provider).map((entry) => entry.credential.key);
      await authStorage.credentials.set("typesafe", { type: "api_key", key: "test-old", source: "login" });
      const out = { refused: [] };
      for (const provider of ["typesafe", "TypeSafe", "b-ai"]) out.refused.push((await call(POST, "POST", provider, key)).status);
      out.kept = stored("typesafe");
      out.read = await call(GET, "GET", "typesafe");
      out.saved = [(await call(POST, "POST", "fixture", key)).status, stored("fixture")];
      out.removed = (await call(DELETE, "DELETE", "typesafe")).status;
      const after = (await getOmpRuntime()).authStorage;
      out.left = after.credentials.list("typesafe").length;
      out.others = after.credentials.list("fixture").length;
      process.stdout.write("\\n" + JSON.stringify(out) + "\\n", () => process.exit(0));
    })().catch((error) => { console.error(error); process.exit(1); });
  `;
  try {
    const result = spawnSync(process.execPath, ["-e", script], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: home, NODE_ENV: "test", PI_CODING_AGENT_DIR: agentDir, PI_TEST_RUNTIME: "1" },
      encoding: "utf8",
      timeout: 60_000,
    });
    expect({ exit: result.status, stderr: result.status === 0 ? "" : result.stderr }).toEqual({ exit: 0, stderr: "" });
    expect(JSON.parse(result.stdout.trim().split("\n").at(-1)!)).toEqual({
      refused: [410, 410, 410], kept: ["test-old"], read: { status: 200, configured: true },
      saved: [200, ["test-new"]], removed: 200, left: 0, others: 1,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
