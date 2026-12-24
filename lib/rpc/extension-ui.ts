import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import type { ExtensionUISelectItem } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionAskDialogQuestion, ExtensionAskDialogResult, ExtensionUiRequest, ExtensionUiResponse } from "../types";
import { type HeadlessCustomUi } from "../custom-ui-terminal";

/** `extension_ui_input` data a timed ask dialog sends while the user is choosing or typing (components/ChatWindow.tsx). */
export const EXTENSION_UI_ACTIVITY = "activity";

/**
 * Result for an ask whose deadline passed with no answer: each question takes its recommended option,
 * marked `timedOut` so the tool reports an auto-selection rather than a user choice. The SDK only arms
 * the deadline when every question carries a valid recommendation; anything else stays a cancellation.
 */
export function timedOutAskResult(questions: ExtensionAskDialogQuestion[]): ExtensionAskDialogResult | undefined {
  const results = [];
  for (const question of questions) {
    const recommended = question.recommended === undefined ? undefined : question.options[question.recommended];
    if (!recommended) return undefined;
    results.push({
      id: question.id,
      question: question.question,
      options: question.options.map((option) => option.label),
      multi: question.multi ?? false,
      selectedOptions: [recommended.label],
      timedOut: true,
    });
  }
  return { kind: "submit", results };
}

/** Select options as clients read them: labels, which are also the answers, and any descriptions at the same index. */
export function selectRequestOptions(items: ExtensionUISelectItem[]): { options: string[]; optionDetails?: { description?: string }[] } {
  const options = items.map((item) => typeof item === "string" ? item : item.label);
  if (!items.some((item) => typeof item !== "string" && item.description)) return { options };
  return { options, optionDetails: items.map((item) => typeof item !== "string" && item.description ? { description: item.description } : {}) };
}

export type PendingUiResponse = {
  resolve: (response: ExtensionUiResponse) => void | Promise<void>;
  cancel: () => void;
  /**
   * Restart the timeout on user activity; only timed asks that auto-select have it. A timed form passes
   * the values the browser reports with it (the text after `ASK_FORM_ACTIVITY_PREFIX`).
   */
  activity?: (payload?: string) => void;
};

export type ActiveCustomUi = {
  readonly view: HeadlessCustomUi;
  close(): void;
};

export type ExtensionUiRequestBody = Record<string, unknown> & {
  method: ExtensionUiRequest["method"];
  timeout?: number;
  expiresAt?: number;
};

export type ExtensionBindingOptions = {
  forceEmptySystemPrompt?: boolean;
};

export const CUSTOM_UI_KEYBINDINGS = KeybindingsManager.inMemory();
