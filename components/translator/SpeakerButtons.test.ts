import { expect, test } from "bun:test";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SpeakerButtons } from "./SpeakerButtons";
import { findTranslatorLanguage } from "@/lib/translator-languages";
import type { GeminiSpeaker } from "@/lib/interpreter-gemini/direction";

const mine = findTranslatorLanguage("ko")!, theirs = findTranslatorLanguage("ja")!;
const props = (overrides: Partial<Parameters<typeof SpeakerButtons>[0]> = {}) => ({
  visible: true, mine, theirs, speaker: "me" as GeminiSpeaker, label: "speaker",
  sideLabel: (side: GeminiSpeaker) => (side === "me" ? "Me" : "Them"), onSelect: () => {}, ...overrides,
});

/** The rendered buttons as React elements, so their real onClick handlers can be pressed. */
function buttons(tree: ReactNode): ReactElement<{ "data-speaker": GeminiSpeaker; "aria-pressed": boolean; onClick: () => void }>[] {
  if (!isValidElement<{ children?: ReactNode; "data-speaker"?: GeminiSpeaker }>(tree)) return [];
  const own = tree.props["data-speaker"] ? [tree as never] : [];
  const children = ([] as ReactNode[]).concat(tree.props.children ?? []);
  return [...own, ...children.flatMap(buttons)];
}

test("hidden unless the fast call is live", () => {
  expect(SpeakerButtons(props({ visible: false }))).toBeNull();
});

test("Me shows my language, Them shows theirs, and the current speaker is pressed", () => {
  const html = renderToStaticMarkup(createElement(SpeakerButtons, props({ speaker: "them" })));
  expect(html).toMatch(/aria-pressed="false" data-speaker="me">Me: <span lang="ko-KR">한국어<\/span>/);
  expect(html).toMatch(/aria-pressed="true" data-speaker="them">Them: <span lang="ja-JP">日本語<\/span>/);
});

test("clicking each rendered button selects its own side", () => {
  const chosen: GeminiSpeaker[] = [];
  const rendered = buttons(SpeakerButtons(props({ onSelect: (side) => chosen.push(side) })));
  expect(rendered.map((button) => [button.props["data-speaker"], button.props["aria-pressed"]])).toEqual([["me", true], ["them", false]]);
  rendered[1].props.onClick();
  rendered[0].props.onClick();
  expect(chosen).toEqual(["them", "me"]);
});
