import assert from "node:assert/strict";
import { after, test } from "node:test";
import { installDom, pressKey, settle, typeInto } from "@/lib/test-dom";

const dom = installDom({ width: 390 });
after(() => dom.restore());
const { createRoot } = await import("react-dom/client");
const { PaletteTranscriptSearch } = await import("./PaletteTranscriptSearch");

test("a palette hit keeps UTF-16 highlighting, clamped arrow focus and IME-safe selection", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const picked: string[] = [];
  const original = globalThis.fetch;
  const query = "한글";
  const requests: string[] = [];
  const { promise, resolve } = Promise.withResolvers<void>();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requests.push(String(input));
    resolve();
    return Response.json({
      query, sessions: { a: { id: "a", name: "세션" } }, scannedSessions: 1, failedSessions: 0,
      hits: ["first", "second"].map((entryId) => ({ sessionId: "a", entryId, role: "user", snippet: "\u{20000}한글 문장", matchStart: 2 })),
    });
  }) as typeof fetch;
  try {
    await settle(() => root.render(<PaletteTranscriptSearch t={(key) => key}
      onPick={(session, hit, term) => picked.push(`${session.id}:${hit.entryId}:${term}`)} />));
    const input = document.querySelector("input");
    assert.ok(input);
    input.focus();
    await settle(() => typeInto(input, query));
    await settle(() => promise);
    assert.deepEqual(requests, [`/api/sessions/search?q=${encodeURIComponent(query)}`]);
    const [first, second] = document.querySelectorAll("button");
    assert.equal(first.querySelector("mark")?.textContent, query);
    pressKey(input, "ArrowDown", { isComposing: true });
    pressKey(input, "Enter", { isComposing: true });
    assert.equal(document.activeElement, input);
    assert.deepEqual(picked, []);
    pressKey(input, "ArrowDown");
    assert.equal(document.activeElement, first);
    pressKey(first, "ArrowUp");
    assert.equal(document.activeElement, first);
    pressKey(first, "ArrowDown");
    assert.equal(document.activeElement, second);
    pressKey(second, "ArrowDown");
    assert.equal(document.activeElement, second);
    second.click();
    input.focus();
    pressKey(input, "Enter");
    assert.deepEqual(picked, ["a:second:한글", "a:first:한글"]);
    await settle(() => typeInto(input, "한"));
    pressKey(input, "Enter");
    assert.equal(document.querySelector("button"), null);
    assert.equal(picked.length, 2);
  } finally {
    globalThis.fetch = original;
    await settle(() => root.unmount());
    document.body.replaceChildren();
  }
});
