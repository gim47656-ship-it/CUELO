import { getDocumentPromptDisplayText, getDocumentPromptUserMessage } from "./document-attachments";
import { stripSuperModeHeader, superModeTask } from "./harness-contracts/super-mode";
import { skillExpansionToCommand } from "./slash-display";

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
