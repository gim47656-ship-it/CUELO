import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { MAX_AGENT_REQUEST_BYTES } from "@/lib/agent-request";
import { POST } from "./route";

const root = mkdtempSync(join(tmpdir(), "cuelo-agent-new-"));
const previousAgentDir = getAgentDir();
beforeAll(() => setAgentDir(join(root, "agent")));
afterAll(() => {
  setAgentDir(previousAgentDir);
  rmSync(root, { recursive: true, force: true });
});

async function post(body: BodyInit | null, headers: Record<string, string> = {}) {
  const response = await POST(new Request("http://127.0.0.1:30141/api/agent/new", {
    method: "POST",
    headers: { host: "127.0.0.1:30141", "content-type": "application/json", ...headers },
    body,
    duplex: "half",
  } as RequestInit));
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

function create(body: Record<string, unknown>) {
  return post(JSON.stringify(body));
}

const encoder = new TextEncoder();

/** A chunked (no Content-Length) JSON body `head + "a"* + tail` of exactly `bytes` bytes, sent in 1 MiB chunks. */
function chunkedJson(head: string, tail: string, bytes: number): ReadableStream<Uint8Array> {
  const parts = [encoder.encode(head)];
  const filler = encoder.encode("a".repeat(1 << 20));
  for (let left = bytes - encoder.encode(head).byteLength - tail.length; left > 0; left -= filler.byteLength) {
    parts.push(left >= filler.byteLength ? filler : filler.subarray(0, left));
  }
  parts.push(encoder.encode(tail));
  return new ReadableStream({
    pull(controller) {
      const next = parts.shift();
      if (next) controller.enqueue(next);
      else controller.close();
    },
  });
}

const tooLarge = { error: "Request body must be 100MB or smaller", code: "request_too_large", accepted: false, limitBytes: MAX_AGENT_REQUEST_BYTES };

test("a chunked body of exactly the limit is parsed and reaches cwd validation; one byte more is 413", async () => {
  const missing = join(root, "missing");
  const head = `{"type":"prompt","cwd":${JSON.stringify(missing)},"message":"`;
  expect(await post(chunkedJson(head, '"}', MAX_AGENT_REQUEST_BYTES))).toEqual({
    status: 400,
    body: { error: `Directory does not exist: ${missing}`, code: "prompt_rejected", accepted: false },
  });
  expect(await post(chunkedJson(head, '"}', MAX_AGENT_REQUEST_BYTES + 1))).toEqual({ status: 413, body: tooLarge });
});

test("an endless chunked body stops being read just past the limit", async () => {
  let pulled = 0;
  const chunk = new Uint8Array(1 << 20).fill(0x20);
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });
  expect(await post(endless)).toEqual({ status: 413, body: tooLarge });
  expect(pulled).toBeLessThanOrEqual(MAX_AGENT_REQUEST_BYTES + 4 * chunk.byteLength);
});

test("a declared Content-Length over the limit is 413 before the body is read", async () => {
  expect(await post(JSON.stringify({ cwd: process.cwd(), type: "ensure_session" }), { "content-length": String(MAX_AGENT_REQUEST_BYTES + 1) }))
    .toEqual({ status: 413, body: tooLarge });
});

test("parse errors and type errors are 400s with distinct codes, before any session starts", async () => {
  const invalidJson = { error: "Request body must be valid JSON", code: "invalid_json", accepted: false };
  const invalidRequest = { error: "Request body must be a JSON object with a string type", code: "invalid_request", accepted: false };
  for (const body of ['{"type":"prompt"', "", "not json"]) {
    expect(await post(body)).toEqual({ status: 400, body: invalidJson });
  }
  // A typeless body used to start a session and only then fail in the command dispatch.
  for (const body of ["null", "[]", "42", JSON.stringify({ cwd: process.cwd() }), JSON.stringify({ cwd: process.cwd(), type: 1 })]) {
    expect(await post(body)).toEqual({ status: 400, body: invalidRequest });
  }
});

