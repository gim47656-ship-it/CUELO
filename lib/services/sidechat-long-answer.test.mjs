// Long side chat answers are never truncated (issue #16). The real omp SDK runs the side chat service
// in a child process with its own temp home and agent dir; a local OpenAI-compatible server registered
// in a temp models.yml streams an answer over 4 KiB. The answer is read with the same client and
// history store SideChatPanel uses, through the done event and the saved record.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const { createHanseSideChatClient, createSideChatHistoryStore } = await import("../hanse-sidechat-client.ts");

const SERVICE = join(import.meta.dirname, "sidechat-runtime.ts");
const CUELO_DIR = resolve(import.meta.dirname, "..", "..");
const SESSION_ID = "0199a000-1111-4222-8333-444444444444";
const PROVIDER = "fixture";
const MODEL_ID = "long-answer";

// 줄마다 번호가 달라 반복 줄 정리(dedupe)에 걸리지 않는 약 12 KiB 답.
const LONG_ANSWER = Array.from({ length: 200 }, (_, i) => `${String(i).padStart(3, "0")} 사이드챗 장문 답변 줄입니다.`).join("\n");

// OpenAI chat completions 스트림을 흉내낸다. 답을 여러 조각으로 나눠 보낸다.
async function startFakeModel(t) {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method !== "POST" || !req.url.endsWith("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      const chunk = (delta, finish = null) => JSON.stringify({
        id: "chatcmpl-fixture",
        object: "chat.completion.chunk",
        created: 0,
        model: MODEL_ID,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      res.write(`data: ${chunk({ role: "assistant", content: "" })}\n\n`);
      for (let i = 0; i < LONG_ANSWER.length; i += 1000) {
        res.write(`data: ${chunk({ content: LONG_ANSWER.slice(i, i + 1000) })}\n\n`);
      }
      res.write(`data: ${chunk({}, "stop")}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => new Promise((resolveClose) => server.close(resolveClose)));
  return server.address().port;
}

function makeHome(modelPort) {
  const home = mkdtempSync(join(tmpdir(), "omp-btw-test-"));
  const agentDir = join(home, "custom-agent");
  const sessionDir = join(agentDir, "sessions", "fixture");
  const cwd = join(home, "work");
  mkdirSync(sessionDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(agentDir, "models.yml"), [
    "providers:",
    `  ${PROVIDER}:`,
    `    baseUrl: http://127.0.0.1:${modelPort}/v1`,
    "    api: openai-completions",
    "    apiKey: fixture-key",
    "    models:",
    `      - id: ${MODEL_ID}`,
    "        name: Long Answer",
    "        reasoning: false",
    "        input: [text]",
    "        contextWindow: 128000",
    "        maxTokens: 32000",
    "",
  ].join("\n"));
  writeFileSync(join(agentDir, "config.yml"), `modelRoles:\n  default: ${PROVIDER}/${MODEL_ID}\n`);
  const sessionPath = join(sessionDir, `2026-10-05T00-00-00-000Z_${SESSION_ID}.jsonl`);
  writeFileSync(sessionPath, [
    { type: "session", version: 3, id: SESSION_ID, timestamp: "2026-10-05T00:00:00.000Z", cwd },
    { type: "model_change", id: "a0000001", parentId: null, model: `${PROVIDER}/${MODEL_ID}`, role: "default", timestamp: "2026-10-05T00:00:00.100Z" },
    { type: "message", id: "a0000002", parentId: "a0000001", timestamp: "2026-10-05T00:00:01.000Z", message: { role: "user", content: "안녕", timestamp: 1 } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  return { home, agentDir, sessionPath, modelPort };
}

// Serves the side chat service over loopback in a child process whose HOME and agent dir are the
// fixture's, so the web runtime and SDK must both follow the non-default PI_CODING_AGENT_DIR.
async function startService(t, { home, agentDir, modelPort }) {
  const script = `
// Discovery probes must not reach real providers or other loopback services.
const localFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input.url ?? input);
  if (url.origin !== "http://127.0.0.1:${modelPort}") throw Error("outside fixture model");
  return localFetch(input, init);
};
const { getSidechatService } = await import(${JSON.stringify(SERVICE)});
const service = getSidechatService();
const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0,
  fetch: async (req) => {
    const response = await service.handleAsk(await req.text(), req.signal);
    service.sweepIdle(Infinity);
    return response;
  } });
// getRpcSession installs a SIGTERM cleanup handler, so stop the test listener explicitly too.
process.once("SIGTERM", () => server.stop(true));
console.log("PORT " + server.port);
`;
  const child = spawn(process.execPath, ["-e", script], {
    cwd: CUELO_DIR,
    env: {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: agentDir,
      CUELO_EXTERNAL_UPDATE_ROOT: join(home, "external-update"), CUELO_DIR,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (data) => { stderr += data; });
  let exited = false;
  const exitPromise = new Promise((resolveExit) => child.once("exit", () => { exited = true; resolveExit(); }));
  // The service holds the temp home's agent.db, so remove it only after the child exits (Windows EBUSY).
  t.after(async () => {
    if (!exited) child.kill();
    await exitPromise;
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });
  return await new Promise((resolvePort, reject) => {
    let stdout = "";
    child.stdout.on("data", (data) => {
      stdout += data;
      const match = /PORT (\d+)/.exec(stdout);
      if (match) resolvePort(Number(match[1]));
    });
    exitPromise.then(() => reject(new Error(`side chat service exited before listening\n${stderr}`)));
  });
}


function memoryStorage() {
  const values = new Map();
  return {
    get length() { return values.size; },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: (key) => { values.delete(key); },
  };
}

test("4 KiB를 넘는 사이드챗 답이 스트림·done·저장 기록에서 잘리지 않는다", { timeout: 120_000 }, async (t) => {
  const modelPort = await startFakeModel(t);
  const fixture = makeHome(modelPort);
  const port = await startService(t, fixture);
  assert.ok(Buffer.byteLength(LONG_ANSWER) > 4096 * 2);

  const events = [];
  const client = createHanseSideChatClient(undefined, `http://127.0.0.1:${port}/ask`);
  const result = await client.ask({
    sessionPath: fixture.sessionPath,
    question: "길게 답해줘",
    history: [],
    onEvent: (event) => events.push(event),
  });

  const streamed = events.filter((event) => event.t === "d").map((event) => event.v).join("");
  const done = events.filter((event) => event.t === "done");
  assert.equal(streamed, LONG_ANSWER);
  assert.equal(done.length, 1);
  assert.equal(done[0].v, LONG_ANSWER);
  assert.equal(result.text, LONG_ANSWER);

  // 패널은 완료 결과를 이 저장소에 남기고, 다시 열 때 같은 storage에서 읽는다.
  const storage = memoryStorage();
  createSideChatHistoryStore(storage).append(SESSION_ID, { q: "길게 답해줘", a: result.text, at: Date.now() });
  const reopened = createSideChatHistoryStore(storage).read(SESSION_ID);
  assert.equal(reopened.length, 1);
  assert.equal(reopened[0].a, LONG_ANSWER);
});
