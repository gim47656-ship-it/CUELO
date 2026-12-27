import assert from "node:assert/strict";
import test from "node:test";
import { composeDocumentPrompt } from "./document-attachments";
import type { ChatDraft, ChatDraftDocument } from "./draft-store";

type Store = typeof import("./draft-store");

// This suite records every attachment reference sent by its tab, including
// releases. Do not adopt outstanding SDK submissions from another suite.
const {
  beginDraftUpload,
  clearDraft,
  flushDraftReferences,
  getDraft,
  getDraftAttachmentId,
  holdSubmittedAttachments,
  persistDraftsForReload,
  nextDraftRecovery,
  recoverDraft,
  rekeyDraft,
  releaseUploadedAttachment,
  restoreDraftSubmission,
  setDraft,
  setDraftReferenceSender,
} = await import(`./draft-store.ts?tab=references-${crypto.randomUUID()}`) as Store;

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

test("over-cap promotion keeps both confirmed attachment sets through a rejection and retry", async () => {
  const source = freshKey(), target = freshKey();
  const original = draftWith(...[1, 2, 3].map(attachmentId));
  const saved = draftWith(attachmentId(4));
  const confirmed = new Map<string, string[]>();
  const rejected: string[][] = [];
  let rejecting = false;
  setDraftReferenceSender(async (id, ids) => {
    if (rejecting && (!confirmed.has(id) || ids.includes(attachmentId(5)))) {
      rejected.push(ids);
      throw Error("reference update rejected");
    }
    if (ids.length) confirmed.set(id, ids);
    else confirmed.delete(id);
  });
  setDraft(source, original);
  setDraft(target, saved);
  await settle();
  const sourceId = getDraftAttachmentId(source);
  const targetId = getDraftAttachmentId(target);
  assert.deepEqual(confirmed.get(sourceId), [1, 2, 3].map(attachmentId));
  assert.deepEqual(confirmed.get(targetId), [attachmentId(4)]);
  rejecting = true;
  rekeyDraft(source, target);
  await settle();
  assert.deepEqual(confirmed.get(targetId), [attachmentId(4)], `must not release the original listing before adoption; failed PUTs: ${JSON.stringify(rejected)}`);
  assert.equal(getDraftAttachmentId(target), sourceId);
  assert.deepEqual(getDraft(target), original);
  assert.equal(recoverDraft(target, nextDraftRecovery(target)!), true);
  assert.deepEqual(getDraft(target), saved);
  assert.equal(getDraftAttachmentId(target), targetId);
  setDraft(target, draftWith(attachmentId(4), attachmentId(5)));
  await settle();
  assert.ok(rejected.length > 0);
  assert.deepEqual(confirmed.get(targetId), [attachmentId(4)]);
  assert.deepEqual(confirmed.get(sourceId), [1, 2, 3].map(attachmentId));
  rejecting = false;
  setDraft(target, draftWith(attachmentId(4), attachmentId(5), attachmentId(6)));
  await settle();
  assert.deepEqual(confirmed.get(targetId), [4, 5, 6].map(attachmentId));
  clearDraft(target);
  assert.equal(recoverDraft(target, nextDraftRecovery(target)!), true);
  assert.deepEqual(getDraft(target), original);
  clearDraft(target);
  await settle();
  assert.equal(confirmed.size, 0, "no orphan listing after both drafts are released");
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

test("same-entry reload isolates a pending delivery from the newer draft and its attachments", async t => {
  const tab = fakeTab(t);
  const page = await tab.load("navigate");
  const submitted = { ...draftWith(attachmentId(41)), value: "already posted" };
  const later = { ...draftWith(attachmentId(42)), value: "still writing", images: [{ data: "AQID", mimeType: "image/png" }] };
  page.setDraft("a", submitted);
  const priorId = page.getDraftAttachmentId("a");
  const finish = page.beginDraftDelivery("a", submitted);
  assert.equal(page.nextDraftRecovery("a"), undefined);
  page.setDraft("a", later);
  const laterId = page.getDraftAttachmentId("a");
  assert.notEqual(laterId, priorId);
  page.persistDraftsOnPageHide();
  finish("accepted"); // late receipt belongs to the discarded document
  assert.equal(page.nextDraftRecovery("a"), undefined);
  const restored = await tab.load("reload");
  assert.deepEqual(restored.getDraft("a"), later);
  const ticket = restored.nextDraftRecovery("a");
  assert.ok(ticket && restored.uncertainRecovery(ticket));
  assert.equal(restored.nextDraftRecovery("b"), undefined);
  assert.ok(restored.recoverDraft("a", ticket));
  assert.deepEqual(restored.getDraft("a"), submitted);
  assert.equal(restored.getDraftAttachmentId("a"), priorId);
  assert.ok(restored.recoverDraft("a", restored.nextDraftRecovery("a")!));
  assert.deepEqual(restored.getDraft("a"), later);
  assert.equal(restored.getDraftAttachmentId("a"), laterId);
});

test("a TypeScript declaration remains recoverable after an unknown delivery and reload", async t => {
  const tab = fakeTab(t);
  const page = await tab.load("navigate");
  const draft = { ...draftWith(attachmentId(43)), value: "Explain this TypeScript declaration: let token: string;" };
  page.setDraft("a", draft);
  page.beginDraftDelivery("a", draft)("unknown");
  assert.deepEqual(page.persistDraftsForReload(), { ok: true });
  const next = await tab.load("reload");
  const ticket = next.nextDraftRecovery("a");
  assert.ok(ticket && next.uncertainRecovery(ticket));
  assert.equal(next.recoverDraft("a", ticket), true);
  assert.deepEqual(next.getDraft("a"), draft);
});

for (const prefix of ["!", "!!"]) test(`a pending ${prefix}login password stays in memory only`, async t => {
  const tab = fakeTab(t);
  const page = await tab.load("navigate");
  for (const command of [
    "docker login registry.example.org --username alice --password synthetic123",
    "docker login registry.example.org -u alice -p synthetic123",
    "curl --user alice:synthetic123 https://example.invalid",
    "client --access-token synthetic123",
  ]) {
    const draft = { ...typed, value: prefix + command };
    page.setDraft("a", draft);
    const done = page.beginDraftDelivery("a", draft);
    page.persistDraftsOnPageHide();
    assert.doesNotMatch([...tab.items.values()].join(""), /synthetic123/);
    done("unknown");
    assert.deepEqual(page.persistDraftsForReload(), { ok: true });
    assert.doesNotMatch([...tab.items.values()].join(""), /synthetic123/);
    assert.ok(page.recoverDraft("a", page.nextDraftRecovery("a")!));
    assert.deepEqual(page.getDraft("a"), draft);
    page.clearDraft("a");
  }
});

test("accepted and refused requests leave no uncertain recovery; pending credentials aren't serialized", async t => {
  const tab = fakeTab(t);
  const page = await tab.load("navigate");
  for (const outcome of ["accepted", "returned"] as const) {
    page.setDraft("a", typed);
    const finish = page.beginDraftDelivery("a", typed);
    page.rekeyDraft("a", "b");
    finish(outcome);
    assert.equal(page.nextDraftRecovery("a"), undefined);
    assert.equal(page.nextDraftRecovery("b"), undefined);
  }
  const secure = { ...typed, value: "/login token=synthetic" };
  page.setDraft("a", secure);
  page.beginDraftDelivery("a", secure);
  page.setDraft("a", typed);
  page.persistDraftsOnPageHide();
  assert.doesNotMatch([...tab.items.values()].join(""), /synthetic/);
  const restored = await tab.load("reload");
  assert.equal(restored.nextDraftRecovery("a"), undefined);
  assert.deepEqual(restored.getDraft("a"), typed);
});

test("returned document batches survive edits, promotion and reload; only their owner can switch to them", async t => {
  const tab = fakeTab(t);
  const page = await tab.load("navigate");
  const full = draftWith(attachmentId(31), attachmentId(32), attachmentId(33));
  const prior = draftWith(attachmentId(30));
  const newer = { ...full, value: "newer" };
  page.setDraft("new:a", full);
  page.restoreDraftSubmission("new:a", prior.value, [], prior.documents);
  page.setDraft("new:a", newer);
  page.rekeyDraft("new:a", "a");
  const ticket = page.nextDraftRecovery("a");
  assert.ok(ticket);
  assert.equal(page.nextDraftRecovery("new:a"), undefined);
  page.persistDraftsOnPageHide();
  const restored = await tab.load("reload");
  const listed = new Map<string, string[]>();
  restored.setDraftReferenceSender(async (id, ids) => { listed.set(id, ids); });
  assert.deepEqual(restored.getDraft("a"), newer);
  assert.equal(restored.recoverDraft("b", ticket), false);
  await restored.flushDraftReferences();
  assert.deepEqual([...listed.values()].flat().sort(), [30, 31, 32, 33].map(attachmentId));
  assert.equal(restored.recoverDraft("a", ticket), true);
  assert.deepEqual(restored.getDraft("a"), prior);
  assert.equal(restored.recoverDraft("a", ticket), false);
  restored.clearDraft("a");
  assert.equal(restored.recoverDraft("a", restored.nextDraftRecovery("a")!), true);
  assert.deepEqual(restored.getDraft("a"), newer);
  await restored.flushDraftReferences();
  assert.deepEqual([...listed.values()].flat().sort(), [31, 32, 33].map(attachmentId));
});

test("a recall beyond the text cap keeps every document and the current draft intact", async t => {
  const page = await fakeTab(t).load("navigate");
  const docs = [0, 1, 2, 3].map(n => ({
    ...storedDocument(attachmentId(n)), text: String(n).repeat(105_000),
  }));
  page.setDraft("a", typed);
  page.restoreDraftSubmission("a", "first", [], docs);
  assert.deepEqual(page.getDraft("a"), typed);
  const saved: ChatDraftDocument[] = [];
  for (const value of ["first", ""]) {
    page.clearDraft("a");
    assert.equal(page.recoverDraft("a", page.nextDraftRecovery("a")!), true);
    const draft = page.getDraft("a")!;
    assert.equal(draft.value, value);
    assert.equal(draft.documents.length, 2);
    saved.push(...draft.documents);
  }
  assert.deepEqual(saved, docs);
  assert.equal(page.nextDraftRecovery("a"), undefined);
});

test("queued uploads survive a same-entry reload and a clear_queue race without adopting foreign IDs", async t => {
  const tab = fakeTab(t);
  const page = await tab.load("navigate");
  const docs = draftWith(attachmentId(34)).documents;
  const text = composeDocumentPrompt("ready", docs);
  page.rememberQueuedUploads("a", docs);
  page.persistDraftsOnPageHide();
  const target = await tab.load("reload");
  const snapshot = target.queuedUploadSnapshot("a");
  assert.equal(target.getDraft("a"), null);
  assert.equal(target.mergeRestoredQueuedMessages([{ text }], target.queuedUploadSnapshot("b")).documents?.[0].attachmentId, undefined);
  target.reconcileQueuedUploads("a", { steering: [], followUp: [] }, { steering: [text], followUp: [] });
  assert.equal(target.queuedUploadSnapshot("a"), undefined);
  const restored = target.mergeRestoredQueuedMessages([{ text }, { text: "also" }], snapshot);
  assert.deepEqual(restored, { text: "ready\n\nalso", images: [], documents: docs });
  const altered = text.replace("File saved at:", "File saved to:");
  assert.equal(target.mergeRestoredQueuedMessages([{ text: altered }], snapshot).documents?.[0].attachmentId, undefined);
});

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
