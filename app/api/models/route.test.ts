import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

const root = join(import.meta.dir, "..", "..", "..");

// A profile that still has Jev everywhere: its own provider, a reseller's catalog and a saved judge role.
// The runtime keeps one profile per process, so this runs in a child with its own HOME and agent dir.
test("Jev is not selectable or assignable while its name, the saved role and every other model stay", () => {
  const home = mkdtempSync(join(tmpdir(), "cuelo-models-route-"));
  const agentDir = join(home, ".omp", "agent");
  mkdirSync(agentDir, { recursive: true });
  const provider = (ids: string[]) => ({
    baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "x", models: ids.map((id) => ({ id, name: `Name ${id}` })),
  });
  writeFileSync(join(agentDir, "models.yml"), JSON.stringify({ providers: {
    typesafe: provider(["jev-latest"]),
    reseller: provider(["typesafe/jev-1.14", "jev-1.13-free", "eu-jev/eu-jeff-latest", "plain"]),
  } }));
  writeFileSync(join(agentDir, "config.yml"), "modelRoles:\n  default: typesafe/jev-latest\n  judge: reseller/typesafe/jev-1.14\n");
  const script = `
    (async () => {
      const cwd = ${JSON.stringify(home)};
      globalThis.__ompAllowedRootsCache = { roots: new Set([cwd]), expiresAt: Infinity };
      const models = await import(${JSON.stringify(join(import.meta.dir, "route.ts"))});
      const roles = await import(${JSON.stringify(join(root, "app", "api", "model-roles", "route.ts"))});
      const listed = await (await models.GET(new Request("http://127.0.0.1:30141/api/models?cwd=" + encodeURIComponent(cwd)))).json();
      const zipped = await models.GET(new Request("http://127.0.0.1:30141/api/models?cwd=" + encodeURIComponent(cwd), { headers: { "accept-encoding": "gzip" } }));
      const denied = await models.GET(new Request("http://127.0.0.1:30141/api/models?cwd=/", { headers: { "accept-encoding": "gzip" } }));
      const put = async (role, selector) => (await roles.PUT(new Request("http://127.0.0.1:30141/api/model-roles", {
        method: "PUT", headers: { host: "127.0.0.1:30141", "content-type": "application/json" },
        body: JSON.stringify({ cwd, role, selector, scope: "global" }),
      }))).status;
      const ours = (id) => id.startsWith("typesafe") || id.startsWith("reseller");
      const out = {
        gzip: zipped.headers.get("content-encoding") === "gzip" && Bun.deepEquals(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(await zipped.arrayBuffer()))), listed),
        denied: [denied.status, denied.headers.get("content-encoding"), await denied.json()],
        selectable: listed.modelList.filter((m) => ours(m.provider)).map((m) => m.provider + "/" + m.id).sort(),
        names: Object.keys(listed.models).filter(ours).sort(),
        defaultModel: listed.defaultModel,
        judge: listed.roles.find((role) => role.role === "judge").selector,
        refused: [await put("smol", "typesafe/jev-latest"), await put("smol", "reseller/plain,reseller/typesafe/jev-1.14")],
        accepted: [await put("smol", "reseller/plain:high"), await put("slow", "reseller/eu-jev/eu-jeff-latest"), await put("default", null)],
      };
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
      gzip: true,
      denied: [403, null, { error: "Access denied" }],
      selectable: ["reseller/eu-jev/eu-jeff-latest", "reseller/plain"],
      names: ["reseller:eu-jev/eu-jeff-latest", "reseller:jev-1.13-free", "reseller:plain", "reseller:typesafe/jev-1.14", "typesafe:jev-latest"],
      defaultModel: null,
      judge: "reseller/typesafe/jev-1.14",
      refused: [400, 400],
      accepted: [200, 200, 200],
    });
    // Clearing the retired default worked; the untouched judge assignment is not rewritten.
    expect(parseYaml(readFileSync(join(agentDir, "config.yml"), "utf8")).modelRoles).toEqual({
      judge: "reseller/typesafe/jev-1.14", smol: "reseller/plain:high", slow: "reseller/eu-jev/eu-jeff-latest",
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
