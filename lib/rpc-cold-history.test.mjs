import { test, expect, spyOn } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The SDK caches its profile paths and CUELO shares the runtime between sessions.
test("RPC prompt inputs and compacted file history", async () => {
  if (!process.env.CUELO_COLD_HISTORY_CHILD) {
    const home = await mkdtemp(join(tmpdir(), "cuelo-cold-"));
    try {
      const child = Bun.spawn([process.execPath, "test", import.meta.path], {
        env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: join(home, ".omp", "agent"),
          CUELO_EXTERNAL_UPDATE_ROOT: home, CUELO_COLD_HISTORY_CHILD: "1", ANTHROPIC_BASE_URL: "http://127.0.0.1:1" },
        stdout: "pipe", stderr: "pipe",
      });
      const [code, out, err] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
      expect(code, out + err).toBe(0);
      expect(err).toContain("1 pass");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
    return;
  }
  const { AuthStorage } = await import("@oh-my-pi/pi-ai");
  const { ModelRegistry, Settings, SessionManager } = await import("@oh-my-pi/pi-coding-agent");
  const { startRpcSession, getRpcSessionInfos } = await import("./rpc-manager");
  const { buildSessionContext, getSessionEntries } = await import("./session-reader");
  const { projectTreeForResponse } = await import("./project-tree");
  const { createSessionRecallTool } = await import("./session-recall");
  const { updateUnansweredQuestions } = await import("./unanswered-questions");
  const { POST } = await import("../app/api/agent/unanswered/route");
  const { findToolResult, toolImageSources } = await import("../app/api/tool-image/tool-image-source");
  const { GET: detail } = await import("../app/api/sessions/[id]/route");
  const { GET: context } = await import("../app/api/sessions/[id]/context/route");
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  const cwd = join(process.env.HOME, "project");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(cwd, ".omp"), { recursive: true });
  await writeFile(join(cwd, ".omp/SYSTEM.md"), "Answer in amber.");
  await writeFile(join(cwd, ".omp/APPEND_SYSTEM.md"), "End in violet.");
  const authStorage = await AuthStorage.create(join(agentDir, "agent.db"));
  const provider = "anthropic", modelId = "claude-sonnet-5-5";
  authStorage.keys.setRuntime(provider, "fixture-key-no-network");
  const modelRegistry = new ModelRegistry(authStorage, join(agentDir, "models.yml"));
  const settings = Settings.isolated({ "memory.backend": "off", "skills.enabled": false, "providers.cacheWarming": "off", "includeWorkspaceTree": false });
  globalThis.__ompRuntimePromise = Promise.resolve({ agentDir, settings, authStorage, modelRegistry });
  const { session, realSessionId: id } = await startRpcSession("__new__cold", "", cwd, { initialModel: { provider, modelId } });
  try {
    await session.waitUntilReady();
    expect(session.inner.agent.state.systemPrompt.join("\n")).toMatch(/Answer in amber\.[\s\S]*End in violet\.[\s\S]*a2ui[\s\S]*createSurface/);
    const m = session.inner.sessionManager;
    const text = "Late answer to earlier question ask-1 [q1]. coldneedle " + "long history ".repeat(200);
    const data = Buffer.alloc(2048, 7).toString("base64");
    const user = m.appendMessage({ role: "user", content: text, timestamp: 1 });
    const assistant = m.appendMessage({ role: "assistant", content: [{ type: "text", text: "reply " + text }], providerPayload: { data },
      api: "anthropic-messages", provider, model: modelId, timestamp: 2, stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
    const tool = m.appendMessage({ role: "toolResult", toolCallId: "img", toolName: "read", isError: false,
      content: [{ type: "image", data, mimeType: "image/png" }], details: { text }, timestamp: 3 });
    const kept = m.appendMessage({ role: "user", content: "continue", timestamp: 4 });
    m.appendCompaction("summary", undefined, kept, 1000);
    await m.flush();
    const fields = [[user, "content"], [assistant, "content"], [assistant, "providerPayload"], [tool, "content"], [tool, "details"]];
    function checkCold(stage) {
      for (const [key, field] of fields) {
        const desc = Object.getOwnPropertyDescriptor(m.getEntry(key).message, field);
        expect(typeof desc?.get, `${stage}: ${key}.${field}`).toBe("function");
        expect("value" in desc).toBe(false);
      }
    }
    checkCold("compaction");
    const opened = spyOn(SessionManager, "open");
    const close = spyOn(SessionManager.prototype, "close");
    const entries = await getSessionEntries(session.sessionFile);
    const reopened = entries.find(e => e.id === tool).message;
    expect(typeof Object.getOwnPropertyDescriptor(reopened, "details").get).toBe("function");
    expect(reopened.details.text).toBe(text);
    const shown = buildSessionContext(m.getEntries(), m.getLeafId());
    expect(shown.messages.map(x => x.content)).toContain("continue");
    checkCold("context");
    expect(JSON.stringify(projectTreeForResponse(m.getTree()))).toContain("Late answer");
    checkCold("tree");
    expect(getRpcSessionInfos().find(s => s.id === id).firstMessage).toContain("coldneedle");
    checkCold("list");
    const image = [{ kind: "data", data }];
    expect(toolImageSources(m.getEntry(tool).message)).toEqual(image);
    expect(toolImageSources(await findToolResult(id, "img"))).toEqual(image);
    checkCold("images");
    const recall = createSessionRecallTool();
    const call = async params => JSON.parse((await recall.execute("recall", params, undefined, { sessionManager: m })).content[0].text);
    expect((await call({ query: "coldneedle" })).hits.map(hit => hit.entryId)).toContain(user);
    checkCold("search");
    expect(JSON.stringify(await call({ session_id: id, entry_id: user, radius: 0 }))).toContain("coldneedle");
    checkCold("read");
    updateUnansweredQuestions(items => {
      items.push({ id: "q1", sessionId: id, cwd, toolCallId: "ask-1", reason: "restart", createdAt: Date.now(), html: '<form><label>Note<input name="note"></label></form>' });
      return true;
    });
    const headers = { host: "localhost", "content-type": "application/json" };
    const admit = spyOn(session, "admitQuestionAnswer");
    const response = await POST(new Request("http://localhost/api/agent/unanswered", { method: "POST", headers,
      body: JSON.stringify({ id: "q1", action: "reply", data: { note: "answered" } }) }));
    expect(await response.json()).toEqual({ ok: true });
    expect(admit).not.toHaveBeenCalled();
    checkCold("duplicate answer");
    for (const [handler, suffix, expected] of [[detail, "", "continue"], [context, `/context?leafId=${tool}`, text]]) {
      const res = await handler(new Request(`http://localhost/api/sessions/${id}${suffix}`, { headers }), { params: Promise.resolve({ id }) });
      expect((await res.json()).context.messages.map(x => x.content)).toContain(expected);
      checkCold(suffix || "detail");
    }
    const { GET: events } = await import("../app/api/agent/[id]/events/route");
    for (const query of ["entries=1", "entriesOnly=1"]) {
      const request = new Request(`http://localhost/api/agent/${id}/events?${query}`, { headers, signal: AbortSignal.timeout(3000) });
      const stream = await events(request, { params: Promise.resolve({ id }) });
      const reader = stream.body.getReader();
      try {
        let frames = "";
        while (!frames.includes("session_snapshot")) {
          const { done, value } = await reader.read();
          if (done) break;
          frames += new TextDecoder().decode(value);
        }
        expect(frames).toContain("continue");
        checkCold(query);
      } finally {
        await reader.cancel();
      }
    }
    expect(close.mock.contexts).not.toContain(m);
    expect(close).toHaveBeenCalledTimes(1);
    const fork = await session.send({ type: "fork", entryId: kept });
    expect(fork.cancelled).toBe(false);
    const { PATCH } = await import("../app/api/sessions/[id]/route");
    const params = Promise.resolve({ id: fork.newSessionId });
    const url = `http://localhost/api/sessions/${fork.newSessionId}`;
    const renamed = await PATCH(new Request(url, { headers, method: "PATCH", body: JSON.stringify({ name: "Branch" }) }), { params });
    expect(renamed.status).toBe(200);
    expect((await (await detail(new Request(url, { headers }), { params })).json()).info.name).toBe("Branch");
    expect((await context(new Request(`${url}/context`, { headers }), { params })).status).toBe(200);
    expect(toolImageSources(await findToolResult(fork.newSessionId, "img"))).toEqual(image);
    // The live wrapper may also finish disposing during the file reads.
    for (const { value } of opened.mock.results) {
      const manager = await value;
      expect(close.mock.contexts.filter(owner => owner === manager)).toHaveLength(1);
    }
    opened.mockRestore();
    close.mockRestore();
  } finally {
    await session.shutdown();
    authStorage.close();
  }
}, 30000);
