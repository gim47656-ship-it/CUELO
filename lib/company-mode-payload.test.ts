// What a provider really receives, and what stays on this PC, read off a local fake model server.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completeSimple } from "@oh-my-pi/pi-ai";
import { getProviderHooks } from "@oh-my-pi/pi-ai/provider-hooks";
import { AuthStorage, createAgentSession, ModelRegistry, SessionManager, Settings } from "@oh-my-pi/pi-coding-agent";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { writeCompanyMode } from "./company-mode-server";
import { companyMode, coverProviders } from "./harness-contracts/company-mask";

const SOURCE = `Public Class GaonMotor\n    ' 가온정밀 납품용\n    Private dbPassword As String = "Real#7788"\n    Private plc As String = "192.168.0.10:5007"\nEnd Class\n`;
const bodies: { model: string; messages: { role: string; content: unknown }[] }[] = [];
let answer: (turn: number, body: string) => object;
let previousDir: string, root: string, server: ReturnType<typeof Bun.serve>, registry: ModelRegistry, auth: AuthStorage;

beforeAll(async () => {
  previousDir = getAgentDir();
  root = mkdtempSync(join(tmpdir(), "company-payload-"));
  mkdirSync(join(root, "work"));
  setAgentDir(root);
  server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    async fetch(request) {
      const text = await request.text();
      bodies.push(JSON.parse(text));
      const delta = answer(bodies.length, text);
      if ("status" in delta) return new Response("{}", { status: 400 });
      const chunk = (part: object, finish: string | null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: part, finish_reason: finish }] })}\n\n`;
      return new Response(chunk({ role: "assistant", ...delta }, null) + chunk({}, "tool_calls" in delta ? "tool_calls" : "stop") + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const model = (id: string) => `      - {id: ${id}, name: ${id}, reasoning: false, input: [text], contextWindow: 128000, maxTokens: 4000}\n`;
  writeFileSync(join(root, "models.yml"), `providers:\n  fake:\n    baseUrl: http://127.0.0.1:${server.port}/v1\n    api: openai-completions\n    apiKey: k\n    models:\n${model("one")}${model("two")}`);
  auth = await AuthStorage.create(join(root, "agent.db"));
  registry = new ModelRegistry(auth, join(root, "models.yml"));
});
afterAll(async () => {
  await server.stop(true);
  auth.close();
  setAgentDir(previousDir);
  rmSync(root, { recursive: true, force: true });
});

const call = (name: string, args: object) => ({ tool_calls: [{ index: 0, id: `call_${bodies.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });

async function run() {
  bodies.length = 0;
  const file = join(root, "work", "main.vb");
  writeFileSync(file, SOURCE);
  const { session } = await createAgentSession({
    cwd: join(root, "work"), agentDir: root, authStorage: auth, modelRegistry: registry, model: registry.find("fake", "one"),
    settings: Settings.isolated({ "memory.backend": "off", "skills.enabled": false, "tools.commands": false, "dev.autoqa": false }),
    sessionManager: SessionManager.inMemory(join(root, "work")), toolNames: ["read", "write"], customSystemPrompt: "고객 가온정밀 프로젝트",
    enableMCP: false, enableLsp: false, enableIrc: false, disableExtensionDiscovery: true, extensions: [companyMode],
    rules: [], skills: [], contextFiles: [], promptTemplates: [], slashCommands: [], skipPythonPreflight: true, cacheWarming: "off", deferHintCompression: true,
  });
  answer = (turn, body) => {
    if (turn === 1) return call("read", { path: file });
    const secret = /\[\[PASSWORD-\w+\]\]|Real#7788/.exec(body)![0], name = /\[\[COMPANY-\w+\]\]|가온정밀/.exec(body)![0];
    if (turn === 2) return call("write", { path: join(root, "work", "copy.vb"), content: `Dim p = "${secret}" ' ${name}\n` });
    return { content: `${name} 완료` };
  };
  try {
    await session.prompt("가온정밀 담당자: 홍길동, 010-1234-5678 코드 확인");
    await session.setModel(registry.find("fake", "two")!);
    await session.prompt("다시 확인");
    const last = session.agent.state.messages.at(-1) as { content: { text: string }[] };
    return { file: readFileSync(file, "utf8"), copy: readFileSync(join(root, "work", "copy.vb"), "utf8"), reply: last.content[0]!.text, transcript: JSON.stringify(session.agent.state.messages) };
  } finally {
    await session.dispose();
  }
}

test("on: nothing protected leaves, files get the real values, the prefix stays the same", async () => {
  writeCompanyMode({ enabled: true, words: ["가온정밀"] });
  const result = await run();
  expect(bodies.map((body) => body.model)).toEqual(["one", "one", "one", "two"]);
  const sent = JSON.stringify(bodies);
  for (const secret of ["가온정밀", "홍길동", "010-1234-5678", "Real#7788"]) expect(sent).not.toContain(secret);
  for (const kept of ["GaonMotor", "dbPassword", "192.168.0.10:5007"]) expect(sent).toContain(kept);
  expect(result.file).toBe(SOURCE);
  expect(result.copy).toBe(`Dim p = "Real#7788" ' 가온정밀\n`);
  expect(result.reply).toBe("가온정밀 완료");
  expect(result.transcript).toContain("홍길동");
  // Until the model changes, each request repeats the one before it byte for byte, so the provider's cache matches.
  for (const i of [1, 2]) {
    expect(JSON.stringify(bodies[i]!.messages.slice(0, bodies[i - 1]!.messages.length))).toBe(JSON.stringify(bodies[i - 1]!.messages));
  }
  expect(JSON.stringify(bodies[2]!.messages)).toMatch(/Dim p = [\\"]+\[\[PASSWORD-/);
});

test("calls outside a session's own turns are covered while it is on, and only then", async () => {
  answer = (_turn, body) => ({ content: /\[\[COMPANY-\w+\]\]|가온정밀/.exec(body)![0] });
  const ask = async () => {
    bodies.length = 0;
    coverProviders(registry);
    const reply = await completeSimple(registry.find("fake", "one")!, { messages: [{ role: "user", content: "가온정밀 제목", timestamp: 1 }] }, { apiKey: "k" });
    expect(reply.content).toMatchObject([{ type: "text", text: "가온정밀" }]);
    return JSON.stringify(bodies);
  };
  writeCompanyMode({ enabled: true, words: ["가온정밀"] });
  expect(await ask()).not.toContain("가온정밀");
  writeCompanyMode({ enabled: false });
  expect(await ask()).toContain("가온정밀");
  expect(getProviderHooks("fake")).toBeUndefined();
});

test("off: requests are what they are without company mode", async () => {
  writeCompanyMode({ enabled: false });
  const result = await run();
  const sent = JSON.stringify(bodies);
  expect(sent).not.toContain("[[");
  for (const text of ["가온정밀", "홍길동", "Real#7788"]) expect(sent).toContain(text);
  expect(result.copy).toBe(`Dim p = "Real#7788" ' 가온정밀\n`);
});
