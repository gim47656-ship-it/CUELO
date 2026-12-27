import { hasCredentialContext } from "./upkeep/dreaming";
import {
  MAX_ATTACHED_IMAGES,
  isBase64ImageWithinLimits,
} from "./image-attachments";
import {
  isAttachedDocumentWithinLimits,
  isManagedAttachmentId,
  parseDocumentPrompt,
  normalizeAttachedDocuments,
  updateAttachmentDraft,
  type AttachedDocument,
} from "./document-attachments";
import type { RestoredQueuedMessage } from "./omp-types";

export interface ChatDraftImage {
  data: string;
  mimeType: string;
}
export type ChatDraftDocument = AttachedDocument;


export interface ChatDraft {
  value: string;
  images: ChatDraftImage[];
  documents: ChatDraftDocument[];
}

/**
 * How a submission ended, as far as the sender knows. `accepted`: the server took the prompt.
 * `returned`: it never went out and its attachments are back in a draft. `unknown`: neither is
 * certain, so the attachments it carried stay protected.
 */
export type SubmissionOutcome = "accepted" | "returned" | "unknown";

type DraftReferenceSender = (draftId: string, attachmentIds: string[], sentAttachmentIds: string[]) => Promise<unknown>;

const drafts = new Map<string, ChatDraft>();
// Only this document has a live receipt. The saved drafts themselves use
// the existing reload/version/scope rules, not a second outbox or replay.
const awaitingReceipt = new Map<string, string>();
// The SDK queue deliberately omits upload IDs. Keep the binding only for
// managed files submitted by this tab, under the same session/reload gate.
const queuedUploads = new Map<string, readonly ChatDraftDocument[]>();
const RELOAD_DRAFTS_KEY = "ompweb-drafts-for-reload-v1";
let reloadDraftsRestored = false;

// ── Attachment references ────────────────────────────────────────────────
// The server keeps a saved attachment while some draft lists it. Each draft key owns one
// draftId; the set sent for a draftId is every managed attachment in its drafts, plus the ones a
// submission still carries and the ones an upload just saved but no draft holds yet.
const draftIds = new Map<string, string>();
/** Last set the server confirmed for a draftId. A draftId stays here until `[]` is confirmed. */
const syncedReferences = new Map<string, string>();
const STALE_REFERENCES = "\u0000stale";
const submissionHolds = new Map<number, { draftId: string; ids: string[] }>();
let nextSubmissionHold = 0;
const pendingUploads = new Map<string, number>();
const awaitingAdoption = new Map<string, Set<string>>();
/**
 * Attachments of a submission the server accepted. Accepting is not saving: a new session is
 * written to disk only after its first reply. These ids go out as `sentAttachmentIds` when the
 * draft drops them, so the server keeps them until it finds them in a session file.
 */
const handoffs = new Map<string, Set<string>>();
const keyReferenceSignatures = new Map<string, string>();
const inflightPuts = new Map<string, Promise<void>>();
let referenceSender: DraftReferenceSender | null = typeof window === "undefined"
  ? null
  : (draftId, attachmentIds, sentAttachmentIds) => updateAttachmentDraft(
      draftId,
      attachmentIds,
      sentAttachmentIds.length ? { sentAttachmentIds } : {},
    );
let flushPromise: Promise<void> | null = null;
let flushAgain = false;

function restoreDraftsAfterReload(): void {
  if (reloadDraftsRestored) return;
  try {
    if (typeof sessionStorage === "undefined") return;
    reloadDraftsRestored = true;
    const raw = sessionStorage.getItem(RELOAD_DRAFTS_KEY);
    if (!raw) return;
    sessionStorage.removeItem(RELOAD_DRAFTS_KEY);
    const stored = JSON.parse(raw) as unknown;
    // An array is the app's own save before it restarts or replaces the page. A page-hide snapshot
    // cannot tell a reload from a close or a link, so only a reload of the same entry takes it.
    const entries = (Array.isArray(stored) ? stored : reloadedDrafts(stored)) as [string, ChatDraft & { draftId?: unknown; queuedUploads?: unknown }][] | null;
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") continue;
      const draft = entry[1];
      if (
        !draft
        || typeof draft.value !== "string"
        || !Array.isArray(draft.images)
        || !Array.isArray(draft.documents)
      ) continue;
      if (Array.isArray(draft.queuedUploads)) {
        const uploads = draft.queuedUploads.filter(doc => isAttachedDocumentWithinLimits(doc) && isManagedAttachmentId(doc.attachmentId));
        if (uploads.length) queuedUploads.set(entry[0], uploads);
      }
      if (!isEmptyDraft(draft)) drafts.set(entry[0], cloneDraft(draft));
      if (typeof draft.draftId === "string" && draft.draftId) {
        draftIds.set(entry[0], draft.draftId);
        // The server may hold an older set for this draft; send the restored one.
        syncedReferences.set(draft.draftId, STALE_REFERENCES);
      }
      noteReferenceChange(entry[0]);
    }
  } catch {
    // A blocked getter must not retry on every keystroke or restore over later edits.
    reloadDraftsRestored = true;
  }
}

