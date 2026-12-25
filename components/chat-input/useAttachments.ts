import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { useI18n } from "@/hooks/useI18n";
import { isCompanyModeOn, isCompanyModeSurelyOff } from "@/hooks/useCompanyMode";
import { maskCompanyImage } from "@/lib/company-mode";
import { beginDraftUpload, getDraft, releaseUploadedAttachment, setDraft } from "@/lib/draft-store";
import { DEFAULT_ATTACHMENT_SETTINGS, attachmentUploadLimitBytes, fetchAttachmentSettings } from "@/lib/attachment-settings";
import type { AudioTranscriptionPlan } from "@/lib/attachment-audio-types";
import { MAX_ATTACHED_IMAGE_BYTES, MAX_ATTACHED_IMAGES } from "@/lib/image-attachments";
import {
  DOCUMENT_MIME_BY_KIND,
  DocumentAttachmentError,
  MAX_ATTACHED_DOCUMENT_BYTES,
  MAX_ATTACHED_DOCUMENT_TEXT_CHARS,
  MAX_ATTACHED_DOCUMENTS,
  MAX_ATTACHED_PDF_PAGES,
  MAX_TOTAL_ATTACHED_DOCUMENT_BYTES,
  MAX_TOTAL_ATTACHED_DOCUMENT_TEXT_CHARS,
  classifyAttachmentFiles,
  decodeTextAttachment,
  describeStoredAttachment,
  extractAttachedDocument,
  formatAttachmentSize,
  getSupportedDocumentKind,
  uploadChatAttachment,
} from "@/lib/document-attachments";
import {
  TRANSCRIPT_SECTION,
  UNKEYED_DRAFT_KEY,
  draftDocumentsToComposerDocuments,
  draftImageToAttachedImage,
  draftImagesToAttachedImages,
  imageToDraftImage,
  isTranscriptionBusy,
  nextDocumentId,
  revokeImagePreview,
  toDraftDocument,
  type AttachedImage,
  type ComposerDocument,
} from "./attachments";

class TranscriptionRequestError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
    readonly completedParts: number | null,
    readonly parts: number | null,
  ) {
    super(message);
  }
}

/** The JSON object of a transcription response; a non-2xx answer throws its `{code, error}`. */
async function readTranscriptionBody(response: Response): Promise<Record<string, unknown>> {
  const parsed: unknown = await response.json().catch(() => null);
  const body: Record<string, unknown> = parsed && typeof parsed === "object" ? { ...parsed } : {};
  if (response.ok) return body;
  const completedParts = typeof body.completedParts === "number" ? body.completedParts : null;
  const parts = typeof body.parts === "number" ? body.parts : null;
  throw new TranscriptionRequestError(
    typeof body.error === "string" ? body.error : `HTTP ${response.status}`,
    typeof body.code === "string" ? body.code : null,
    completedParts,
    parts,
  );
}

function toTranscriptionPlan(body: Record<string, unknown>): AudioTranscriptionPlan {
  if (
    typeof body.requiresConfirmation !== "boolean"
    || typeof body.estimatedCalls !== "number"
    || typeof body.notice !== "string"
    || (body.durationSeconds !== null && typeof body.durationSeconds !== "number")
    || (body.processing !== "direct" && body.processing !== "compress-and-split")
  ) {
    throw new TranscriptionRequestError("Invalid transcription plan", null, null, null);
  }
  return {
    durationSeconds: body.durationSeconds,
    estimatedCalls: body.estimatedCalls,
    requiresConfirmation: body.requiresConfirmation,
    processing: body.processing,
    notice: body.notice,
  };
}

/** Whether a chip with this text and byte size stays within the limits shared by all chips. */
function fitsBesideAttached(documents: readonly ComposerDocument[], id: number, textLength: number, bytes: number): boolean {
  const others = documents.filter((document) => document.id !== id);
  return textLength <= MAX_ATTACHED_DOCUMENT_TEXT_CHARS
    && others.reduce((total, document) => total + document.text.length, 0) + textLength <= MAX_TOTAL_ATTACHED_DOCUMENT_TEXT_CHARS
    && others.reduce((total, document) => total + document.size, 0) + bytes <= MAX_TOTAL_ATTACHED_DOCUMENT_BYTES;
}

