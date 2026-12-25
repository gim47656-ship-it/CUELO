import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { AttachmentStore } from "@/lib/attachment-store";
import { handleAttachmentUpload } from "@/lib/chat-attachments";
import { normalizeAttachmentSettings } from "@/lib/attachment-settings";
import type { AttachedDocument } from "@/lib/document-attachments";
import { clearDraft, flushDraftReferences, setDraftReferenceSender } from "@/lib/draft-store";
import { installDom, settle, pressKey, typeInto } from "@/lib/test-dom";

const dom = installDom();
const realFetch = globalThis.fetch;
const base = await mkdtemp(path.join(tmpdir(), "cuelo-attach-"));
const store = new AttachmentStore({
  root: path.join(base, "attachments"),
  sessionsDir: path.join(base, "sessions"),
  customSessionFilesDir: path.join(base, "custom"),
});
setDraftReferenceSender((id, documents, sent) => store.setDraftAttachments(id, documents, sent));

/** "fail" answers an upload with a 500; "hang" keeps it open until the composer aborts it. */
let uploadMode: "ok" | "fail" | "hang" = "ok";
let aborted = 0;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url !== "/api/attachments") return new Response("{}", { status: 404 });
  if (uploadMode === "fail") return Response.json({ error: "disk full" }, { status: 500 });
  if (uploadMode === "hang") {
    return new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => {
      aborted += 1;
      reject(new DOMException("aborted", "AbortError"));
    }));
  }
  return handleAttachmentUpload(new Request("http://localhost/api/attachments", init), {
    store,
    settings: normalizeAttachmentSettings({}),
  });
}) as typeof fetch;

after(async () => {
  await flushDraftReferences();
  setDraftReferenceSender(null);
  globalThis.fetch = realFetch;
  await dom.restore();
  await rm(base, { recursive: true, force: true });
});

const { createRoot } = await import("react-dom/client");
const { I18nProvider } = await import("@/hooks/useI18n");
const { ChatInput } = await import("./ChatInput");
const { draftDocumentsToComposerDocuments } = await import("./chat-input/attachments");

const unexpected = () => {
  throw new Error("unexpected action");
};

async function mount() {
  let sent: readonly AttachedDocument[] | null = null;
  const draftKey = `attach-test:${crypto.randomUUID()}`;
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  await settle(() => root.render(
    <I18nProvider>
      <ChatInput draftKey={draftKey}
        onSend={async (_message, _images, documents) => {
          sent = documents ?? [];
          return "accepted" as const;
        }}
        onAbort={unexpected} isStreaming={false} modelList={[]} modelNames={{}} onCompact={unexpected} onToolPresetChange={unexpected} />
    </I18nProvider>,
  ));
  const pause = () => settle(() => new Promise((done) => setTimeout(done, 5)));
  const until = async (condition: () => boolean) => {
    for (let turn = 0; turn < 400 && !condition(); turn++) await pause();
    assert.ok(condition(), `timed out; page says: ${document.body.textContent}`);
  };
  return {
    until,
    async attach(...files: File[]) {
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(input, "files", { value: files, configurable: true });
      await settle(() => input.dispatchEvent(new Event("change", { bubbles: true })));
    },
    removeButtons: () => [...document.querySelectorAll<HTMLButtonElement>('button[aria-label^="Remove "]')],
    async send() {
      const textarea = document.querySelector("textarea")!;
      sent = null;
      await settle(() => typeInto(textarea, "check"));
      await until(() => !document.querySelector('button[aria-busy="true"]'));
      await settle(() => pressKey(textarea, "Enter"));
      await until(() => sent !== null);
      return sent!;
    },
    cleanup: async () => {
      await settle(() => root.unmount());
      clearDraft(draftKey);
      await flushDraftReferences();
      document.body.replaceChildren();
    },
  };
}

const storedPath = (document: AttachedDocument) => /^File saved at: (.+)$/m.exec(document.text)![1];
/** 설비,압력,똠 in CP949, the last syllable outside plain EUC-KR. */
const CP949_HEADER = Buffer.from("bcb3baf12cbed0b7c22c8c630d0a", "hex");

test("Korean text goes inline decoded, and text that cannot go inline is stored byte for byte in attach order", async () => {
  uploadMode = "ok";
  const view = await mount();
  try {
    const large = Buffer.concat(Array.from({ length: 20_000 }, () => CP949_HEADER));
    const binary = Buffer.from([0x41, 0x00, 0xff, 0x0d, 0x0a]);
    await view.attach(
      new File([CP949_HEADER], "점검표.csv"),
      new File([large], "대용량 점검표.csv"),
      new File([binary], "장비.log"),
    );
    const documents = await view.send();
    assert.deepEqual(documents.map((document) => document.name), ["점검표.csv", "대용량 점검표.csv", "장비.log"]);
    assert.equal(documents[0].text, "설비,압력,똠\r\n");
    assert.deepEqual(await readFile(storedPath(documents[1])), large);
    assert.deepEqual(await readFile(storedPath(documents[2])), binary);
    const restored = draftDocumentsToComposerDocuments([...documents]);
    assert.deepEqual(restored.map(doc => doc.sourceSize ?? doc.size), [CP949_HEADER.length, large.length, binary.length]);
    assert.ok(restored[1].size < large.length && !restored[1].storedInfo);
  } finally {
    await view.cleanup();
  }
});

test("a failed or removed fallback upload leaves no chip, and attaching again succeeds", async () => {
  const view = await mount();
  const file = () => new File([Buffer.alloc(130_000, "a")], "big.txt");
  try {
    uploadMode = "fail";
    await view.attach(file());
    await view.until(() => /disk full/.test(document.body.textContent ?? ""));
    assert.equal(view.removeButtons().length, 0);

    uploadMode = "hang";
    await view.attach(file());
    await view.until(() => view.removeButtons().length === 1);
    await settle(() => new Promise((done) => setTimeout(done, 20)));
    await settle(() => view.removeButtons()[0].click());
    await view.until(() => aborted === 1 && view.removeButtons().length === 0);

    uploadMode = "ok";
    await view.attach(file());
    const documents = await view.send();
    assert.equal(documents.length, 1);
    assert.equal((await readFile(storedPath(documents[0]))).length, 130_000);
  } finally {
    await view.cleanup();
  }
});
