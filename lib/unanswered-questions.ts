import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { cardQuestion, fieldContexts, fieldQuestions } from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import { spansText, type FormBlock, type FormSpan, type HtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { writePrivateFileAtomicSync } from "./atomic-file";
import { maskSecrets } from "./upkeep/sessions";

export type UnansweredReason = "interrupted" | "cancelled" | "dismissed" | "session-closed" | "restart" | "timeout";
export type UnansweredQuestion = { id: string; sessionId: string; cwd: string; toolCallId: string; createdAt: number; reason: UnansweredReason; html: string; restrictTools?: readonly string[] };
const reasons: Record<UnansweredReason, true> = { interrupted: true, cancelled: true, dismissed: true, "session-closed": true, restart: true, timeout: true };
const fileName = "cuelo-unanswered-questions.json";
const lifetime = 30 * 86_400_000;
// Disk failure must not strand a dialog or make an admitted answer retryable. Flush on next access.
const pendingCleanup = new Map<string, Map<string, UnansweredReason | "answered">>();

const archiveText = (text: string) => /\bdata:[^,\s]*,/i.test(text) ? "[media]" : maskSecrets(text);
const escapeArchiveText = (text: string) => Bun.escapeHTML(archiveText(text));

const DIAGRAM_MEDIA = [
  /\bdata:[^,\s]*,|(?:https?|file):\/|\/\//i,
  /@\{[^}]*\b(?:img|image)["']?\s*:|\burl\s*\(/i,
  /(?:<|&lt;|#60;)\s*(?:img|image|picture|source|video|audio|embed|object|iframe)\b/i,
];

function archiveSpans(spans: FormSpan[]): string {
  const plain = spansText(spans);
  const masked = archiveText(plain);
  if (masked !== plain) return Bun.escapeHTML(masked);
  return spans.map(({ text, style }) => {
    const inner = Bun.escapeHTML(text).replace(/\n/g, "<br>");
    return style ? `<${style}>${inner}</${style}>` : inner;
  }).join("");
}

function archiveBlock(block: FormBlock): string {
  switch (block.kind) {
    case "text":
      return block.heading ? `<h3>${archiveSpans(block.spans)}</h3>` : `<p>${archiveSpans(block.spans)}</p>`;
    case "pre": return `<pre>${escapeArchiveText(block.text)}</pre>`;
    case "mermaid":
      // Diagram source can reference media as well as describe an ordinary chart.
      return DIAGRAM_MEDIA.some(pattern => pattern.test(block.source))
        ? "<pre>[media]</pre>"
        : `<pre class="mermaid">${escapeArchiveText(block.source)}</pre>`;
    case "list": {
      const tag = block.ordered ? "ol" : "ul";
      return `<${tag}>${block.items.map(spans => `<li>${archiveSpans(spans)}</li>`).join("")}</${tag}>`;
    }
    case "table":
      return `<table>${block.rows.map((row, index) => {
        const tag = index < block.headerRows ? "th" : "td";
        return `<tr>${row.map(spans => `<${tag}>${archiveSpans(spans)}</${tag}>`).join("")}</tr>`;
      }).join("")}</table>`;
    default: return "";
  }
}

function archiveDeck(form: HtmlForm): string {
  const intro = form.sections.map(({ title, blocks }) =>
    (title.length ? `<h3>${archiveSpans(title)}</h3>` : "") + blocks.map(archiveBlock).join(""),
  ).join("");
  const usedNames = new Set(form.cards.map(card => card.name));
  let alias = 0;
  const cards = form.cards.map(card => {
    let name = card.name;
    if (archiveText(name) !== name) {
      do { name = `q${++alias}`; } while (usedNames.has(name));
    }
    // Media isn't archived, but an image-only question still needs its visible caption.
    const question = card.blocks.some(block => block.kind === "text") ? "" : cardQuestion(card);
    const caption = question && question !== card.name ? `<p>${escapeArchiveText(question)}</p>` : "";
    return `<card name="${Bun.escapeHTML(name)}" yes="${escapeArchiveText(card.yes)}" no="${escapeArchiveText(card.no)}">${caption}${card.blocks.map(archiveBlock).join("")}</card>`;
  }).join("");
  return `<form>${intro}<booldeck>${cards}</booldeck></form>`;
}

// Rebuild from the visible form, never its source attributes, URLs, hidden fields, defaults or answers.
export function archiveFormHtml(form: HtmlForm): string {
  if (form.cards.length) return archiveDeck(form);
  const text = escapeArchiveText;
  const questions = fieldQuestions(form);
  const contexts = fieldContexts(form);
  const rows: string[] = [];
  for (const field of form.fields) {
    if (!field.name) continue;
    const name = `q${rows.length + 1}`;
    const label = text(questions.get(field) || field.name);
    const context = text(contexts.get(field) ?? "");
    const options = field.kind === "choice" ? field.options.filter(o => !o.disabled).map(o => text(spansText(o.label))).filter(Boolean) : [];
    const choices = options.map((label, i) => `<label><input name="${name}" type="${field.kind === "choice" && field.multi ? "checkbox" : "radio"}" value="${i}">${label}</label>`).join("");
    const control = choices ? `<fieldset><legend>${label}</legend>${choices}</fieldset>` : `<label>${label}<textarea name="${name}"></textarea></label>`;
    rows.push((context ? `<p>${context}</p>` : "") + control);
  }
  return `<form>${rows.join("")}</form>`;
}

function valid(value: unknown): value is UnansweredQuestion {
  if (!value || typeof value !== "object") return false;
  const q = value as UnansweredQuestion;
  return [q.id, q.sessionId, q.toolCallId, q.cwd, q.html].every(v => typeof v === "string" && v.length > 0) && Number.isFinite(q.createdAt) && Object.hasOwn(reasons, q.reason)
    && (q.restrictTools === undefined || (Array.isArray(q.restrictTools) && q.restrictTools.every(name => typeof name === "string")));
}

// Like saved prompts, one synchronous read/modify/atomic replace in the local CUELO server.
export function updateUnansweredQuestions(change?: (items: UnansweredQuestion[]) => boolean, dir = getAgentDir(), now = Date.now()): UnansweredQuestion[] {
  const path = join(dir, fileName);
  let stored: UnansweredQuestion[] = [];
  let raw: string | undefined;
  try { raw = readFileSync(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (raw !== undefined) {
    // Treat damaged rows as unavailable, not fatal to an active ask. Reads never overwrite an unreadable file.
    let data: { version?: number; questions?: unknown } | undefined;
    try { data = JSON.parse(raw); } catch { /* Next successful mutation starts a valid store. */ }
    if (data?.version === 1 && Array.isArray(data.questions)) stored = data.questions.filter(valid);
  }
  let items = stored.filter(q => q.createdAt > now - lifetime);
  const retry = pendingCleanup.get(dir);
  if (retry?.size) items = items.filter(q => {
    const reason = retry.get(q.id);
    if (reason === "answered") return false;
    if (reason) q.reason = reason;
    return true;
  });
  const changed = change?.(items);
  if (items.length > 200) items = items.sort((a, b) => a.createdAt - b.createdAt).slice(-200);
  if (changed || retry?.size || items.length !== stored.length) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writePrivateFileAtomicSync(path, JSON.stringify({ version: 1, questions: items }));
    pendingCleanup.delete(dir);
  }
  return items;
}

export function finishArchivedQuestion(id: string, reason: UnansweredReason | "answered", dir: string, mustPersist = false): void {
  if (mustPersist) {
    updateUnansweredQuestions(items => {
      const index = items.findIndex(q => q.id === id);
      if (index < 0) return false;
      items.splice(index, 1);
      return true;
    }, dir);
    return;
  }
  const pending = pendingCleanup.get(dir) ?? new Map<string, UnansweredReason | "answered">();
  pending.set(id, reason);
  if (pending.size > 200) pending.delete(pending.keys().next().value!);
  pendingCleanup.set(dir, pending);
  try { updateUnansweredQuestions(undefined, dir); }
  catch { console.warn("[ask archive] Could not update storage; cleanup will retry on the next access."); }
}