test("a prompt with image attachments still reaches cwd validation", async () => {
  const missing = join(root, "missing");
  const image = { type: "image", data: Buffer.alloc(3 * 1024 * 1024, 7).toString("base64"), mimeType: "image/png" };
  expect(await create({ cwd: missing, type: "prompt", message: "사진 설명 ✓", images: Array.from({ length: 10 }, () => image) })).toEqual({
    status: 400,
    body: { error: `Directory does not exist: ${missing}`, code: "prompt_rejected", accepted: false },
  });
});

test("a missing directory is rejected before any session starts, marking prompts as not accepted", async () => {
  const missing = join(root, "missing");
  expect(await create({ cwd: missing, type: "ensure_session" })).toEqual({ status: 400, body: { error: `Directory does not exist: ${missing}` } });
  expect(await create({ cwd: missing, type: "prompt", message: "hi" })).toEqual({
    status: 400,
    body: { error: `Directory does not exist: ${missing}`, code: "prompt_rejected", accepted: false },
  });
});

test("an existing directory outside the allowed roots is denied", async () => {
  expect(await create({ cwd: "/proc", type: "ensure_session" })).toEqual({ status: 403, body: { error: "Access denied" } });
});

test("invalid guard flags reject the prompt before startup", async () => {
  for (const useQuotaGuard of ["true", 1, null]) {
    expect(await create({ cwd: process.cwd(), type: "prompt", message: "hi", useQuotaGuard })).toMatchObject({
      status: 400, body: { accepted: false, error: "useQuotaGuard must be boolean" },
    });
  }
});

// Starting a session loads the process-wide runtime, so this runs in a child with its own HOME and agent dir.
test("a new session cannot be started on Jev, while another model of the same provider still opens", () => {
  const home = mkdtempSync(join(tmpdir(), "cuelo-new-retired-"));
  const agentDir = join(home, ".omp", "agent");
  const cwd = join(home, "project");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd);
  const provider = (ids: string[]) => ({ baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "x", models: ids.map((id) => ({ id })) });
  writeFileSync(join(agentDir, "models.yml"), JSON.stringify({ providers: {
    typesafe: provider(["jev-latest"]), reseller: provider(["typesafe/jev-1.14", "plain"]),
  } }));
  const repo = join(import.meta.dir, "..", "..", "..", "..");
  const script = `
    (async () => {
      const cwd = ${JSON.stringify(cwd)};
      globalThis.__ompAllowedRootsCache = { roots: new Set([cwd]), expiresAt: Infinity };
      const { POST } = await import(${JSON.stringify(join(import.meta.dir, "route.ts"))});
      const out = [];
      for (const [provider, modelId] of [["typesafe", "jev-latest"], ["reseller", "typesafe/jev-1.14"], ["reseller", "plain"]]) {
        const response = await POST(new Request("http://127.0.0.1:30141/api/agent/new", {
          method: "POST", headers: { host: "127.0.0.1:30141", "content-type": "application/json" },
          body: JSON.stringify({ cwd, type: "ensure_session", provider, modelId }),
        }));
        const body = await response.json();
        out.push(body.error ?? body.model);
      }
      process.stdout.write("\\nRESULT " + JSON.stringify(out) + "\\n", () => process.exit(0));
    })().catch((error) => { console.error(error); process.exit(1); });
  `;
  try {
    const result = spawnSync(process.execPath, ["-e", script], {
      cwd: repo,
      env: { PATH: process.env.PATH, HOME: home, NODE_ENV: "test", PI_CODING_AGENT_DIR: agentDir, PI_TEST_RUNTIME: "1" },
      encoding: "utf8",
      timeout: 60_000,
    });
    expect({ exit: result.status, stderr: result.status === 0 ? "" : result.stderr }).toEqual({ exit: 0, stderr: "" });
    expect(JSON.parse(result.stdout.split("\n").find((line) => line.startsWith("RESULT "))!.slice(7))).toEqual([
      "typesafe/jev-latest is no longer offered",
      "reseller/typesafe/jev-1.14 is no longer offered",
      { provider: "reseller", modelId: "plain" },
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
