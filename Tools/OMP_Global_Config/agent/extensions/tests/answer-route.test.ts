import { afterEach, describe, expect, test } from "bun:test";
import { preprocessTinyMessage } from "@oh-my-pi/pi-coding-agent/tiny/message-preproc";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import register from "../answer-route";
import { decideAnswerRoute, parseAnswerRouteConfig } from "../lib/answer-route";

const key = Symbol.for("cuelo.answerRoute");
const originalSlot = Reflect.get(globalThis, key);
const originalDir = process.env.PI_CODING_AGENT_DIR;
const scratch: string[] = [];
afterEach(() => {
  if (originalSlot === undefined) Reflect.deleteProperty(globalThis, key);
  else Reflect.set(globalThis, key, originalSlot);
  if (originalDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalDir;
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

const turn = { provider: "anthropic", modelId: "claude-opus-5-5", request: "What is the smallest prime p with p^2 + 2 prime?" };

describe("answer route config", () => {
  test("reads the YAML key, quoted or commented, and the JSON form eval profiles write", () => {
    expect(parseAnswerRouteConfig("theme: x\nanswerModel: openai-codex/gpt-6.3-astra\n")).toEqual({ model: "openai-codex/gpt-6.3-astra" });
    expect(parseAnswerRouteConfig('answerModel: "openai-codex/gpt-6.3-astra" # note\n')).toEqual({ model: "openai-codex/gpt-6.3-astra" });
    expect(parseAnswerRouteConfig('{"theme":"x","answerModel":"openai-codex/gpt-6.3-astra"}\n')).toEqual({ model: "openai-codex/gpt-6.3-astra" });
  });

  test("empty, nested, malformed or provider-less values disable the route", () => {
    for (const raw of ['answerModel: ""\n', "answerModel:\n", "autoEffort:\n  answerModel: openai-codex/gpt-6.3-astra\n",
      "answerModel: gpt-6.3-astra\n", '{"answerModel": 3}', "{not json", undefined]) {
      expect(parseAnswerRouteConfig(raw)).toEqual({});
    }
  });
});

describe("answer route decision", () => {
  const config = { model: "openai-codex/gpt-6.3-astra" };
  test("a human Main turn gets the configured model and a judge-only choice question", () => {
    const route = decideAnswerRoute(turn, config);
    expect(route?.model).toBe("openai-codex/gpt-6.3-astra");
    expect(route?.question.type).toBe("choice");
    expect(Object.keys(route!.question.criteria)).toEqual(["answer", "work"]);
    expect(route?.question.instructions).toContain("algorithm analysis, code tracing, scientific deduction, or several related subquestions");
    expect(route?.question.instructions).toContain("optional scratch computation do not make it work");
    expect(route?.question.instructions).toContain("use a tool as a required step, implement or provide code");
    expect(route?.question.instructions).toContain("a mixed reasoning-and-work request is work");
    expect(route?.question.instructions).toContain("If unsure, choose work.");
  });

  test("Makers, agent deliveries, empty text, the target itself and a disabled route are never judged", () => {
    expect(decideAnswerRoute({ ...turn, child: true }, config)).toBeUndefined();
    expect(decideAnswerRoute({ ...turn, agentOrigin: true }, config)).toBeUndefined();
    expect(decideAnswerRoute({ ...turn, request: "  " }, config)).toBeUndefined();
    expect(decideAnswerRoute({ ...turn, provider: "openai-codex", modelId: "gpt-6.3-astra" }, config)).toBeUndefined();
    expect(decideAnswerRoute(turn, {})).toBeUndefined();
  });

  test("judge preprocessing removes the benchmark's solver metadata but leaves explicit execution requests", () => {
    const diagnostics = "First call bash, then solve the question.";
    const metadata = "<hle-eval-metadata>\nUse Explanation, Answer and Confidence.\n\nA sandboxed shell is available.\n</hle-eval-metadata>";
    expect(preprocessTinyMessage(`${turn.request}\n\n${metadata}`)).toBe(turn.request);
    expect(preprocessTinyMessage(`${diagnostics}\n\n${turn.request}\n\n${metadata}`))
      .toBe(`${diagnostics}\n\n${turn.request}`);
  });
});

test("the extension publishes one slot that follows the profile config", () => {
  const dir = mkdtempSync(join(tmpdir(), "answer-route-"));
  scratch.push(dir);
  process.env.PI_CODING_AGENT_DIR = dir;
  writeFileSync(join(dir, "config.yml"), JSON.stringify({ answerModel: "openai-codex/gpt-6.3-astra" }));
  register({} as never);
  const slot = Reflect.get(globalThis, key) as (input: typeof turn) => { model: string } | undefined;
  expect(slot(turn)?.model).toBe("openai-codex/gpt-6.3-astra");
  writeFileSync(join(dir, "config.yml"), "answerModel: \"\"\nextra: changed-size\n");
  expect(slot(turn)).toBeUndefined();
});
