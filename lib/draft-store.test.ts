import assert from "node:assert/strict";
import test from "node:test";
import {
  beginDraftUpload,
  clearDraft,
  flushDraftReferences,
  getDraft,
  getDraftAttachmentId,
  holdSubmittedAttachments,
  persistDraftsForReload,
  rekeyDraft,
  releaseUploadedAttachment,
  restoreDraftSubmission,
  setDraft,
  setDraftReferenceSender,
  type ChatDraft,
  type ChatDraftDocument,
} from "./draft-store";


let nextKey = 0;
const freshKey = () => `test:draft-refs:${++nextKey}`;

test("blocked storage, quota and serialization failures preserve the in-memory draft", () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const key = freshKey();
  try {
    let accesses = 0;
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      get() { accesses++; throw new DOMException("blocked", "SecurityError"); },
    });
    setDraft(key, { value: "unsent", images: [], documents: [] });
    const afterSet = accesses;
    assert.equal(getDraft(key)?.value, "unsent");
    assert.equal(accesses, afterSet);
    assert.deepEqual(persistDraftsForReload(), { ok: false, error: "blocked" });
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      value: {
        getItem: () => null,
        setItem() { throw new DOMException("full", "QuotaExceededError"); },
      },
    });
    assert.deepEqual(persistDraftsForReload(), { ok: false, error: "full" });
    assert.equal(getDraft(key)?.value, "unsent");
    const image = { data: "image", mimeType: "image/png", toJSON() { throw new Error("invalid image"); } };
    setDraft(key, { value: "unsent", images: [image], documents: [] });
    assert.deepEqual(persistDraftsForReload(), { ok: false, error: "invalid image" });
    assert.equal(getDraft(key)?.images[0].data, "image");
  } finally {
    clearDraft(key);
    if (previous) Object.defineProperty(globalThis, "sessionStorage", previous);
    else Reflect.deleteProperty(globalThis, "sessionStorage");
  }
});

const attachmentId = (n: number) => `att_${n.toString(16).padStart(32, "0")}`;
const storedDocument = (id: string): ChatDraftDocument => ({
  name: `${id}.wav`,
  mimeType: "text/plain",
  size: 40,
  text: `File saved at: /tmp/${id}.wav`,
  attachmentId: id,
});
const draftWith = (...ids: string[]): ChatDraft => ({ value: "note", images: [], documents: ids.map(storedDocument) });

/**
 * Records reference updates. `fail` maps a draftId to how many of its next updates the server
 * rejects; `sent` keeps each update's `sentAttachmentIds`; `gate`, when set, holds every update open.
 */
function recorder() {
  const calls: [string, string[]][] = [];
  const sent: [string, string[]][] = [];
  const fail = new Map<string, number>();
  const control: { calls: typeof calls; sent: typeof sent; fail: typeof fail; gate: Promise<unknown> | null } = { calls, sent, fail, gate: null };
  setDraftReferenceSender(async (draftId: string, ids: readonly string[], sentIds: readonly string[]) => {
    calls.push([draftId, [...ids]]);
    sent.push([draftId, [...sentIds]]);
    if (control.gate) await control.gate;
    const remaining = fail.get(draftId) ?? 0;
    if (remaining > 0) {
      fail.set(draftId, remaining - 1);
      throw new Error("rejected");
    }
  });
  return control;
}

async function settle() {
  await Promise.resolve();
  await flushDraftReferences();
}

test("typing into a draft with attachments sends nothing new", async () => {
  const { calls } = recorder();
  const key = freshKey();
  setDraft(key, draftWith(attachmentId(1)));
  await settle();
  const draftId = getDraftAttachmentId(key);
  assert.deepEqual(calls, [[draftId, [attachmentId(1)]]]);

  setDraft(key, { ...draftWith(attachmentId(1)), value: "note, longer" });
  await settle();
  assert.equal(calls.length, 1);
  clearDraft(key);
  await settle();
});

