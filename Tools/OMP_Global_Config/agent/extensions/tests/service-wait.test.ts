import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// 실제 세션, 코어 bash·wait, 전용 데몬으로 2026-12-25 멈춤을 재현한다. 모델만 가짜다.
const EXTENSIONS = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = String.raw`
const { mkdirSync } = await import("node:fs");
const { join } = await import("node:path");
const { createAssistantMessageEventStream } = await import("@oh-my-pi/pi-ai");
const { AuthStorage, createAgentSession, ModelRegistry, SessionManager, Settings } = await import("@oh-my-pi/pi-coding-agent");
const { daemonClient } = await import("@oh-my-pi/pi-coding-agent/daemon/client");
const { IrcBus } = await import("@oh-my-pi/pi-coding-agent/irc/bus");
const { AgentRegistry } = await import("@oh-my-pi/pi-coding-agent/registry/agent-registry");
const { initializeExtensions } = await import("@oh-my-pi/pi-coding-agent/modes/runtime-init");
const { createServiceWait } = await import(process.env.SW_EXTENSION);
const root = process.env.SW_ROOT;
const auth = await AuthStorage.create(join(root, "agent.db"));
const registry = new ModelRegistry(auth, join(root, "models.yml"));
registry.registerProvider("fake", { baseUrl: "http://127.0.0.1:9/v1", apiKey: "local", api: "openai-completions",
  models: [{ id: "m", name: "m", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 4096 }] });
const model = registry.find("fake", "m");
const errors = [];
let calls = 0;
const SERVER = { name: "server", command: "echo up; exec sleep 300", ready: { log: "up", timeout: 20 } };
/** Starts the services, then runs one batch ending in wait. A wait still blocked at limitMs is aborted, as the user did. */
async function run(name, { extension, services, before = { command: "sleep 0.3; echo done" }, limitMs = 20000, prepare, beforeWait }) {
  const work = join(root, name); mkdirSync(work);
  const { session } = await createAgentSession({ cwd: work, agentDir: root, model, modelRegistry: registry, sessionManager: SessionManager.inMemory(work),
    settings: Settings.isolated({ tools: { approvalMode: "yolo" } }), extensions: extension ? [extension] : [], disableExtensionDiscovery: true,
    enableMCP: false, enableLsp: false, skipPythonPreflight: true, skills: [], rules: [], contextFiles: [], toolNames: ["bash", "wait"] });
  await initializeExtensions(session, { reportSendError: (action, error) => errors.push(action + ": " + error.message), reportRuntimeError: (error) => errors.push(String(error.error ?? error)) });
  const batches = [services.map((args) => ["bash", args]), [["bash", before], ["wait", {}]]];
  session.agent.streamFn = () => {
    if (batches.length === 1) beforeWait?.(session);
    const batch = batches.shift();
    const content = batch ? batch.map(([tool, args]) => ({ type: "toolCall", id: "c" + ++calls, name: tool, arguments: args })) : [{ type: "text", text: "end" }];
    const message = { role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), content, stopReason: batch ? "toolUse" : "stop",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const stream = createAssistantMessageEventStream();
    queueMicrotask(() => { stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: message.stopReason, message }); stream.end(); });
    return stream;
  };
  let started, timer, aborted = false, ms;
  session.subscribe((event) => {
    if (event.type === "tool_execution_end" && event.toolName === "bash" && batches.length === 0) { started = Date.now(); timer = setTimeout(() => { aborted = true; session.abort(); }, limitMs); }
    if (event.type === "tool_execution_end" && event.toolName === "wait") { ms = Date.now() - started; clearTimeout(timer); }
  });
  await prepare?.(session);
  await session.prompt("go");
  await session.waitForIdle();
  const messages = session.messages;
  const text = (m) => typeof m?.content === "string" ? m.content : (m?.content ?? []).map((part) => part.text ?? "").join("");
  const result = { ms, aborted, wait: text(messages.find((m) => m.toolName === "wait")), note: text(messages.find((m) => m.customType === "service-wait")), last: text(messages.at(-1)) };
  await session.dispose();
  return result;
}
const guard = createServiceWait({ capMs: 60000 });
// Visits another session and comes back, as the web does; the service stays up meanwhile.
const switches = [];
const switching = (pi) => guard({ on: (name, handler) => { if (name === "session_switch") switches.push(handler); pi.on(name, handler); }, sendMessage: (...args) => pi.sendMessage(...args) });
const visitOther = (session) => { for (const id of ["other", session.sessionManager.getSessionId()]) for (const handler of switches) handler({}, { sessionManager: { getSessionId: () => id }, clearTimer: clearTimeout }); };
// A subagent this session really messages. It streams until stopAt ms after that and never answers.
const peers = AgentRegistry.global();
const askPeer = (stopAt, progress) => async (session) => {
  const from = session.getAgentId(), peer = { isStreaming: true, hasPendingWake: false, hasQueuedIrcFrom: () => false, waitForIrcReplies: async () => {}, deliverIrcMessage: async () => "injected" };
  peers.unregister("Peer");
  peers.register({ id: "Peer", displayName: "Peer", kind: "sub", parentId: from, session: peer, status: "running" });
  const stop = () => { peer.isStreaming = false; peers.setStatus("Peer", "idle"); };
  // Sent once the run is open, as the model does.
  const off = session.subscribe((event) => { if (event.type !== "tool_execution_end" || event.toolName !== "bash") return; off();
    void (async () => { const receipt = await IrcBus.global().send({ from, to: "Peer", body: "?" });
      if (receipt.outcome === "failed") errors.push("send: " + receipt.error);
      if (progress) await IrcBus.global().send({ from: "Peer", to: from, body: "later", progress: true });
      if (IrcBus.global().unansweredSends(from, 0).length !== 1) errors.push("no open question");
      if (stopAt !== undefined) setTimeout(stop, stopAt); })(); });
};
const client = await daemonClient(), request = client.request;
// Only the guard's own lookup is slow: core passes a signal, and a real request obeys it.
const slowList = () => { client.request = async (op, signal) => { if (op.op === "list" && !signal) await new Promise((done) => setTimeout(done, 4000)); return request.call(client, op, signal); }; };
try {
  const cases = {
    before: { services: [SERVER], limitMs: 5000 },
    server: { extension: guard, services: [SERVER] },
    build: { extension: guard, services: [SERVER, { name: "build", command: "sleep 4" }] },
    notify: { extension: switching, beforeWait: visitOther, services: [{ name: "login", command: "echo up; sleep 4", ready: { log: "up", timeout: 20 }, notify: "Logged in" }] },
    job: { extension: guard, services: [SERVER], before: { command: "(sleep 4; echo JOB-DONE) &" } },
    reply: { extension: guard, services: [SERVER], limitMs: 4000, prepare: askPeer() },
    peerGone: { extension: guard, services: [SERVER], prepare: askPeer(0) },
    promiserGone: { extension: guard, services: [SERVER], prepare: askPeer(0, true) },
    peerEnds: { extension: guard, services: [SERVER], prepare: askPeer(4000) },
    cappedPeerEnds: { extension: createServiceWait({ capMs: 1500 }), services: [{ name: "build", command: "sleep 300" }], prepare: askPeer(4000) },
    capped: { extension: createServiceWait({ capMs: 1500 }), services: [{ name: "build", command: "sleep 300" }] },
    slowDaemon: { extension: createServiceWait({ capMs: 1500 }), services: [{ name: "build", command: "sleep 300" }], beforeWait: slowList },
  };
  const obs = {};
  for (const [name, options] of Object.entries(cases)) { obs[name] = await run(name, options); client.request = request; }
  console.log("OBS " + JSON.stringify({ ...obs, errors }));
} finally {
  await (await daemonClient()).request({ op: "shutdown" }).catch(() => {});
  auth.close();
}
process.exit(0);
`;

