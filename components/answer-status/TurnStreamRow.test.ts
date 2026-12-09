import assert from "node:assert/strict";
import { test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TurnStreamRow, TurnSelectionContext } from "./TurnInspector";
import { I18nProvider } from "../../hooks/useI18n";
import { summarizeRequest } from "../../lib/answer-status/turn-summary";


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
