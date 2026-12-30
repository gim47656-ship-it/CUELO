import { getDocumentPromptDisplayText, getDocumentPromptUserMessage } from "./document-attachments";
import { OPENAI_PERSISTENT_HEADER, stripSuperModeHeader, SUPER_MODE_MARKER, superModeTask } from "./harness-contracts/super-mode";
import { skillExpansionToCommand } from "./slash-display";

// The canonical view drops the autonomy preamble whole; keep its mode label.
function autonomyRequest(text: string): string {
  if (text.startsWith(SUPER_MODE_MARKER)) return text;
  const task = superModeTask(text);
  return task === text ? text : `${text.slice(0, text.indexOf("]") + 1)}\n${task}`;
}

/** For search and input history labels. Restore the original text when a history item is picked. */
export function requestWithModeLabels(text: string): string {
  if (!text.startsWith(SUPER_MODE_MARKER)) return autonomyRequest(text);
  const body = stripSuperModeHeader(text);
  if (!body.superMode) return text;
  const selection = text.startsWith(OPENAI_PERSISTENT_HEADER) ? "\n+persistent openai" : "";
  return `${SUPER_MODE_MARKER}${selection}${body.text ? `\n${autonomyRequest(body.text)}` : ""}`;
}

/** Peels exact generated preambles, even stacked ones; one with nothing after it stays. */
function withoutPreamble(text: string): string {
  for (;;) {
    const task = superModeTask(text);
    const body = task === text ? stripSuperModeHeader(text).text : task;
    if (body === text || !body.trim()) return text;
    // A leading backslash marks a header the user quoted: unescape it once and keep it.
    if (task === text && text.startsWith("\\")) return body;
    text = body;
  }
}

/** An attached document's body never reaches a preview; without a typed message only the names show. */
function typedMessage(text: string): string {
  const message = getDocumentPromptUserMessage(text);
  return message === text || message.trim() ? message : getDocumentPromptDisplayText(text);
}

/**
 * What the user actually asked, for titles and previews. Call it before truncating.
 * Display only: never send, store or search the result in place of the message.
 */
export function requestPreview(text: string): string {
  const original = typedMessage(text);
  const body = withoutPreamble(original);
  const request = body === original ? body : typedMessage(body);
  const command = skillExpansionToCommand(request) ?? request;
  const [, name, args] = command.match(/^(\/skill:\S+ )([\s\S]+)$/) ?? [];
  return name ? name + withoutPreamble(args) : command;
}