/**
 * The composer's images and document chips and everything that fills or empties them: reading,
 * extracting, uploading, transcribing and removing. Refs mirror the lists for async work.
 */
export function useAttachments({ draftKey, draftKeyRef, sessionId, t }: {
  draftKey: string | undefined;
  draftKeyRef: RefObject<string | undefined>;
  sessionId: string | undefined;
  t: ReturnType<typeof useI18n>["t"];
}) {
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>(() => (
    draftKey ? draftImagesToAttachedImages(getDraft(draftKey)?.images) : []
  ));
  const [attachedDocuments, setAttachedDocuments] = useState<ComposerDocument[]>(() => (
    draftKey ? draftDocumentsToComposerDocuments(getDraft(draftKey)?.documents) : []
  ));
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const readyDocuments = useMemo(
    () => attachedDocuments.filter((document) => document.status === "ready"),
    [attachedDocuments],
  );
  const [maskingImages, setMaskingImages] = useState(0);
  // Images waiting on company mode, whether for the setting or for the masked copy.
  const [heldImages, setHeldImages] = useState(0);
  // A transcription still deciding or running holds the message like an extraction does, and so
  // does an image waiting on company mode.
  const isExtractingDocument = heldImages > 0 || attachedDocuments.some((document) => document.status !== "ready" || isTranscriptionBusy(document));
  // Saved audio that still has no transcript gets a row under the chips: its plan, progress or choice.
  const transcriptionDocuments = attachedDocuments.filter((document) => (
    document.stored === "audio"
    && document.attachmentId
    && document.storedInfo
    && (document.transcription !== undefined || !document.text.includes(TRANSCRIPT_SECTION))
  ));
  const attachedImagesRef = useRef(attachedImages);
  const pendingImageCountRef = useRef(0);
  const attachedDocumentsRef = useRef(attachedDocuments);
  attachedImagesRef.current = attachedImages;
  attachedDocumentsRef.current = attachedDocuments;

  // The draft each image still being masked belongs to; the user may switch conversations meanwhile.
  const imageTargetsRef = useRef(new Set<{ key: string | undefined }>());
  const mountedRef = useRef(true);
  const rekeyPendingImages = useCallback((previousKey: string, nextKey: string) => {
    imageTargetsRef.current.forEach((target) => { if (target.key === previousKey) target.key = nextKey; });
  }, []);

  const processImageFiles = useCallback(async (files: File[]) => {
    const remaining = Math.max(
      0,
      MAX_ATTACHED_IMAGES - attachedImagesRef.current.length - pendingImageCountRef.current,
    );
    const oversized = files.filter((f) => f.size > MAX_ATTACHED_IMAGE_BYTES);
    if (oversized.length > 0) {
      setAttachmentError(t("chat.attachImageTooLarge", {
        name: oversized.map((file) => file.name).join(", "),
        limit: formatAttachmentSize(MAX_ATTACHED_IMAGE_BYTES),
      }));
    }
    const withinSize = files.filter((f) => f.size <= MAX_ATTACHED_IMAGE_BYTES);
    const imageFiles = withinSize.slice(0, remaining);
    if (imageFiles.length < withinSize.length) {
      setAttachmentError(t("chat.attachImageLimit", { count: MAX_ATTACHED_IMAGES }));
    }
    if (!imageFiles.length) return;
    pendingImageCountRef.current += imageFiles.length;
    const target = { key: draftKeyRef.current };
    imageTargetsRef.current.add(target);
    const held = !isCompanyModeSurelyOff();
    if (held) setHeldImages((count) => count + imageFiles.length);
    let masking = false;
    try {
      const companyMode = await isCompanyModeOn();
      if (companyMode === null) {
        // Unknown is not off: the image stays out until the setting can be read.
        setAttachmentError(t("company.checkFailed"));
        return;
      }
      masking = companyMode;
      if (masking) setMaskingImages((count) => count + imageFiles.length);
      const failed: string[] = [];
      const newImages = (await Promise.all(
        imageFiles.map(async (file): Promise<AttachedImage | null> => {
          const data = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            // result is "data:<mime>;base64,<data>"
            reader.onload = () => resolve((reader.result as string).split(",")[1]);
            reader.onerror = reject;
            reader.readAsDataURL(file);
          });
          if (!masking) return { data, mimeType: file.type, previewUrl: URL.createObjectURL(file) };
          try {
            const masked = await maskCompanyImage({ data, mimeType: file.type });
            // The preview is built from the masked bytes, so it shows exactly what will be sent.
            return { ...draftImageToAttachedImage({ data: masked.data, mimeType: masked.mimeType }), review: masked.review };
          } catch {
            failed.push(file.name);
            return null;
          }
        })
      )).filter((image) => image !== null);
      // Reported even after a switch to another conversation: the image will not be in its draft.
      if (failed.length && mountedRef.current) setAttachmentError(t("company.maskFailed", { name: failed.join(", ") }));
      if (!mountedRef.current || target.key !== draftKeyRef.current) {
        newImages.forEach(revokeImagePreview);
        if (target.key && newImages.length) {
          const draft = getDraft(target.key) ?? { value: "", images: [], documents: [] };
          setDraft(target.key, { ...draft, images: [...draft.images, ...newImages.map(imageToDraftImage)].slice(0, MAX_ATTACHED_IMAGES) });
        }
        return;
      }
      setAttachedImages((prev) => {
        const accepted = newImages.slice(0, Math.max(0, MAX_ATTACHED_IMAGES - prev.length));
        newImages.slice(accepted.length).forEach(revokeImagePreview);
        const next = [...prev, ...accepted];
        attachedImagesRef.current = next;
        return next;
      });
    } finally {
      imageTargetsRef.current.delete(target);
      pendingImageCountRef.current -= imageFiles.length;
      if (masking) setMaskingImages((count) => count - imageFiles.length);
      if (held) setHeldImages((count) => count - imageFiles.length);
    }
  }, [draftKeyRef, t]);

  const replaceComposerDocument = useCallback((id: number, next: ComposerDocument | null): boolean => {
    if (!attachedDocumentsRef.current.some((document) => document.id === id)) return false;
    const documents = next
      ? attachedDocumentsRef.current.map((document) => (document.id === id ? next : document))
      : attachedDocumentsRef.current.filter((document) => document.id !== id);
    attachedDocumentsRef.current = documents;
    setAttachedDocuments(documents);
    return true;
  }, []);

  /** Stored-attachment chips are found by server id: a rebuilt chip gets a new composer id. */
  const updateByAttachment = useCallback((attachmentId: string, update: (document: ComposerDocument) => ComposerDocument): boolean => {
    if (!attachedDocumentsRef.current.some((document) => document.attachmentId === attachmentId)) return false;
    const documents = attachedDocumentsRef.current.map((document) => (
      document.attachmentId === attachmentId ? update(document) : document
    ));
    attachedDocumentsRef.current = documents;
    setAttachedDocuments(documents);
    return true;
  }, []);

  /**
   * A result for a chip this composer no longer shows (the user switched conversations) still
   * belongs to the draft it started in; a chip the user removed from this draft stays removed.
   */
  const updateStoredDraftAttachment = useCallback((key: string | undefined, attachmentId: string, update: (document: ComposerDocument) => ComposerDocument) => {
    if (!key || key === draftKeyRef.current) return;
    const draft = getDraft(key);
    if (!draft?.documents.some((document) => document.attachmentId === attachmentId)) return;
    setDraft(key, {
      ...draft,
      documents: draftDocumentsToComposerDocuments(draft.documents)
        .map((document) => (document.attachmentId === attachmentId ? update(document) : document))
        .map(toDraftDocument),
    });
  }, [draftKeyRef]);

  const uploadControllersRef = useRef(new Map<number, AbortController>());
  const transcriptionControllersRef = useRef(new Map<string, AbortController>());
  const removedDocumentIdsRef = useRef(new Set<number>());

  /** The saved-file reference with the transcript added, or null when it would not fit the text limits. */
  const withTranscript = useCallback((document: ComposerDocument, transcript: string, others: readonly ComposerDocument[]): ComposerDocument | null => {
    if (!document.storedInfo) return null;
    const othersText = others.reduce((total, other) => total + (other.attachmentId === document.attachmentId ? 0 : other.text.length), 0);
    const allowance = Math.min(MAX_ATTACHED_DOCUMENT_TEXT_CHARS, MAX_TOTAL_ATTACHED_DOCUMENT_TEXT_CHARS - othersText);
    const text = describeStoredAttachment({ ...document.storedInfo, transcript }, allowance);
    if (text.length > allowance) return null;
    return { ...document, text, size: new TextEncoder().encode(text).byteLength, transcription: undefined };
  }, []);

  const transcriptionErrorText = useCallback((error: unknown): string => {
    if (error instanceof TranscriptionRequestError && error.code === "media_tool_unavailable") return t("chat.transcribeToolMissing");
    if (error instanceof TranscriptionRequestError && error.code === "transcription_failed" && error.completedParts !== null && error.parts !== null) {
      return t("chat.transcribePartialFailed", { done: error.completedParts, total: error.parts });
    }
    return error instanceof Error ? error.message : String(error);
  }, [t]);

  const runTranscription = useCallback(async (attachmentId: string, confirmed: boolean) => {
    const key = draftKeyRef.current;
    const target = attachedDocumentsRef.current.find((document) => document.attachmentId === attachmentId);
    if (!target?.storedInfo) return;
    const plan = target.transcription?.state === "confirm" ? target.transcription.plan : null;
    transcriptionControllersRef.current.get(attachmentId)?.abort();
    const controller = new AbortController();
    transcriptionControllersRef.current.set(attachmentId, controller);
    updateByAttachment(attachmentId, (document) => ({ ...document, transcription: { state: "running", plan } }));
    try {
      const body = await readTranscriptionBody(await fetch(
        `/api/attachments/${encodeURIComponent(attachmentId)}/transcription`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ confirmed }),
          signal: controller.signal,
        },
      ));
      if (typeof body.transcript !== "string") throw new TranscriptionRequestError("Invalid transcription result", null, null, null);
      const transcript = body.transcript;
      // A transcript that does not fit is reported on the chip's own row, like any other failure.
      const apply = (document: ComposerDocument) => withTranscript(document, transcript, attachedDocumentsRef.current)
        ?? { ...document, transcription: { state: "failed" as const, error: t("chat.transcribeTooLong") } };
      if (!updateByAttachment(attachmentId, apply)) {
        updateStoredDraftAttachment(key, attachmentId, (document) => (
          withTranscript(document, transcript, []) ?? document
        ));
      }
    } catch (error) {
      if (controller.signal.aborted) {
        updateByAttachment(attachmentId, (document) => ({ ...document, transcription: { state: "skipped" } }));
        return;
      }
      if (error instanceof TranscriptionRequestError && error.code === "confirmation_required") {
        // The server measured more than this composer assumed; ask before any call.
        void requestTranscriptionPlanRef.current?.(attachmentId);
        return;
      }
      const message = transcriptionErrorText(error);
      updateByAttachment(attachmentId, (document) => ({ ...document, transcription: { state: "failed", error: message } }));
    } finally {
      if (transcriptionControllersRef.current.get(attachmentId) === controller) {
        transcriptionControllersRef.current.delete(attachmentId);
      }
    }
  }, [draftKeyRef, t, transcriptionErrorText, updateByAttachment, updateStoredDraftAttachment, withTranscript]);

  const requestTranscriptionPlanRef = useRef<((attachmentId: string) => Promise<void>) | null>(null);
  /** Reads the plan first; only a plan that needs no confirmation starts transcribing on its own. */
  const requestTranscriptionPlan = useCallback(async (attachmentId: string) => {
    transcriptionControllersRef.current.get(attachmentId)?.abort();
    const controller = new AbortController();
    transcriptionControllersRef.current.set(attachmentId, controller);
    updateByAttachment(attachmentId, (document) => ({ ...document, transcription: { state: "planning" } }));
    let plan: AudioTranscriptionPlan;
    try {
      plan = toTranscriptionPlan(await readTranscriptionBody(await fetch(
        `/api/attachments/${encodeURIComponent(attachmentId)}/transcription`,
        { cache: "no-store", signal: controller.signal },
      )));
    } catch (error) {
      if (controller.signal.aborted) {
        updateByAttachment(attachmentId, (document) => ({ ...document, transcription: { state: "skipped" } }));
      } else {
        const message = transcriptionErrorText(error);
        updateByAttachment(attachmentId, (document) => ({ ...document, transcription: { state: "failed", error: message } }));
      }
      return;
    } finally {
      if (transcriptionControllersRef.current.get(attachmentId) === controller) {
        transcriptionControllersRef.current.delete(attachmentId);
      }
    }
    if (!plan.requiresConfirmation) {
      await runTranscription(attachmentId, false);
      return;
    }
    updateByAttachment(attachmentId, (document) => ({ ...document, transcription: { state: "confirm", plan } }));
  }, [runTranscription, transcriptionErrorText, updateByAttachment]);
  requestTranscriptionPlanRef.current = requestTranscriptionPlan;

  const cancelTranscription = useCallback((attachmentId: string) => {
    const controller = transcriptionControllersRef.current.get(attachmentId);
    if (controller) {
      controller.abort();
      return;
    }
    updateByAttachment(attachmentId, (document) => ({ ...document, transcription: { state: "skipped" } }));
  }, [updateByAttachment]);

  /**
   * Saves the file behind a pending chip on the server, byte for byte, and turns the chip into a
   * reference to its path. A failure removes the chip and says why.
   */
  const storeFileAttachment = useCallback(async (file: File, kind: "audio" | "file", pending: ComposerDocument) => {
    const uploadLimitBytes = attachmentUploadLimitBytes(await fetchAttachmentSettings().catch(() => DEFAULT_ATTACHMENT_SETTINGS));
    if (file.size > uploadLimitBytes) {
      if (replaceComposerDocument(pending.id, null)) {
        setAttachmentError(t("chat.attachStoredTooLarge", { name: file.name, limit: formatAttachmentSize(uploadLimitBytes) }));
      }
      return;
    }
    const storing: ComposerDocument = { ...pending, mimeType: "text/plain", stored: kind, status: "uploading", size: 0, sourceSize: file.size };
    if (!replaceComposerDocument(pending.id, storing)) return;
    const key = draftKeyRef.current ?? UNKEYED_DRAFT_KEY;
    const upload = await beginDraftUpload(key);
    let adoptedId: string | null = null;
    const controller = new AbortController();
    uploadControllersRef.current.set(pending.id, controller);
    try {
      if (removedDocumentIdsRef.current.has(pending.id)) return;
      const stored = await uploadChatAttachment(file, { sessionId, draftId: upload.draftId, signal: controller.signal });
      const othersText = attachedDocumentsRef.current
        .filter((document) => document.id !== pending.id)
        .reduce((total, document) => total + document.text.length, 0);
      const text = describeStoredAttachment(
        { path: stored.path, size: stored.size, mimeType: stored.mimeType },
        Math.min(MAX_ATTACHED_DOCUMENT_TEXT_CHARS, MAX_TOTAL_ATTACHED_DOCUMENT_TEXT_CHARS - othersText),
      );
      const size = new TextEncoder().encode(text).byteLength;
      if (!fitsBesideAttached(attachedDocumentsRef.current, pending.id, text.length, size)) {
        if (replaceComposerDocument(pending.id, null)) {
          setAttachmentError(t("chat.attachTotalTooLarge", {
            limit: formatAttachmentSize(MAX_TOTAL_ATTACHED_DOCUMENT_BYTES),
          }));
        }
        return;
      }
      const ready: ComposerDocument = {
        ...storing,
        attachmentId: stored.id,
        text,
        size,
        status: "ready",
        storedInfo: { path: stored.path, size: stored.size, mimeType: stored.mimeType },
        ...(kind === "audio" ? { transcription: { state: "planning" as const } } : {}),
      };
      if (replaceComposerDocument(pending.id, ready)) {
        adoptedId = stored.id;
      } else if (!removedDocumentIdsRef.current.has(pending.id) && key !== draftKeyRef.current) {
        // The conversation changed while saving; the chip belongs to the draft it was added to.
        const draft = getDraft(key) ?? { value: "", images: [], documents: [] };
        setDraft(key, { ...draft, documents: [...draft.documents, toDraftDocument(ready)] });
        adoptedId = stored.id;
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (replaceComposerDocument(pending.id, null)) {
        setAttachmentError(t("chat.attachUploadFailed", {
          name: file.name,
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    } finally {
      uploadControllersRef.current.delete(pending.id);
      upload.end(adoptedId);
    }
    if (adoptedId && kind === "audio" && attachedDocumentsRef.current.some((document) => document.attachmentId === adoptedId)) {
      void requestTranscriptionPlan(adoptedId);
    }
  }, [draftKeyRef, replaceComposerDocument, requestTranscriptionPlan, sessionId, t]);

  /**
   * Audio and every other file: text that decodes and fits is inlined like a document; the rest is
   * saved on the server (never read whole into the page) and attached as its path. Audio then gets
   * its transcription plan.
   */
  const processFileAttachments = useCallback(async (files: File[], kind: "audio" | "file") => {
    for (const file of files) {
      if (attachedDocumentsRef.current.length >= MAX_ATTACHED_DOCUMENTS) {
        setAttachmentError(t("chat.attachLimit", { count: MAX_ATTACHED_DOCUMENTS }));
        continue;
      }
      const inlineCandidate = kind === "file" && file.size <= MAX_ATTACHED_DOCUMENT_BYTES;
      const pending: ComposerDocument = {
        id: nextDocumentId(),
        name: file.name,
        mimeType: "text/plain",
        // A file headed for storage counts by its reference text, not by its bytes.
        size: inlineCandidate ? file.size : 0,
        text: "",
        status: inlineCandidate ? "extracting" : "uploading",
        sourceSize: file.size,
      };
      const withPending = [...attachedDocumentsRef.current, pending];
      attachedDocumentsRef.current = withPending;
      setAttachedDocuments(withPending);

      if (inlineCandidate) {
        const text = await file.arrayBuffer().then((buffer) => decodeTextAttachment(new Uint8Array(buffer)), () => null);
        if (text !== null && fitsBesideAttached(attachedDocumentsRef.current, pending.id, text.length, file.size)) {
          replaceComposerDocument(pending.id, { ...pending, text, status: "ready" });
          continue;
        }
      }
      await storeFileAttachment(file, kind, pending);
    }
  }, [replaceComposerDocument, storeFileAttachment, t]);

  const processDocumentFiles = useCallback(async (files: File[]) => {
    for (const file of files) {
      const kind = getSupportedDocumentKind(file);
      if (!kind) continue;
      if (attachedDocumentsRef.current.length >= MAX_ATTACHED_DOCUMENTS) {
        setAttachmentError(t("chat.attachLimit", { count: MAX_ATTACHED_DOCUMENTS }));
        continue;
      }
      if (file.size > MAX_ATTACHED_DOCUMENT_BYTES) {
        setAttachmentError(t("chat.attachTooLarge", {
          name: file.name,
          limit: formatAttachmentSize(MAX_ATTACHED_DOCUMENT_BYTES),
        }));
        continue;
      }
      const currentBytes = attachedDocumentsRef.current.reduce((total, document) => total + document.size, 0);
      if (currentBytes + file.size > MAX_TOTAL_ATTACHED_DOCUMENT_BYTES) {
        setAttachmentError(t("chat.attachTotalTooLarge", {
          limit: formatAttachmentSize(MAX_TOTAL_ATTACHED_DOCUMENT_BYTES),
        }));
        continue;
      }

      const pending: ComposerDocument = {
        id: nextDocumentId(),
        name: file.name,
        mimeType: DOCUMENT_MIME_BY_KIND[kind],
        size: file.size,
        text: "",
        status: "extracting",
      };
      const withPending = [...attachedDocumentsRef.current, pending];
      attachedDocumentsRef.current = withPending;
      setAttachedDocuments(withPending);

      try {
        const extracted = await extractAttachedDocument(file);
        const currentTextChars = attachedDocumentsRef.current.reduce(
          (total, document) => total + (document.id === pending.id ? 0 : document.text.length),
          0,
        );
        if (currentTextChars + extracted.text.length > MAX_TOTAL_ATTACHED_DOCUMENT_TEXT_CHARS) {
          throw new DocumentAttachmentError(
            "text_too_large",
            `Total extracted text exceeds ${MAX_TOTAL_ATTACHED_DOCUMENT_TEXT_CHARS} characters`,
          );
        }
        const next = attachedDocumentsRef.current.map((document) => (
          document.id === pending.id
            ? { ...extracted, id: document.id, status: "ready" as const }
            : document
        ));
        attachedDocumentsRef.current = next;
        setAttachedDocuments(next);
      } catch (error) {
        const stillAttached = attachedDocumentsRef.current.some((document) => document.id === pending.id);
        // Text that cannot go inline is still attachable: it is saved as it is and sent by path.
        if (stillAttached && kind !== "pdf" && error instanceof DocumentAttachmentError && (error.code === "text_too_large" || error.code === "not_text")) {
          await storeFileAttachment(file, "file", pending);
          continue;
        }
        const next = attachedDocumentsRef.current.filter((document) => document.id !== pending.id);
        attachedDocumentsRef.current = next;
        setAttachedDocuments(next);
        if (!stillAttached) continue;
        if (error instanceof DocumentAttachmentError) {
          if (error.code === "text_too_large") {
            setAttachmentError(t("chat.attachTextTooLarge", {
              name: file.name,
              limit: MAX_ATTACHED_DOCUMENT_TEXT_CHARS.toLocaleString(),
            }));
          } else if (error.code === "too_many_pages") {
            setAttachmentError(t("chat.attachTooManyPages", {
              name: file.name,
              limit: MAX_ATTACHED_PDF_PAGES,
            }));
          } else if (error.code === "no_extractable_text") {
            setAttachmentError(t("chat.attachNoPdfText", { name: file.name }));
          } else if (error.code === "password_protected") {
            setAttachmentError(t("chat.attachPasswordProtected", { name: file.name }));
          } else {
            setAttachmentError(t("chat.attachExtractFailed", { name: file.name }));
          }
        } else {
          setAttachmentError(t("chat.attachExtractFailed", { name: file.name }));
        }
      }
    }
  }, [storeFileAttachment, t]);

  const processAttachmentFiles = useCallback(async (files: File[]) => {
    setAttachmentError(null);
    const { images, documents, audio, files: others } = classifyAttachmentFiles(files);
    // A document past the extraction limit is still attachable: it is saved and sent by path.
    const oversizedDocuments = documents.filter((file) => file.size > MAX_ATTACHED_DOCUMENT_BYTES);
    await Promise.all([
      processImageFiles(images),
      processDocumentFiles(documents.filter((file) => file.size <= MAX_ATTACHED_DOCUMENT_BYTES)),
      processFileAttachments(audio, "audio"),
      processFileAttachments([...others, ...oversizedDocuments], "file"),
    ]);
  }, [processDocumentFiles, processFileAttachments, processImageFiles]);

  const removeImage = useCallback((index: number) => {
    setAttachedImages((prev) => {
      const next = [...prev];
      const [removed] = next.splice(index, 1);
      if (removed) revokeImagePreview(removed);
      attachedImagesRef.current = next;
      return next;
    });
  }, []);

  /** Removing a chip stops its upload or transcription and drops it from the draft's references. */
  const removeDocument = useCallback((id: number) => {
    const removed = attachedDocumentsRef.current.find((document) => document.id === id);
    removedDocumentIdsRef.current.add(id);
    uploadControllersRef.current.get(id)?.abort();
    if (removed?.attachmentId) {
      transcriptionControllersRef.current.get(removed.attachmentId)?.abort();
      releaseUploadedAttachment(removed.attachmentId);
    }
    const next = attachedDocumentsRef.current.filter((document) => document.id !== id);
    attachedDocumentsRef.current = next;
    setAttachedDocuments(next);
  }, []);

  const clearImages = useCallback(() => {
    attachedImagesRef.current = [];
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      return [];
    });
  }, []);

  const clearDocuments = useCallback(() => {
    attachedDocumentsRef.current = [];
    setAttachedDocuments([]);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      attachedImagesRef.current.forEach(revokeImagePreview);
    };
  }, []);

  return {
    attachedImages, setAttachedImages, attachedImagesRef, pendingImageCountRef, maskingImages, rekeyPendingImages,
    attachedDocuments, setAttachedDocuments, attachedDocumentsRef,
    readyDocuments, isExtractingDocument, transcriptionDocuments,
    attachmentError, setAttachmentError,
    processAttachmentFiles, removeImage, removeDocument, clearImages, clearDocuments,
    runTranscription, requestTranscriptionPlan, cancelTranscription,
  };
}
