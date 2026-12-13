import assert from "node:assert/strict";
import test from "node:test";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { withOpusBuildBudget } from "./opus-budget.ts";

const opus = getBundledModel("anthropic", "claude-opus-5-5");
const astra = getBundledModel("openai-codex", "gpt-6.3-astra");
const request = { role: "user", content: [{ type: "text", text: "명세대로 여러 파일로 구현해 줘" }] };
const context = { messages: [request], tools: [{ name: "write" }] };
const options = Object.freeze({ reasoning: "high" });
const dispatch = withOpusBuildBudget((model, context, options) => ({ model, context, options }));

test("a large Opus implementation retains high and its budget does not follow a switch to Astra", () => {
  for (const model of [astra, opus, astra]) {
    const sent = dispatch(model, context, options);
    assert.equal(sent.model, model);
    assert.equal(sent.context, context);
    if (model === astra) assert.equal(sent.options, options);
    else assert.deepEqual(sent.options, { reasoning: "high", taskBudget: { type: "tokens", total: 35000 } });
  }
});

test("current request, provider and caller options take precedence", () => {
  for (const content of ["implement a multi-module parser", "Build per specification"]) {
    const turn = { ...context, messages: [{ role: "user", content }, { role: "toolResult", toolName: "read" }] };
    assert.equal(dispatch(opus, turn, options).options.taskBudget.total, 35000);
  }
  for (const model of [{ ...opus, provider: "other" }, { ...opus, baseUrl: "https://api.anthropic.com.example.org" }, { ...opus, id: "claude-sonnet-5-5" }]) {
    assert.equal(dispatch(model, context, options).options, options);
  }
  for (const message of [{ role: "user", content: "버튼 구현" }, { ...request, synthetic: true }, { ...request, attribution: "agent" }]) {
    assert.equal(dispatch(opus, { ...context, messages: [request, message] }, options).options, options);
  }
  assert.equal(dispatch(opus, { ...context, tools: [] }, options).options, options);
  for (const custom of [{ reasoning: "max" }, { ...options, forceReasoningOff: true }, { ...options, taskBudget: { type: "tokens", total: 80000 } }]) {
    assert.equal(dispatch(opus, context, custom).options, custom);
  }
});