test("removing a chip releases it from the draft", async () => {
  const { calls } = recorder();
  const key = freshKey();
  setDraft(key, draftWith(attachmentId(2), attachmentId(3)));
  await settle();
  setDraft(key, draftWith(attachmentId(3)));
  await settle();
  const draftId = getDraftAttachmentId(key);
  assert.deepEqual(calls.at(-1), [draftId, [attachmentId(3)]]);
  clearDraft(key);
  await settle();
  assert.deepEqual(calls.at(-1), [draftId, []]);
});

test("a sent message keeps its attachments listed until the server accepts it", async () => {
  const { calls } = recorder();
  const key = freshKey();
  const documents = draftWith(attachmentId(4)).documents;
  setDraft(key, draftWith(attachmentId(4)));
  await settle();
  const release = holdSubmittedAttachments(key, documents);
  clearDraft(key);
  await settle();
  assert.equal(calls.length, 1, "clearing the composer on send must not release the attachment");

  release("unknown");
  await settle();
  assert.equal(calls.length, 1, "an unclear outcome keeps the protection");

  const second = holdSubmittedAttachments(key, documents);
  second("accepted");
  await settle();
  assert.equal(calls.length, 1, "the earlier unclear submission still protects it");
});

test("an accepted submission releases what no draft holds any more", async () => {
  const { calls } = recorder();
  const key = freshKey();
  const documents = draftWith(attachmentId(5)).documents;
  setDraft(key, draftWith(attachmentId(5)));
  await settle();
  const draftId = getDraftAttachmentId(key);
  const release = holdSubmittedAttachments(key, documents);
  clearDraft(key);
  release("accepted");
  await settle();
  assert.deepEqual(calls, [[draftId, [attachmentId(5)]], [draftId, []]]);
});

test("an accepted submission hands its attachments off; a removed chip does not", async () => {
  const { sent } = recorder();
  const key = freshKey();
  setDraft(key, draftWith(attachmentId(20), attachmentId(21)));
  await settle();
  const draftId = getDraftAttachmentId(key);

  // The user drops one chip before sending: that one is simply released.
  setDraft(key, draftWith(attachmentId(21)));
  await settle();
  assert.deepEqual(sent.at(-1), [draftId, []]);

  const release = holdSubmittedAttachments(key, draftWith(attachmentId(21)).documents);
  clearDraft(key);
  release("accepted");
  await settle();
  assert.deepEqual(sent.at(-1), [draftId, [attachmentId(21)]]);
});

test("a failed handoff update is sent again with the same handed-off ids", async () => {
  const { sent, fail } = recorder();
  const key = freshKey();
  setDraft(key, draftWith(attachmentId(22)));
  await settle();
  const draftId = getDraftAttachmentId(key);
  const release = holdSubmittedAttachments(key, draftWith(attachmentId(22)).documents);
  clearDraft(key);
  // Reject the first handoff update; the next round must carry the same ids again.
  fail.set(draftId, 1);
  release("accepted");
  await settle();
  const other = freshKey();
  setDraft(other, draftWith(attachmentId(23)));
  await settle();
  const handoffAttempts = sent.filter(([id, ids]) => id === draftId && ids.join() === attachmentId(22));
  assert.ok(handoffAttempts.length >= 2, `expected a retry, saw ${handoffAttempts.length} attempt(s)`);
  const before = sent.length;
  clearDraft(other);
  await settle();
  assert.ok(sent.slice(before).every(([id]) => id !== draftId), "a confirmed handoff is not sent again");
});