/** The history entry this document shows. A reload keeps it; a link, a new tab or another visit does not. */
function historyEntryKey(): string | null {
  return (globalThis as { navigation?: { currentEntry?: { key?: string } | null } }).navigation?.currentEntry?.key || null;
}

function reloadedDrafts(snapshot: unknown): unknown {
  const { entry, path, drafts: entries } = (snapshot ?? {}) as { entry?: unknown; path?: unknown; drafts?: unknown };
  const load = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  if (load?.type !== "reload" || !entry || entry !== historyEntryKey()) return null;
  const url = new URL(load.name);
  return path === url.pathname + url.search ? entries : null;
}

// A submitted prompt can contain a login command. Never add such an
// in-flight payload to a reload snapshot, even on a lost connection.
const namedCredential = /(?:token|authorization|secret|password|passwd|passphrase|cookie|api[-_]?key|access[-_]?key)["']?\s*[:=]\s*(\S+)/gi;
const typeAnnotation = /^(?:string|number|boolean|bigint|unknown|any|never|void|object)(?:\[\])?[;,)}]?$/i;

function sensitiveSubmission(text: string) {
  if (/^\s*\/(?:login|auth)\b|\b(?:Basic|Bearer)\s+\S+|https?:\/\/[^\s/?]*@|-----BEGIN [^-\n]*PRIVATE KEY|\b(?:sk-|eyJ|rt_|at_|gh[pousr]_|github_pat_)[-_.A-Za-z0-9]{12,}/i.test(text)) return true;
  if ((/^\s*!/.test(text) || text.includes(" --")) && hasCredentialContext(text)) return true;
  for (const match of text.matchAll(namedCredential)) {
    // An unquoted primitive type is a declaration, not an assigned value.
    // Quoted values, assignments and authorization headers remain private.
    if (/^(?:token|secret|password|api[-_]?key)\s*:/i.test(match[0]) && typeAnnotation.test(match[1])
      && !/^\s*=/.test(text.slice(match.index + match[0].length))) continue;
    return true;
  }
  return false;
}

function serializedDrafts(ordinaryOnly = false) {
  return [...new Set([...drafts.keys(), ...queuedUploads.keys()])].filter(key => {
    const draft = drafts.get(key);
    if (!draft) return true;
    const uncertain = key.startsWith("\0returned:") && key.includes(":uncertain-");
    if (!uncertain && !/^\s*!/.test(draft.value)) return true;
    return !(uncertain && ordinaryOnly) && !sensitiveSubmission(draft.value)
      && !draft.documents.some(doc => sensitiveSubmission(doc.name) || sensitiveSubmission(doc.text));
  }).map(key => {
    const draft = drafts.get(key);
    return [key, { ...(draft ? cloneDraft(draft) : { value: "", images: [], documents: [] }),
      draftId: draftIds.get(key), queuedUploads: queuedUploads.get(key) }];
  });
}