test("a wait held only by a ready server ends at once; builds, notify services, jobs and replies are still waited for", async () => {
  const root = mkdtempSync(join(homedir(), ".service-wait-"));
  try {
    const home = join(root, "home");
    mkdirSync(home);
    const child = Bun.spawn([process.execPath, "-e", SCRIPT], {
      cwd: EXTENSIONS, stdout: "pipe", stderr: "pipe",
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, OMP_DAEMON_DIR: join(root, "daemon"), SW_ROOT: root, SW_EXTENSION: join(EXTENSIONS, "service-wait.ts") },
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    const line = out.split("\n").find((item) => item.startsWith("OBS "));
    if (code !== 0 || !line) throw new Error(`exit ${code}\n${out.slice(-3000)}\n${err.slice(-3000)}`);
    const obs = JSON.parse(line.slice(4));
    expect(obs.errors).toEqual([]);
    // The hang itself: without the extension only the user's abort ends the wait.
    expect(obs.before).toMatchObject({ aborted: true, note: "" });

    expect(obs.server).toMatchObject({ aborted: false, wait: "Wait interrupted by message.", last: "end" });
    expect(obs.server.note).toContain("`server`");
    for (const name of ["build", "notify"]) {
      expect(obs[name]).toMatchObject({ aborted: false, note: "", last: "end" });
      expect(obs[name].ms).toBeGreaterThan(1500);
    }
    expect(obs.job).toMatchObject({ aborted: false, note: "" });
    expect(obs.job.wait).toContain("JOB-DONE");
    expect(obs.reply).toMatchObject({ aborted: true, note: "" });
    // A peer that ended its turn without answering no longer holds the wait, whether it stopped before or during it.
    for (const name of ["peerGone", "promiserGone", "peerEnds", "cappedPeerEnds"]) {
      expect(obs[name]).toMatchObject({ aborted: false, wait: "Wait interrupted by message.", last: "end" });
      expect(obs[name].note).toContain("No reply can come yet from `Peer`");
    }
    for (const name of ["peerGone", "promiserGone"]) expect(obs[name].ms).toBeLessThan(2500);
    for (const name of ["peerEnds", "cappedPeerEnds"]) expect(obs[name].ms).toBeGreaterThan(3500);
    for (const name of ["capped", "slowDaemon"]) {
      expect(obs[name]).toMatchObject({ aborted: false, last: "end" });
      expect(obs[name].note).toContain("No service you started finished");
      expect(obs[name].ms).toBeLessThan(3500);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
