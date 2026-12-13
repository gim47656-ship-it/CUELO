import { describe, expect, test } from "bun:test";
import { suggestNext, type SuggestDeps } from "../prompt-suggestion";

const ctx = { cwd: "/x" } as never;
function deps(direct: string | undefined | null, agyText: string | null, primary: string | undefined = "openai-codex/gpt-6.1-terra") {
  const calls: string[] = [];
  const roles: Record<string, string | undefined> = { promptSuggest: primary, promptSuggestFallback: "agy/gemini-4-neon-low" };
  const d: SuggestDeps = {
    role: async (_cwd, role) => roles[role],
    account: async () => "pinned@example.com",
    direct: async (role) => { calls.push(`direct:${role}`); return direct; },
    agy: async (options) => {
      calls.push(`agy:${options.model}`);
      return agyText === null ? { ok: false, kind: "timeout", message: "t" } : { ok: true, model: options.model, text: agyText, durationMs: 1 };
    },
  } as SuggestDeps;
  return { d, calls };
}
const run = (d: SuggestDeps) => suggestNext("p", ctx, new AbortController().signal, d);

describe("suggestNext order", () => {
  test("a direct primary answers without calling the agy fallback", async () => {
    const { d, calls } = deps("커밋해줘", "x");
    expect(await run(d)).toBe("커밋해줘");
    expect(calls).toEqual(["direct:promptSuggest"]);
  });
  test("a SKIP from the primary is no suggestion, not a failure", async () => {
    const { d, calls } = deps(undefined, "x");
    expect(await run(d)).toBeUndefined();
    expect(calls).toEqual(["direct:promptSuggest"]);
  });
  test("a failing primary falls back to agy once", async () => {
    const { d, calls } = deps(null, "배포해줘");
    expect(await run(d)).toBe("배포해줘");
    expect(calls).toEqual(["direct:promptSuggest", "agy:gemini-4-neon-low"]);
  });
  test("no promptSuggest role turns the feature off", async () => {
    const { d, calls } = deps("x", "x", "");
    expect(await run(d)).toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe("suggestNext failures", () => {
  test("cancellation during role or account lookup prevents model dispatch", async () => {
    for (const stage of ["role", "account"]) {
      const c = new AbortController();
      const { d, calls } = deps(null, "fallback");
      if (stage === "role") d.role = async () => { c.abort(); return "openai-codex/gpt-6.1-terra"; };
      else d.account = async () => { c.abort(); return undefined; };
      await expect(suggestNext("p", ctx, c.signal, d)).rejects.toBeDefined();
      expect(calls).toEqual(stage === "role" ? [] : ["direct:promptSuggest"]);
    }
  });

  test("a primary that throws still reaches the fallback", async () => {
    const { d, calls } = deps(null, "fallback");
    d.direct = async () => { throw new Error("model lookup failed"); };
    expect(await run(d)).toBe("fallback");
    expect(calls).toEqual(["agy:gemini-4-neon-low"]);
  });
  test("an abort during the fallback rejects instead of looking like no suggestion", async () => {
    const { d } = deps(null, null);
    const c = new AbortController();
    const agy = d.agy;
    d.agy = (options) => { c.abort(); return agy(options); };
    await expect(suggestNext("p", ctx, c.signal, d)).rejects.toBeDefined();
  });
});
