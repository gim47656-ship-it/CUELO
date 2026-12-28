import { describe, expect, test } from "bun:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { SessionManager } from "@oh-my-pi/pi-coding-agent";
import { SENT_TEXT_TYPE, sentText } from "../lib/sent-text";

const opus = getBundledModel("anthropic", "claude-opus-5-6");
const astra = getBundledModel("openai-codex", "gpt-6.3-astra");
const MINUTE = 60_000;

function conversation() {
  const manager = SessionManager.inMemory("/tmp");
  return {
    manager,
    reply(minutesAgo: number, model = opus, cached = 9000) {
      const timestamp = Date.now() - minutesAgo * MINUTE;
      manager.appendMessage({ role: "user", content: "fixture", timestamp });
      return manager.appendMessage({
        role: "assistant", content: [{ type: "text", text: "ok" }], api: model.api, provider: model.provider, model: model.id, stopReason: "stop", timestamp,
        usage: { input: 1, output: 1, cacheRead: cached, cacheWrite: 0, totalTokens: 2 + cached, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      });
    },
    /** One process: the text a release ships, and what the next turn is sent. */
    release(fresh: string, model = opus) {
      let reload!: () => void;
      const app = { diskFull: false, reload: () => reload(), turn: () => sent({ model, sessionManager: manager }, "guidance", [fresh])[0] };
      const appendEntry = (type: string, data: unknown) => {
        if (app.diskFull) throw new Error("ENOSPC");
        manager.appendCustomEntry(type, data);
      };
      const sent = sentText({ on: (_name: string, fn: () => void) => { reload = fn; }, appendEntry } as never);
      return app;
    },
    recorded: () => manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === SENT_TEXT_TYPE).length,
  };
}

describe("the instruction text of a running conversation", () => {
  test("survives releases while the cache is warm and is recorded once", () => {
    const c = conversation();
    expect(c.release("old").turn()).toBe("old");
    c.reply(1);
    expect(c.release("new").turn()).toBe("old");
    c.reply(50);
    expect(c.release("newer").turn()).toBe("old");
    expect(c.recorded()).toBe(1);
  });

  const cases: Array<[string, (c: ReturnType<typeof conversation>) => void, typeof opus?]> = [
    ["an hour without a reply", (c) => { c.reply(61); }],
    ["a compaction since the last reply", (c) => { c.manager.appendCompaction("summary", undefined, c.reply(1), 100); }],
    ["only another model's replies", (c) => { c.reply(1, astra); }],
    ["replies that never used the cache", (c) => { c.reply(1, opus, 0); }],
    ["a model with a five-minute cache", (c) => { c.reply(6, astra); }, astra],
  ];
  test.each(cases)("is replaced after %s", (_name, since, model = opus) => {
    const c = conversation();
    c.release("old", model).turn();
    since(c);
    const next = c.release("new", model);
    expect(next.turn()).toBe("new");
    expect(next.turn()).toBe("new");
    expect(c.recorded()).toBe(2);
  });

  test("is replaced by an explicit reload even while the cache is warm", () => {
    const c = conversation();
    c.release("old").turn();
    c.reply(1);
    const next = c.release("new");
    expect(next.turn()).toBe("old");
    next.reload();
    expect(next.turn()).toBe("new");
  });

  test("does not come back after a turn that could not record its replacement", () => {
    const c = conversation();
    c.release("old").turn();
    c.reply(61);
    const next = c.release("new");
    next.diskFull = true;
    expect(next.turn()).toBe("new");
    next.diskFull = false;
    c.reply(1);
    expect(next.turn()).toBe("new");
    expect(c.recorded()).toBe(2);
  });
});
