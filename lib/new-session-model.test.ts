import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/thinking/levels";
import characterVoice from "../Tools/OMP_Global_Config/agent/extensions/character-voice";
import { readUsageQuota } from "../Tools/OMP_Global_Config/agent/extensions/lib/anthropic-quota";
import { selectNewSessionModel } from "./new-session-model";
import type { ModelScopeResult } from "./model-scope";

const opus = { provider: "anthropic", id: "claude-opus-5-5" } as ModelScopeResult["visible"][number];
const fable = { provider: "anthropic", id: "claude-fable-5-2" } as ModelScopeResult["visible"][number];
const sol = { provider: "openai-codex", id: "gpt-6-astra" } as ModelScopeResult["visible"][number];
const scope = { visible: [opus, fable, sol], scopedModels: [], thinkingLevelPins: {}, warnings: [] } as ModelScopeResult;
const fresh = { hasExistingMessages: false, defaultModel: { provider: opus.provider, modelId: opus.id } };

describe("New session model selection", () => {
  test("a fresh unpinned session starts on the configured default model", () => {
    const selected = selectNewSessionModel(scope, fresh);
    expect(selected.model).toBe(opus);
    expect(selected).not.toHaveProperty("notice");
  });

  test("no quota observation can change the start model", () => {
    // 2026-11-11: the selector no longer reads account usage at all, so nothing the usage service
    // reports — over-share, exhausted, disabled or unavailable — moves a fresh session.
    const selected = selectNewSessionModel(scope, fresh);
    expect(selected.model).toBe(opus);
    expect(selected.scopedModels).toEqual([]);
  });

  test("the quota reader parses the reference numbers the panel shows, in-process first and over the web route otherwise", async () => {
    // Quota display and Maker routing keep reading this adapter; only the model-switch rule is gone.
    const usage = { reports: [9, 11].map((credentialId) => ({
      provider: "anthropic", credentialId,
      limits: [{ id: "anthropic:7d", scope: { windowId: "7d", shared: true },
        daySlot: { usedPct: 15, quotaPct: 14.29, slotsLeft: 7, quality: "exact", paceOver: true } }],
    })) };
    let locked = false;
    const paths: string[] = [];
    const server = Bun.serve({ port: 0, fetch: (request) => {
      paths.push(new URL(request.url).pathname);
      return locked ? new Response("{}", { status: 401 }) : Response.json(usage);
    } });
    const previous = process.env.PORT;
    const hooks = globalThis as { __cueloReadUsage?: () => Promise<{ status: number; body: string }> };
    process.env.PORT = String(server.port);
    const limitsOf = (quota: Awaited<ReturnType<typeof readUsageQuota>>) => (quota.state === "observed"
      ? quota.providers.anthropic!.map((account) => account.limits[0]!) : [])
      .map((limit) => [limit.windowId, limit.shared, limit.daySlot?.usedPct, limit.daySlot?.quotaPct,
        limit.daySlot?.slotsLeft, limit.daySlot?.quality, limit.daySlot?.paceOver]);
    const expected = [["7d", true, 15, 14.29, 7, "exact", true], ["7d", true, 15, 14.29, 7, "exact", true]];
    try {
      // Outside the server process the reader asks the web route on PORT.
      const overHttp = await readUsageQuota(["anthropic"]);
      expect(overHttp.state).toBe("observed");
      expect(limitsOf(overHttp)).toEqual(expected);
      expect(paths).toEqual(["/api/sidecars/resource/usage"]);

      // A password-locked server refuses the anonymous loopback request; the reader reports it as unavailable.
      locked = true;
      const refused = await readUsageQuota(["anthropic"]);
      expect(refused).toMatchObject({ state: "unavailable", reason: "usage HTTP 401" });

      // Inside the server process the reader calls the server's own reader and sends no request.
      let reads = 0;
      hooks.__cueloReadUsage = async () => { reads += 1; return { status: 200, body: JSON.stringify(usage) }; };
      const inProcess = await readUsageQuota(["anthropic"]);
      expect(limitsOf(inProcess)).toEqual(expected);
      expect(paths).toHaveLength(2);
      // A caller that already gave up does not start the server's read.
      const cancelled = await readUsageQuota(["anthropic"], AbortSignal.abort());
      expect(cancelled.state).toBe("unavailable");
      expect(reads).toBe(1);
    } finally {
      delete hooks.__cueloReadUsage;
      if (previous === undefined) delete process.env.PORT;
      else process.env.PORT = previous;
      server.stop(true);
    }
  });

  test("an explicit request, a resumed transcript and a child keep their own choice", () => {
    const requested = selectNewSessionModel(scope, {
      ...fresh,
      requestedModel: { provider: fable.provider, modelId: fable.id },
    });
    expect(requested.model).toBe(fable);

    // A conversation that already has messages carries the transcript's model and level.
    const resumed = selectNewSessionModel(scope, { ...fresh, hasExistingMessages: true });
    expect(resumed.model).toBeUndefined();
    expect(resumed.thinkingLevel).toBeUndefined();

    // A child passes its own model the same way an explicit request does.
    const child = selectNewSessionModel(scope, {
      hasExistingMessages: false,
      requestedModel: { provider: sol.provider, modelId: sol.id },
    });
    expect(child.model).toBe(sol);
  });

  test("an unavailable explicit request still fails loudly instead of silently falling back", () => {
    expect(() => selectNewSessionModel(scope, {
      ...fresh,
      requestedModel: { provider: "anthropic", modelId: "claude-nonexistent" },
    })).toThrow("Model is not available in the enabled scope");
  });

  test("the default role's thinking pin applies unless the caller names a level", () => {
    const xhigh = parseConfiguredThinkingLevel("xhigh")!;
    const high = parseConfiguredThinkingLevel("high")!;
    const scoped = (model: ModelScopeResult["visible"][number], level: typeof xhigh) =>
      ({ model, thinkingLevel: level }) as ModelScopeResult["scopedModels"][number];
    const pinned = { ...scope, scopedModels: [scoped(opus, xhigh)] } as ModelScopeResult;
    expect(selectNewSessionModel(pinned, fresh).thinkingLevel).toBe(xhigh);
    expect(selectNewSessionModel(pinned, { ...fresh, defaultThinkingLevel: high }).thinkingLevel).toBe(high);
    expect(selectNewSessionModel(pinned, { ...fresh, thinkingLevel: high }).thinkingLevel).toBe(high);
  });

  test("the selected Opus session still runs as the default-role voice, not YUKI", async () => {
    const selected = selectNewSessionModel(scope, fresh);
    type StartHandler = (event: { prompt: string; systemPrompt: string[] }, ctx: unknown) => Promise<{ systemPrompt: string[] }>;
    const handlers = new Map<string, StartHandler>();
    // The voice extension reads the office character roster from the agent dir. An empty one keeps this
    // check on the default characters on a PC whose real profile has a roster.
    const agentDir = mkdtempSync(join(tmpdir(), "new-session-voice-"));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    try {
      characterVoice({ on: (name: string, fn: StartHandler) => handlers.set(name, fn) } as never);
      const ctx = { model: selected.model, sessionManager: { getSessionId: () => "new-default" } };
      const started = await handlers.get("before_agent_start")!({ prompt: "hello", systemPrompt: ["base"] }, ctx);
      // The day-share override used to hand this session YUKI. Any other alias is fine here:
      // which Anthropic character a seat maps to is profile state, not this selector's decision.
      expect(started.systemPrompt.join("\n")).toContain("<character-voice alias=");
      expect(started.systemPrompt.join("\n")).not.toContain('alias="YUKI(유키)"');
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});

describe("New session quota guard", () => {
  // Other suites replace React's effects with a process-wide mock. Mount in a clean module registry.
  if (!process.env.CUELO_QUOTA_GUARD_DOM) {
    test("auto selection, undo and manual choices in a real React root", async () => {
      const child = Bun.spawn([process.execPath, "test", "-t", "New session quota guard", import.meta.path], {
        env: { ...process.env, CUELO_QUOTA_GUARD_DOM: "1" }, stdout: "pipe", stderr: "pipe",
      });
      const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
      expect(code, out + err).toBe(0);
      expect(err).toContain("3 pass");
    });
    return;
  }

  type Selected = { provider: string; modelId: string; oauthPosition?: number; alias?: string };
  const weekly = (provider: string, oauthPosition: number, left: number) => ({
    provider, oauthPosition, limits: [{ id: "7d", scope: { windowId: "7d" }, amount: { usedFraction: 1 - left / 100 }, window: {} }],
  });
  const claudeLow = [weekly("anthropic", 0, 0), weekly("anthropic", 1, 0), weekly("openai-codex", 0, 90), weekly("openai-codex", 1, 90)];
  const codexLow = [weekly("anthropic", 0, 90), weekly("anthropic", 1, 90), weekly("openai-codex", 0, 0), weekly("openai-codex", 1, 0)];

  /** Mount the real hook on a stand-in for the draft's model/account selection. */
  async function withGuard(
    options: { start: Selected; reports: typeof claudeLow; auto?: boolean; automaticModel?: boolean },
    run: (view: { calls: { preset: Selected; automatic: boolean }[]; text: () => string; click: (label: RegExp) => Promise<void> }) => Promise<void>,
  ) {
    const { installDom, settle } = await import("./test-dom");
    const dom = installDom();
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("{}", { status: 503 })) as unknown as typeof fetch;
    try {
      const { createElement, useCallback, useState } = await import("react");
      const { createRoot } = await import("react-dom/client");
      const { I18nProvider } = await import("@/hooks/useI18n");
      const { useNewSessionQuotaGuard } = await import("@/components/chat-input/NewSessionQuotaGuard");
      if (options.auto) localStorage.setItem("omp-web:quota-guard-auto-opus", "1");
      const calls: { preset: Selected; automatic: boolean }[] = [];
      const Harness = () => {
        const [model, setModel] = useState(options.start);
        const select = useCallback(async (preset: Selected, automatic = false) => {
          calls.push({ preset, automatic });
          setModel(preset);
          return true;
        }, []);
        return useNewSessionQuotaGuard({
          eligible: true, provider: model.provider, modelId: model.modelId,
          automaticModel: options.automaticModel ?? true, reports: options.reports, select,
        }).banner;
      };
      const root = createRoot(document.body.appendChild(document.createElement("div")));
      await settle(() => root.render(createElement(I18nProvider, null, createElement(Harness))));
      try {
        await run({
          calls,
          text: () => document.body.textContent ?? "",
          click: (label) => settle(() => {
            const button = [...document.querySelectorAll("button")].find((node) => label.test(node.textContent ?? ""));
            if (!button) throw new Error(`No button matching ${label}: ${document.body.textContent}`);
            button.click();
          }),
        });
      } finally {
        await settle(() => root.unmount());
      }
    } finally {
      globalThis.fetch = realFetch;
      await dom.restore();
    }
  }
  const opusStart = { provider: "anthropic", modelId: "claude-opus-5-6" };
  const codexStart = { provider: "openai-codex", modelId: "gpt-6.3-astra" };

  test("a Claude start switches to Codex once and undo restores Opus without an account pin", async () => {
    await withGuard({ start: opusStart, reports: claudeLow, auto: true }, async ({ calls, text, click }) => {
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ automatic: true, preset: { provider: "openai-codex" } });
      expect(text()).toContain("Claude limit nearly reached. Selected");
      await click(/Revert to Opus 5\.6/);
      expect(calls).toHaveLength(2);
      expect(calls[1]).toEqual({ automatic: false, preset: { alias: "Opus 5.6", ...opusStart } });
      expect(calls[1]!.preset).not.toHaveProperty("oauthPosition");
      expect(text()).toBe("");
    });
  });

  test("a Codex start still switches to Claude and undo returns to YUKI", async () => {
    await withGuard({ start: codexStart, reports: codexLow, auto: true }, async ({ calls, text, click }) => {
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ automatic: true, preset: { provider: "anthropic" } });
      expect(text()).toContain("Codex limit nearly reached. Selected");
      await click(/Revert to YUKI/);
      expect(calls[1]!.preset).toMatchObject({ provider: "openai-codex", oauthPosition: 0 });
    });
  });

  test("the setting off or an explicit model only offers the switch", async () => {
    for (const options of [{ auto: false }, { auto: true, automaticModel: false }]) {
      await withGuard({ start: opusStart, reports: claudeLow, ...options }, async ({ calls, text }) => {
        expect(calls).toEqual([]);
        expect(text()).toContain("2 of 2 Claude accounts exhausted or blocked / Codex ");
      });
    }
  });
});