test("a submission accepted while a handoff update is in flight is not lost", async () => {
  const control = recorder();
  const key = freshKey();
  setDraft(key, draftWith(attachmentId(24), attachmentId(25)));
  await settle();
  const draftId = getDraftAttachmentId(key);

  const first = holdSubmittedAttachments(key, draftWith(attachmentId(24)).documents);
  setDraft(key, draftWith(attachmentId(25)));
  let open: () => void = () => {};
  control.gate = new Promise<void>((resolve) => { open = resolve; });
  first("accepted");
  await Promise.resolve();
  await Promise.resolve();
  // The first update is now in flight with [24] handed off; a second message is accepted.
  const second = holdSubmittedAttachments(key, draftWith(attachmentId(25)).documents);
  clearDraft(key);
  second("accepted");
  open();
  control.gate = null;
  await settle();

  const handedOff = new Set(control.sent.filter(([id]) => id === draftId).flatMap(([, ids]) => ids));
  assert.deepEqual([...handedOff].sort(), [attachmentId(24), attachmentId(25)]);
  assert.deepEqual(control.calls.at(-1), [draftId, []]);
  assert.deepEqual(control.sent.at(-1), [draftId, [attachmentId(25)]]);
});

test("an unclear submission is never reported as handed off", async () => {
  const { sent } = recorder();
  const key = freshKey();
  setDraft(key, draftWith(attachmentId(26)));
  await settle();
  const release = holdSubmittedAttachments(key, draftWith(attachmentId(26)).documents);
  clearDraft(key);
  release("unknown");
  await settle();
  assert.ok(sent.every(([, ids]) => !ids.includes(attachmentId(26))));
});

test("a returned submission is back in the draft before its hold ends", async () => {
  const { calls } = recorder();
  const key = freshKey();
  const documents = draftWith(attachmentId(6)).documents;
  setDraft(key, draftWith(attachmentId(6)));
  await settle();
  const release = holdSubmittedAttachments(key, documents);
  clearDraft(key);
  restoreDraftSubmission(key, "note", undefined, documents);
  release("returned");
  await settle();
  assert.equal(calls.length, 1, "nothing changes: the restored draft lists the same attachment");
  clearDraft(key);
  await settle();
});

test("rekeying into a draft with its own id releases the old id only after the union is confirmed", async () => {
  const { calls, fail } = recorder();
  const source = freshKey();
  const target = freshKey();
  setDraft(source, draftWith(attachmentId(7)));
  setDraft(target, draftWith(attachmentId(8)));
  await settle();
  const sourceId = getDraftAttachmentId(source);
  const targetId = getDraftAttachmentId(target);
  calls.length = 0;

  // Reject every attempt until the server recovers below.
  fail.set(targetId, Number.POSITIVE_INFINITY);
  rekeyDraft(source, target);
  await settle();
  assert.ok(calls.length >= 1);
  assert.ok(
    calls.every(([id, ids]) => id === targetId && ids.join() === [attachmentId(7), attachmentId(8)].join()),
    "while the union is not confirmed the old listing is never released",
  );
  const failedAttempts = calls.length;
  fail.delete(targetId);

  setDraft(target, { ...draftWith(attachmentId(7), attachmentId(8), attachmentId(9)) });
  await settle();
  assert.deepEqual(calls.slice(failedAttempts), [
    [targetId, [attachmentId(7), attachmentId(8), attachmentId(9)]],
    [sourceId, []],
  ]);
  clearDraft(target);
  await settle();
});

test("an open upload holds back releases and keeps the new file until a draft lists it", async () => {
  const { calls } = recorder();
  const key = freshKey();
  setDraft(key, draftWith(attachmentId(10)));
  await settle();
  const draftId = getDraftAttachmentId(key);

  const upload = await beginDraftUpload(key);
  assert.equal(upload.draftId, draftId);
  clearDraft(key);
  await settle();
  assert.equal(calls.length, 1, "no `[]` may overtake the server's registration of the upload");

  upload.end(attachmentId(11));
  await settle();
  assert.deepEqual(calls.at(-1), [draftId, [attachmentId(11)]]);

  setDraft(key, draftWith(attachmentId(11)));
  await settle();
  assert.equal(calls.length, 2, "adopting the uploaded file changes nothing on the server");

  setDraft(key, { value: "note", images: [], documents: [] });
  await settle();
  assert.deepEqual(calls.at(-1), [draftId, []]);
});