export function persistDraftsForReload(): { ok: true } | { ok: false; error: string } {
  // A save not yet read back must be in memory before it is written over.
  restoreDraftsAfterReload();
  try {
    if (typeof sessionStorage === "undefined") return { ok: false, error: "sessionStorage unavailable" };
    sessionStorage.setItem(RELOAD_DRAFTS_KEY, JSON.stringify(serializedDrafts()));
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}


/**
 * For a page leaving for good: keeps the drafts for one reload of this history entry, so the
 * browser's reload button does not lose them. Skipped where the entry cannot be identified.
 */
export function persistDraftsOnPageHide(): void {
  try {
    const appSave = sessionStorage.getItem(RELOAD_DRAFTS_KEY)?.startsWith("[");
    // A page that never read the app's save leaves it for the page that will.
    if (appSave && !reloadDraftsRestored) return;
    restoreDraftsAfterReload();
    if (appSave) {
      persistDraftsForReload();
      return;
    }
    const entry = historyEntryKey();
    if (!entry || (!drafts.size && !queuedUploads.size)) return;
    const save = (ordinaryOnly: boolean) => sessionStorage.setItem(RELOAD_DRAFTS_KEY,
      JSON.stringify({ entry, path: location.pathname + location.search, drafts: serializedDrafts(ordinaryOnly) }));
    try { save(false); }
    catch (error) {
      // A bulky uncertain upload must not evict a newer, unsent draft.
      if (!(error instanceof DOMException && error.name === "QuotaExceededError")) throw error;
      save(true);
    }
  } catch {
    // Blocked or full storage: no snapshot, and the earlier one was already consumed.
  }
}

function cloneDraft(draft: ChatDraft): ChatDraft {
  return {
    value: draft.value,
    images: draft.images.map((image) => ({ ...image })),
    documents: draft.documents.map((document) => ({ ...document })),
  };
}

function isEmptyDraft(draft: ChatDraft): boolean {
  return !draft.value && draft.images.length === 0 && draft.documents.length === 0;
}

export function getDraft(key: string): ChatDraft | null {
  restoreDraftsAfterReload();
  const draft = drafts.get(key);
  return draft ? cloneDraft(draft) : null;
}

export function setDraft(key: string, draft: ChatDraft): void {
  restoreDraftsAfterReload();
  if (isEmptyDraft(draft)) {
    drafts.delete(key);
  } else {
    drafts.set(key, cloneDraft(draft));
  }
  noteReferenceChange(key);
}

/** Puts text back into a draft that has none; a draft with text of its own stays as it is. */
export function insertDraftIfEmpty(key: string, text: string): void {
  const draft = getDraft(key) ?? { value: "", images: [], documents: [] };
  if (!draft.value.trim()) setDraft(key, { ...draft, value: text });
}

export function clearDraft(key: string): void {
  drafts.delete(key);
  noteReferenceChange(key);
}

export function mergeRestoredSubmissionText(submitted: string, current: string): string {
  if (!submitted.trim()) return current;
  if (!current) return submitted;
  return `${submitted}\n\n${current}`;
}

export function rememberQueuedUploads(sessionId: string, documents: readonly ChatDraftDocument[]) {
  const managed = documents.filter(doc => isManagedAttachmentId(doc.attachmentId)).map(doc => ({ ...doc }));
  if (!managed.length) return;
  restoreDraftsAfterReload();
  queuedUploads.set(sessionId, [...(queuedUploads.get(sessionId) ?? []), ...managed]);
  return () => {
    const remaining = queuedUploads.get(sessionId)?.filter(item => !managed.includes(item));
    if (remaining?.length) queuedUploads.set(sessionId, remaining);
    else queuedUploads.delete(sessionId);
  };
}

export function queuedUploadSnapshot(sessionId: string) {
  restoreDraftsAfterReload();
  return queuedUploads.get(sessionId);
}

function sameDocument(a: ChatDraftDocument, b: ChatDraftDocument) {
  return a.name === b.name && a.mimeType === b.mimeType && a.size === b.size && a.text === b.text;
}

type Queue = { steering: string[]; followUp: string[] };
export function reconcileQueuedUploads(sessionId: string, queue: Queue, previous: Queue) {
  const stored = queuedUploadSnapshot(sessionId);
  if (!stored) return;
  const listed = (value: Queue) => [...value.steering, ...value.followUp].flatMap(text => parseDocumentPrompt(text)?.documents ?? []);
  const before = listed(previous);
  const after = listed(queue);
  const remaining = stored.filter(item => !before.some(doc => sameDocument(item, doc)) || after.some(doc => sameDocument(item, doc)));
  if (remaining.length) queuedUploads.set(sessionId, remaining);
  else queuedUploads.delete(sessionId);
}

export function mergeRestoredQueuedMessages(messages: RestoredQueuedMessage[], uploads?: readonly ChatDraftDocument[]) {
  const documents: ChatDraftDocument[] = [];
  const parts: string[] = [];
  for (const { text, images } of messages) {
    // Decode each envelope before joining: its lengths describe one prompt.
    const parsed = parseDocumentPrompt(text);
    for (const doc of parsed?.documents ?? []) {
      const original = uploads?.find(item => sameDocument(item, doc));
      documents.push(original ? { ...original } : doc);
    }
    const value = parsed?.message ?? text;
    if (value.trim() && !(images?.length && value === "[Image]")) parts.push(value);
  }
  return {
    text: parts.join("\n\n"),
    images: messages.flatMap(({ images }) => images ?? []).map(({ data, mimeType }) => ({ data, mimeType })),
    ...(documents.length ? { documents } : {}),
  };
}

export function mergeRestoredSubmissionDraft(
  submittedText: string,
  submittedImages: ChatDraftImage[] | undefined,
  currentText: string,
  currentImages: ChatDraftImage[],
  submittedDocuments: ChatDraftDocument[] | undefined = undefined,
  currentDocuments: ChatDraftDocument[] = [],
): ChatDraft {
  const recentImages = currentImages.filter(isBase64ImageWithinLimits).slice(0, MAX_ATTACHED_IMAGES);
  const returnedImages = (submittedImages ?? []).filter(isBase64ImageWithinLimits)
    .slice(0, MAX_ATTACHED_IMAGES - recentImages.length);
  // Apply limits with the newer attachments first, then retain the original
  // display order. A keyed composer keeps an over-cap batch separately.
  const recentFiles = normalizeAttachedDocuments(currentDocuments);
  const allFiles = normalizeAttachedDocuments([...recentFiles, ...(submittedDocuments ?? [])]);
  return {
    value: mergeRestoredSubmissionText(submittedText, currentText),
    images: [...returnedImages, ...recentImages].map(({ data, mimeType }) => ({ data, mimeType })),
    documents: [...allFiles.slice(recentFiles.length), ...recentFiles],
  };
}

// Separate entries use the ordinary reload and upload-reference machinery.
// Only the opaque ticket reaches Rune, never a key, path or file payload.
function recoveryPrefix(key: string) { return `\0returned:${key.length}:${key}:`; }

export function uncertainRecovery(ticket: string | undefined) {
  return ticket?.startsWith("uncertain-") === true;
}

/** Detach the exact host draft before the SDK handoff. On reload the
 * request may already have reached the server, even if fetch rejects
 * just before pagehide. Either ordering leaves only an explicit recovery. */
export function beginDraftDelivery(key: string, submitted: ChatDraft) {
  const ticket = `uncertain-${createDraftId()}`;
  const saved = recoveryPrefix(key) + ticket;
  const release = holdSubmittedAttachments(key, submitted.documents);
  awaitingReceipt.set(ticket, saved);
  if (drafts.has(key)) moveDraft(key, saved);
  else setDraft(saved, submitted);
  return (outcome: SubmissionOutcome) => {
    const id = awaitingReceipt.get(ticket);
    if (!id) return;
    awaitingReceipt.delete(ticket);
    if (outcome !== "unknown") {
      draftIds.delete(id);
      clearDraft(id);
    }
    release(outcome);
  };
}

export function nextDraftRecovery(key: string): string | undefined {
  restoreDraftsAfterReload();
  const prefix = recoveryPrefix(key);
  let first: string | undefined;
  for (const id of drafts.keys()) {
    if (!id.startsWith(prefix)) continue;
    const ticket = id.slice(prefix.length);
    if (awaitingReceipt.has(ticket)) continue;
    if (uncertainRecovery(ticket)) return ticket;
    first ??= ticket;
  }
  return first;
}

function moveDraft(from: string, to: string) {
  const draft = drafts.get(from);
  if (!draft) return;
  const id = draftIds.get(from);
  if (id) draftIds.set(to, id);
  draftIds.delete(from);
  clearDraft(from);
  setDraft(to, draft);
}

export function recoverDraft(key: string, ticket: string, rememberSwap?: (rollback: () => void) => void): boolean {
  if (!ticket || nextDraftRecovery(key) !== ticket) return false;
  const prefix = recoveryPrefix(key);
  // A swap, never a send. Rotate even a nonempty draft to the end, with
  // its own protection ID, so further saved submissions remain reachable.
  const previous = prefix + createDraftId();
  moveDraft(key, previous);
  moveDraft(prefix + ticket, key);
  // Rune acknowledges a text replacement with its exact new value. Until
  // then an edit can still belong to the previous draft (even an empty one).
  rememberSwap?.(() => {
    moveDraft(key, prefix + (uncertainRecovery(ticket) ? "uncertain-" : "") + createDraftId());
    moveDraft(previous, key);
  });
  return true;
}

export function keepReturnedDraft(key: string, draft: ChatDraft) {
  if (!key || isEmptyDraft(draft)) return;
  // Multiple recalled messages can exceed every per-message limit. Split
  // without reordering or dropping any independently valid document.
  const media = draft.images.filter(isBase64ImageWithinLimits);
  const files = draft.documents.filter(isAttachedDocumentWithinLimits);
  let image = 0, file = 0;
  do {
    const start = file;
    while (file < files.length && normalizeAttachedDocuments(files.slice(start, file + 1)).length === file - start + 1) file++;
    const value = image === 0 ? draft.value : "";
    const images = media.slice(image, image + MAX_ATTACHED_IMAGES);
    const documents = files.slice(start, file);
    setDraft(recoveryPrefix(key) + createDraftId(), { value, images, documents });
    image += MAX_ATTACHED_IMAGES;
  } while (image < media.length || file < files.length);
}

function mergedDraft(current: ChatDraft, submitted: ChatDraft): ChatDraft | null {
  const merged = mergeRestoredSubmissionDraft(submitted.value, submitted.images, current.value, current.images, submitted.documents, current.documents);
  return merged.images.length === submitted.images.length + current.images.length &&
    merged.documents.length === submitted.documents.length + current.documents.length ? merged : null;
}

export function restoreDraftSubmission(
  key: string,
  text: string,
  images?: ChatDraftImage[],
  documents?: ChatDraftDocument[],
  current: ChatDraft = getDraft(key) ?? { value: "", images: [], documents: [] },
): ChatDraft {
  const submitted = { value: text, images: images ?? [], documents: documents ?? [] };
  const restored = mergedDraft(current, submitted);
  if (!restored) {
    keepReturnedDraft(key, submitted);
    return current;
  }
  setDraft(key, restored);
  return restored;
}

export function rekeyDraft(
  previousKey: string,
  nextKey: string,
  currentDraft?: ChatDraft,
): ChatDraft | null {
  if (previousKey === nextKey) return currentDraft ? cloneDraft(currentDraft) : getDraft(nextKey);

  const storedPrevious = getDraft(previousKey);
  const prefix = recoveryPrefix(previousKey);
  for (const id of [...drafts.keys()]) {
    if (!id.startsWith(prefix)) continue;
    const ticket = id.slice(prefix.length);
    const moved = recoveryPrefix(nextKey) + ticket;
    if (awaitingReceipt.get(ticket) === id) awaitingReceipt.set(ticket, moved);
    moveDraft(id, moved);
  }
  const previous = currentDraft && !isEmptyDraft(currentDraft)
    ? cloneDraft(currentDraft)
    : (storedPrevious ?? (currentDraft ? cloneDraft(currentDraft) : null));
  const next = getDraft(nextKey);
  const merged = previous && next ? mergedDraft(previous, next) : previous;
  if (previous && next && !merged) {
    // Neither batch fits into the other. Move each WITH its protection ID.
    // Replacing the destination listing first would release a file before
    // the server had confirmed a new listing for the saved draft.
    moveDraft(nextKey, recoveryPrefix(nextKey) + createDraftId());
  }
  // When they fit, release the source only after the union is confirmed.
  const previousDraftId = draftIds.get(previousKey);
  draftIds.delete(previousKey);
  if (previousDraftId && !draftIds.has(nextKey)) draftIds.set(nextKey, previousDraftId);
  clearDraft(previousKey);
  if (!previous) return next;

  const active = merged ?? previous;
  setDraft(nextKey, active);
  return cloneDraft(active);
}

function managedAttachmentIds(documents: readonly ChatDraftDocument[] | undefined): string[] {
  const ids: string[] = [];
  for (const document of documents ?? []) {
    if (document.attachmentId && !ids.includes(document.attachmentId)) ids.push(document.attachmentId);
  }
  return ids;
}

function createDraftId(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === "function") return cryptoApi.randomUUID();
  // randomUUID needs a secure context; a LAN address over http still has getRandomValues.
  const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The draftId uploads and reference updates for this draft key use; created on first use. */
export function getDraftAttachmentId(key: string): string {
  restoreDraftsAfterReload();
  let draftId = draftIds.get(key);
  if (!draftId) {
    draftId = createDraftId();
    draftIds.set(key, draftId);
  }
  return draftId;
}

/**
 * Only a change in a key's attachment set reaches the network; typing into a draft that carries
 * attachments recomputes this short signature and stops there.
 */
function noteReferenceChange(key: string): void {
  const ids = managedAttachmentIds(drafts.get(key)?.documents);
  const draftId = ids.length ? getDraftAttachmentId(key) : draftIds.get(key);
  // An upload can land in a different draft than it started in (rekey, session switch).
  for (const [awaitingDraftId, awaiting] of awaitingAdoption) {
    for (const id of ids) awaiting.delete(id);
    if (awaiting.size === 0) awaitingAdoption.delete(awaitingDraftId);
  }
  const signature = `${draftId ?? ""}|${ids.join(",")}`;
  if (keyReferenceSignatures.get(key) === signature) return;
  if (ids.length === 0 && !draftId) keyReferenceSignatures.delete(key);
  else keyReferenceSignatures.set(key, signature);
  scheduleDraftReferenceSync();
}

/**
 * Keeps a submission's attachments listed under the draft's id until its outcome is known.
 * `accepted` and `returned` release them; `unknown` keeps them for the rest of this page.
 */
export function holdSubmittedAttachments(
  key: string,
  documents: readonly ChatDraftDocument[] | undefined,
): (outcome: SubmissionOutcome | void) => void {
  const ids = managedAttachmentIds(documents);
  if (ids.length === 0) return () => {};
  const token = ++nextSubmissionHold;
  submissionHolds.set(token, { draftId: getDraftAttachmentId(key), ids });
  return (outcome) => {
    if (outcome !== "accepted" && outcome !== "returned") return;
    const hold = submissionHolds.get(token);
    if (!hold) return;
    submissionHolds.delete(token);
    if (outcome === "accepted") {
      const pending = handoffs.get(hold.draftId) ?? new Set<string>();
      for (const id of hold.ids) pending.add(id);
      handoffs.set(hold.draftId, pending);
    }
    scheduleDraftReferenceSync();
  };
}

/**
 * Brackets one upload into the key's draft. While any upload is open no reference update for
 * that draftId is sent, so a `[]` cannot overtake the server's own registration of the new file.
 * `end(id)` keeps the saved id listed until a draft holds it; `end(null)` lets it go.
 */
export async function beginDraftUpload(key: string): Promise<{
  draftId: string;
  end: (adoptedAttachmentId: string | null) => void;
}> {
  const draftId = getDraftAttachmentId(key);
  pendingUploads.set(draftId, (pendingUploads.get(draftId) ?? 0) + 1);
  await inflightPuts.get(draftId);
  let ended = false;
  return {
    draftId,
    end(adoptedAttachmentId) {
      if (ended) return;
      ended = true;
      const remaining = (pendingUploads.get(draftId) ?? 1) - 1;
      if (remaining > 0) pendingUploads.set(draftId, remaining);
      else pendingUploads.delete(draftId);
      if (adoptedAttachmentId) {
        const awaiting = awaitingAdoption.get(draftId) ?? new Set<string>();
        awaiting.add(adoptedAttachmentId);
        awaitingAdoption.set(draftId, awaiting);
      }
      // The server registered the upload on its own; what it holds now is unknown.
      syncedReferences.set(draftId, STALE_REFERENCES);
      scheduleDraftReferenceSync();
    },
  };
}

/** The composer dropped an uploaded attachment before any draft recorded it. */
export function releaseUploadedAttachment(attachmentId: string): void {
  for (const [draftId, awaiting] of awaitingAdoption) {
    if (!awaiting.delete(attachmentId)) continue;
    if (awaiting.size === 0) awaitingAdoption.delete(draftId);
    scheduleDraftReferenceSync();
  }
}

function desiredReferences(): Map<string, string[]> {
  const desired = new Map<string, Set<string>>();
  const add = (draftId: string, ids: Iterable<string>) => {
    const set = desired.get(draftId) ?? new Set<string>();
    for (const id of ids) set.add(id);
    desired.set(draftId, set);
  };
  for (const [key, draftId] of draftIds) add(draftId, managedAttachmentIds(drafts.get(key)?.documents));
  for (const { draftId, ids } of submissionHolds.values()) add(draftId, ids);
  for (const [draftId, ids] of awaitingAdoption) add(draftId, ids);
  for (const draftId of syncedReferences.keys()) add(draftId, []);
  for (const draftId of handoffs.keys()) add(draftId, []);
  return new Map([...desired].map(([draftId, ids]) => [draftId, [...ids].sort()]));
}

/** Handed-off ids the next update for this draftId must report, i.e. the ones it no longer lists. */
function handoffsLeaving(draftId: string, ids: readonly string[]): string[] {
  const pending = handoffs.get(draftId);
  if (!pending) return [];
  // A handed-off id that is back in a draft is that draft's to protect again.
  for (const id of ids) pending.delete(id);
  if (pending.size === 0) handoffs.delete(draftId);
  return [...pending].sort();
}

async function sendDraftReferences(): Promise<void> {
  const sender = referenceSender;
  if (!sender) return;
  const changes = [...desiredReferences()]
    .filter(([draftId, ids]) => {
      if (pendingUploads.has(draftId)) return false;
      const synced = syncedReferences.get(draftId);
      if (handoffsLeaving(draftId, ids).length > 0) return true;
      return ids.length === 0 ? synced !== undefined : synced !== ids.join(",");
    });
  // Additions first; a release goes out only once every addition in the round is confirmed and
  // no upload is still open, so files moved between drafts are never left without a listing.
  let additionFailed = pendingUploads.size > 0;
  let anyFailed = false;
  for (const [draftId, ids] of [...changes.filter(([, ids]) => ids.length > 0), ...changes.filter(([, ids]) => ids.length === 0)]) {
    if (ids.length === 0 && additionFailed) continue;
    // Only this snapshot is cleared on success; a submission accepted meanwhile stays pending.
    const sent = handoffsLeaving(draftId, ids);
    const put = sender(draftId, ids, sent).then(
      () => {
        if (ids.length === 0) syncedReferences.delete(draftId);
        else syncedReferences.set(draftId, ids.join(","));
        const pending = handoffs.get(draftId);
        if (pending) {
          for (const id of sent) pending.delete(id);
          if (pending.size === 0) handoffs.delete(draftId);
        }
      },
      () => {
        // The server keeps its previous set and handoffs; a later round retries.
        anyFailed = true;
        if (ids.length > 0) additionFailed = true;
      },
    );
    inflightPuts.set(draftId, put);
    await put;
    if (inflightPuts.get(draftId) === put) inflightPuts.delete(draftId);
  }
  if (anyFailed) scheduleReferenceRetry();
  else retryDelayMs = REFERENCE_RETRY_MIN_MS;
}

const REFERENCE_RETRY_MIN_MS = 5_000;
const REFERENCE_RETRY_MAX_MS = 60_000;
let retryDelayMs = REFERENCE_RETRY_MIN_MS;
let retryPending = false;

/** A rejected or unreachable update (e.g. `503 busy`) is retried even if nothing else changes. */
function scheduleReferenceRetry(): void {
  if (retryPending) return;
  retryPending = true;
  const timer = setTimeout(() => {
    retryPending = false;
    scheduleDraftReferenceSync();
  }, retryDelayMs);
  // Node keeps a pending timer alive; a page does not care.
  if (typeof timer === "object" && "unref" in timer) timer.unref();
  retryDelayMs = Math.min(retryDelayMs * 2, REFERENCE_RETRY_MAX_MS);
}

function scheduleDraftReferenceSync(): void {
  if (!referenceSender) return;
  if (flushPromise) {
    flushAgain = true;
    return;
  }
  flushPromise = Promise.resolve()
    .then(sendDraftReferences)
    .finally(() => {
      flushPromise = null;
      if (flushAgain) {
        flushAgain = false;
        scheduleDraftReferenceSync();
      }
    });
}

/** Resolves once every scheduled reference update has been sent (or failed). */
export async function flushDraftReferences(): Promise<void> {
  while (flushPromise) await flushPromise;
}

/** Replaces the transport for reference updates; tests pass a recorder, `null` turns syncing off. */
export function setDraftReferenceSender(sender: DraftReferenceSender | null): void {
  referenceSender = sender;
}
