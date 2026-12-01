import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { defaultFormData, formAnswers } from "@oh-my-pi/pi-coding-agent/tools/html-form/data";
import { archiveFormHtml, finishArchivedQuestion, updateUnansweredQuestions, type UnansweredQuestion } from "./unanswered-questions";
import { prepareAskForm, validateAskFormSubmission } from "./ask-form/server";

const form = `<form><img src="data:image/png;base64,AAAAAAAA"><svg><text>private-art</text></svg><input type=hidden name=token value=hidden-secret><fieldset><legend>Which sample?</legend><label><input type=radio name=choice value=private-id checked>North</label><label><input type=radio name=choice value=south>South</label></fieldset><label>Note<input type=password name=secret value=private-default></label></form>`;
test("archives only visible questions/options; a late reply starts blank and returns the option label", () => {
  const html = archiveFormHtml(parseHtmlForm(form));
  expect(html).not.toMatch(/data:|AAAA|private-|hidden-secret|<img|<svg|checked|password|token/);
  const stored = parseHtmlForm(html);
  const sensitive = archiveFormHtml(parseHtmlForm('<form><p>API_KEY=test-private-key</p><label>Name<input name=n></label></form>'));
  expect(sensitive).not.toContain("test-private-key");
  expect(stored.fields).toHaveLength(2);
  expect(defaultFormData(stored).q1).toBeUndefined();
  expect(formAnswers(stored, { q1: "1", q2: "later" })).toEqual([
    { name: "q1", question: "Which sample?", answer: "South" }, { name: "q2", question: "Note", answer: "later" },
  ]);
});

test("a reopened swipe deck retains its cards, wording, and safe context, without defaults or picture sources", async () => {
  const html = archiveFormHtml(parseHtmlForm(`<form>
    <p>Review the diagrams</p><input type="hidden" name="token" value="hidden-secret">
    <booldeck yes="Keep" no="Drop">
      <card name="a" yes="Keep &quot;A&quot;">
        <h3>Use <strong>flow A</strong>?</h3><ol><li>First</li></ol>
        <table><tr><th>Mode</th></tr><tr><td>Fast</td></tr></table>
        <pre class="mermaid">flowchart TD; A["File: keep both versions?"]</pre>
        <pre class="mermaid">flowchart TD
          A@{ img: "https://example.org/private-diagram.png", label: "A" }</pre>
        <pre class="mermaid">flowchart TD; A["&lt;img src='assets/private-local.png'&gt;"]</pre>
        <pre class="mermaid">flowchart TD; A["&lt;img src='data:image/png;base64,AAAA'&gt;"]</pre>
        <img src="data:image/png;base64,AAAA"><svg><text>private-art</text></svg>
      </card>
      <card name="__proto__"><img src="/private.jpg" alt="Use the sample?"></card>
    </booldeck></form>`));
  expect(html).not.toMatch(/data:|AAAA|private-|private\.jpg|hidden-secret|<img|<svg/);
  const prepared = await prepareAskForm(html, { cwd: process.cwd(), omitMedia: true });
  const cards = prepared.model.cards;
  if (!cards) throw new Error("Expected a reopened deck");
  expect(cards.map(({ name, yes, no, blocks }) => [name, yes, no, blocks.map(({ kind }) => kind)])).toEqual([
    ["a", 'Keep "A"', "Drop", ["text", "list", "table", "mermaid", "pre", "pre", "pre"]],
    ["__proto__", "Keep", "Drop", ["text"]],
  ]);
  expect(cards[0].blocks[0]).toEqual({
    kind: "text", heading: true, spans: [{ text: "Use " }, { text: "flow A", style: "strong" }, { text: "?" }],
  });
  expect(cards[0].blocks[3]).toEqual({ kind: "mermaid", source: 'flowchart TD; A["File: keep both versions?"]' });
  expect(cards[0].blocks.slice(4)).toEqual(Array.from({ length: 3 }, () => ({ kind: "pre", text: "[media]" })));
  expect(Object.keys(defaultFormData(prepared.form))).toEqual([]);
  const answer = validateAskFormSubmission(prepared, { a: false });
  if ("error" in answer) throw new Error(answer.error);
  expect(formAnswers(prepared.form, answer.data)).toEqual([
    { name: "a", question: "Use flow A?", answer: "Drop" },
    { name: "__proto__", question: "Use the sample?", answer: "" },
  ]);
});

test("atomic private store prunes expired and excess rows and removes only the answered ID", () => {
  const dir = mkdtempSync(join(tmpdir(), "cuelo-unanswered-"));
  const file = join(dir, "cuelo-unanswered-questions.json");
  try {
    const now = Date.now();
    const q = (id: string): UnansweredQuestion => ({ id, sessionId: "original", cwd: dir, createdAt: now, toolCallId: id, reason: "restart", html: "<form>text</form>" });
    const add = Array.from({ length: 202 }, (_, i) => q(String(i)));
    updateUnansweredQuestions(rows => { rows.push(...add); return true; }, dir, now);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const rows = updateUnansweredQuestions(undefined, dir, now);
    expect(rows.length).toBe(200); expect(rows[0].id).toBe("2");
    finishArchivedQuestion("2", "interrupted", dir);
    expect(updateUnansweredQuestions(undefined, dir)[0].reason).toBe("interrupted");
    finishArchivedQuestion("2", "answered", dir);
    expect(updateUnansweredQuestions(undefined, dir)).toHaveLength(199);
    expect(updateUnansweredQuestions(undefined, dir, now + 30 * 86_400_000)).toEqual([]);
    expect(JSON.parse(readFileSync(file, "utf8")).questions).toEqual([]);
    writeFileSync(file, "{damaged");
    expect(updateUnansweredQuestions(undefined, dir)).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("{damaged");
    updateUnansweredQuestions(rows => { rows.push(q("new")); return true; }, dir);
    expect(updateUnansweredQuestions(undefined, dir)[0].id).toBe("new");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