test("an upload whose chip was removed is not kept", async () => {
  const { calls } = recorder();
  const key = freshKey();
  const upload = await beginDraftUpload(key);
  upload.end(attachmentId(12));
  releaseUploadedAttachment(attachmentId(12));
  await settle();
  const draftId = getDraftAttachmentId(key);
  assert.deepEqual(calls.filter(([id]) => id === draftId).at(-1), [draftId, []]);
});

test.after(() => setDraftReferenceSender(null));

type Store = typeof import("./draft-store");

/** One browser tab: each `load` is a new document with a fresh module, sharing the tab's sessionStorage. */
function fakeTab(t: { after: (fn: () => void) => void }) {
  const names = ["sessionStorage", "navigation", "location", "performance"] as const;
  const previous = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  t.after(() => {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  const items = new Map<string, string>();
  const tab = { full: false };
  const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { configurable: true, value });
  define("sessionStorage", {
    getItem: (key: string) => items.get(key) ?? null,
    removeItem: (key: string) => items.delete(key),
    setItem: (key: string, value: string) => {
      if (tab.full) throw new Error("full");
      items.set(key, value);
    },
  });
  let documents = 0;
  return Object.assign(tab, {
    items,
    async load(type: string, { entry = "entry-a" as string | null, path = "/?session=a" } = {}): Promise<Store> {
      define("navigation", entry ? { currentEntry: { key: entry } } : undefined);
      define("location", new URL(path, "http://localhost"));
      define("performance", { getEntriesByType: () => [{ type, name: `http://localhost${path}` }] });
      return await import(`./draft-store.ts?tab=${crypto.randomUUID()}-${documents++}`) as Store;
    },
  });
}

const typed = { value: "not sent yet", images: [], documents: [] };

test("a browser reload brings back every chat's draft once, and nothing else does", async (t) => {
  const tab = fakeTab(t);
  const leave = async () => {
    const page = await tab.load("navigate");
    page.setDraft("a", typed);
    page.setDraft("b", { ...typed, value: "other chat" });
    page.persistDraftsOnPageHide();
  };

  await leave();
  let next = await tab.load("reload");
  assert.equal(next.getDraft("a")?.value, "not sent yet");
  assert.equal(next.getDraft("b")?.value, "other chat");
  assert.equal(tab.items.size, 0, "consumed on first read");

  for (const [type, identity] of [
    ["navigate", {}],
    ["back_forward", {}],
    ["reload", { entry: "entry-b" }],
    ["reload", { path: "/?session=other" }],
    ["reload", { entry: null }],
  ] as const) {
    await leave();
    next = await tab.load(type, identity);
    assert.equal(next.getDraft("a"), null, `${type} ${JSON.stringify(identity)}`);
    assert.equal(tab.items.size, 0);
  }
});

test("a page hide without an entry key or room in storage leaves no snapshot", async (t) => {
  const tab = fakeTab(t);
  let page = await tab.load("navigate", { entry: null });
  page.setDraft("a", typed);
  page.persistDraftsOnPageHide();
  assert.equal(tab.items.size, 0);

  page = await tab.load("navigate");
  page.setDraft("a", typed);
  page.persistDraftsOnPageHide();
  page = await tab.load("reload");
  assert.equal(page.getDraft("a")?.value, "not sent yet");
  tab.full = true;
  page.persistDraftsOnPageHide();
  assert.equal(tab.items.size, 0);
});

test("the app's own save survives page hides and still restores after a replaced page", async (t) => {
  const tab = fakeTab(t);
  let page = await tab.load("navigate");
  page.setDraft("a", typed);
  page.persistDraftsForReload();
  page.persistDraftsOnPageHide();

  // A page that leaves before reading any draft keeps the save as it is.
  page = await tab.load("navigate", { entry: "wait" });
  page.persistDraftsOnPageHide();
  page = await tab.load("navigate", { entry: "back-from-wait" });
  assert.deepEqual(page.persistDraftsForReload(), { ok: true });
  page = await tab.load("navigate", { entry: "again" });
  assert.equal(page.getDraft("a")?.value, "not sent yet");
});
