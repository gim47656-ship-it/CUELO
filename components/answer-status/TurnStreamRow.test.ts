import assert from "node:assert/strict";
import { test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TurnStreamRow, TurnSelectionContext } from "./TurnInspector";
import { I18nProvider } from "../../hooks/useI18n";
import { summarizeRequest } from "../../lib/answer-status/turn-summary";
import { deriveWorkFlow } from "../../lib/answer-status/work-flow";
import { ToolCallRevealContext } from "../tool-call-reveal";


const summary = {
  ...summarizeRequest([], new Map(), 0, 0),
  remaining: [{ phase: "검증", content: "화면 확인", status: "pending" as const, blocker: null }],
  latest: true,
};

function render(shown: boolean) {
  const value = { selected: null, shown, select: () => {} };
  return renderToStaticMarkup(createElement(I18nProvider, null,
    createElement(TurnSelectionContext.Provider, { value },
      createElement(TurnStreamRow, { summary, turnKey: 1 }))));
}

test("the stream shows one result row while 이번 턴 is on screen", () => {
  const html = render(true);
  assert.match(html, /class="turn-row"/);
  assert.doesNotMatch(html, /turn-inline/);
});

test("the stream shows the full turn card while 이번 턴 is not on screen", () => {
  const html = render(false);
  assert.match(html, /class="turn-inline"/);
  assert.match(html, /turn-metrics/);
  assert.match(html, /화면 확인/);
  assert.doesNotMatch(html, /class="turn-row"/);
});

test("a later lookup cannot hide a CI result in the compact row or selected stage", () => {
  const watch = { type: "toolCall" as const, toolCallId: "watch", toolName: "bash", input: { command: "gh run watch 42 --exit-status" } };
  const lookup = { ...watch, toolCallId: "lookup", input: { command: "gh run list -w release.yml" } };
  const result = (toolCallId: string, exitCode: number) => ({
    role: "toolResult" as const, toolCallId, toolName: "bash", content: [], details: { exitCode }, isError: exitCode !== 0,
  });
  for (const code of [0, 1]) {
    const flow = deriveWorkFlow([watch, lookup], new Map([["watch", result("watch", code)], ["lookup", result("lookup", 0)]]));
    const value = { ...summary, flow, remaining: null };
    const renderTurn = (shown: boolean) => renderToStaticMarkup(createElement(I18nProvider, null,
      createElement(ToolCallRevealContext.Provider, { value: () => {} },
        createElement(TurnSelectionContext.Provider, { value: { selected: null, shown, select: () => {} } },
          createElement(TurnStreamRow, { summary: value, turnKey: 1 })))));
    const row = renderTurn(true);
    const full = renderTurn(false);
    assert.match(row, code ? /CI failed/ : /CI passed/);
    assert.match(full, code ? /data-stage="ci" data-state="failed"[^>]*>.*?data-tone="failed">failed</ : /data-stage="ci" data-state="done"[^>]*>.*?data-tone="passed">passed</);
    assert.equal(full.includes("View failure log"), code !== 0);
    assert.doesNotMatch(full, /<dt>Left<\/dt>/, "no recorded todo is not zero remaining");
  }
});

test("a failed check counts once, separately from an inconclusive command", () => {
  const calls = ["bun test orders.test.ts", "bun test orders.test.ts | tail -2"].map((command, i) => ({
    type: "toolCall" as const, toolCallId: String(i), toolName: "bash", input: { command },
  }));
  const flow = deriveWorkFlow(calls, new Map(calls.map(({ toolCallId }, i) => [toolCallId, {
    role: "toolResult" as const, toolName: "bash", toolCallId, details: { exitCode: 1 - i }, isError: i === 0, content: [],
  }])));
  const html = renderToStaticMarkup(createElement(I18nProvider, null,
    createElement(TurnSelectionContext.Provider, { value: { selected: null, shown: true, select: () => {} } },
      createElement(TurnStreamRow, { summary: { ...summary, flow, remaining: null }, turnKey: 1 }))));
  assert.match(html, /2 checks · 1 failed/);
  assert.match(html, /1 verdict not confirmed/);
  assert.doesNotMatch(html, /1 unverified/);
});
