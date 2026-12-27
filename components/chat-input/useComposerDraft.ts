import { workbench } from "@/lib/native/workbench";
import { useCallback, useEffect, useImperativeHandle, type Dispatch, type ForwardedRef, type RefObject, type SetStateAction } from "react";
import {
  getDraft,
  insertDraftIfEmpty,
  mergeRestoredSubmissionDraft,
  restoreDraftSubmission,
  rekeyDraft as rekeyStoredDraft,
  setDraft,
  type ChatDraftDocument,
  type ChatDraftImage,
} from "@/lib/draft-store";
import type { AtQueryMatch } from "@/lib/file-fuzzy";
import { MAX_ATTACHED_IMAGES } from "@/lib/image-attachments";
import type { UserMessage } from "@/lib/types";
import {
  canRestoreUserMessage,
  carryComposerState,
  draftDocumentsToComposerDocuments,
  draftImagesToAttachedImages,
  getUserMessageDraftDocuments,
  getUserMessageDraftImages,
  getUserMessageText,
  imageToDraftImage,
  revokeImagePreview,
  toDraftDocument,
} from "./attachments";
import type { useAttachments } from "./useAttachments";
import { stripSuperModeHeader } from "../../lib/harness-contracts/super-mode";

export interface ChatInputHandle {
  insertText: (text: string) => void;
  insertIfEmpty: (text: string, targetDraftKey?: string) => void;
  replaceMessage: (message: UserMessage) => void;
  addAttachments: (files: File[]) => void;
  rekeyDraft: (previousKey: string, nextKey: string) => void;
  restoreSubmission: (
    text: string,
    images?: ChatDraftImage[],
    documents?: ChatDraftDocument[],
    targetDraftKey?: string,
  ) => void;
}

/**
 * One composer instance goes from `new:<cwd>` to a session id only when that new chat gets its id
 * (every other switch remounts the chat), so this key change is still the same conversation.
 */
export function isDraftPromotion(previousKey: string | undefined, nextKey: string | undefined): boolean {
  return workbench().draft_change(previousKey === nextKey, !!previousKey?.startsWith("new:"), !!nextKey, !!nextKey?.startsWith("new:")) === 1;
}

/**
 * Binds the composer to its draft-store entry: saves edits, swaps drafts when the key changes, and
 * implements the imperative handle that inserts text and restores or rekeys drafts.
 */
export function useComposerDraft({
  ref, draftKey, draftKeyRef, value, setValue, valueRef, textareaRef, setAtQuery, setHistoryMenuOpen, attachments, onSuperModeRestored,
}: {
  ref: ForwardedRef<ChatInputHandle>;
  draftKey: string | undefined;
  draftKeyRef: RefObject<string | undefined>;
  value: string;
  setValue: Dispatch<SetStateAction<string>>;
  valueRef: RefObject<string>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  setAtQuery: Dispatch<SetStateAction<AtQueryMatch | null>>;
  setHistoryMenuOpen: Dispatch<SetStateAction<boolean>>;
  attachments: ReturnType<typeof useAttachments>;
  /** A restored request carried the super-mode header: the header leaves the text and the selection comes back. */
  onSuperModeRestored: () => void;
}) {
  const {
    attachedImages, setAttachedImages, attachedImagesRef, pendingImageCountRef,
    setAttachedDocuments, attachedDocumentsRef, readyDocuments, processAttachmentFiles, rekeyPendingImages,
  } = attachments;

  /** Moves a draft to its new key; a composer showing it keeps what is typed, attached and still loading. */
  const rekeyDraft = useCallback((previousKey: string, nextKey: string) => {
    if (previousKey === nextKey) return;
    rekeyPendingImages(previousKey, nextKey);
    if (draftKeyRef.current !== previousKey) {
      rekeyStoredDraft(previousKey, nextKey);
      return;
    }

    const currentDraft = {
      value: valueRef.current,
      images: attachedImagesRef.current.map(imageToDraftImage),
      documents: attachedDocumentsRef.current
        .filter((document) => document.status === "ready")
        .map(toDraftDocument),
    };
    const moved = rekeyStoredDraft(previousKey, nextKey, currentDraft)
      ?? { value: "", images: [], documents: [] };
    const unchanged = moved.value === currentDraft.value
      && moved.images.length === currentDraft.images.length
      && moved.images.every((image, index) => (
        image.data === currentDraft.images[index]?.data
        && image.mimeType === currentDraft.images[index]?.mimeType
      ))
      && moved.documents.length === currentDraft.documents.length
      && moved.documents.every((document, index) => (
        document.name === currentDraft.documents[index]?.name
        && document.mimeType === currentDraft.documents[index]?.mimeType
        && document.size === currentDraft.documents[index]?.size
        && document.text === currentDraft.documents[index]?.text
        && document.attachmentId === currentDraft.documents[index]?.attachmentId
      ));
    draftKeyRef.current = nextKey;
    if (unchanged) return;
    const movedImages = draftImagesToAttachedImages(moved.images);
    const movedDocuments = carryComposerState(
      draftDocumentsToComposerDocuments(moved.documents),
      attachedDocumentsRef.current,
    );

    const movedValue = moved.value;
    valueRef.current = movedValue;
    attachedImagesRef.current = movedImages;
    attachedDocumentsRef.current = movedDocuments;
    setValue(movedValue);
    setAttachedImages((current) => {
      current.forEach(revokeImagePreview);
      return movedImages;
    });
    setAttachedDocuments(movedDocuments);
    setAtQuery(null);
    setHistoryMenuOpen(false);
  }, [attachedDocumentsRef, attachedImagesRef, draftKeyRef, rekeyPendingImages, setAtQuery, setAttachedDocuments, setAttachedImages, setHistoryMenuOpen, setValue, valueRef]);

  useImperativeHandle(ref, () => ({
    insertIfEmpty(text: string, targetDraftKey?: string) {
      if (targetDraftKey && targetDraftKey !== draftKeyRef.current) {
        insertDraftIfEmpty(targetDraftKey, text);
        return;
      }
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      if (current.trim()) return;
      const next = text;
      valueRef.current = next;
      setValue(next);
      setAtQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    replaceMessage(message: UserMessage) {
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      if (!canRestoreUserMessage(
        current,
        attachedImagesRef.current.length,
        pendingImageCountRef.current,
        attachedDocumentsRef.current.length,
      )) return;

      const { text: restoredText, superMode: restoredSuperMode } = stripSuperModeHeader(getUserMessageText(message));
      const restoredImages = draftImagesToAttachedImages(getUserMessageDraftImages(message));
      const restoredDocuments = draftDocumentsToComposerDocuments(getUserMessageDraftDocuments(message));
      valueRef.current = restoredText;
      attachedImagesRef.current = restoredImages;
      attachedDocumentsRef.current = restoredDocuments;
      setValue(restoredText);
      setAtQuery(null);
      setHistoryMenuOpen(false);
      setAttachedImages((prev) => {
        prev.forEach(revokeImagePreview);
        return restoredImages;
      });
      setAttachedDocuments(restoredDocuments);
      if (restoredSuperMode) onSuperModeRestored();
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    rekeyDraft,
    restoreSubmission(
      submittedText: string,
      images?: ChatDraftImage[],
      documents?: ChatDraftDocument[],
      targetDraftKey?: string,
    ) {
      const { text, superMode: restoredSuperMode } = stripSuperModeHeader(submittedText);

      // clearInput is queued before the submission handler runs. Compose with
      // that queued state so a fast rejection cannot observe stale DOM text and
      // then get overwritten by the clear.
      const currentDraftKey = draftKeyRef.current;
      const destinationDraftKey = targetDraftKey ?? currentDraftKey;
      const targetsCurrentComposer = destinationDraftKey === currentDraftKey;
      const action = workbench().recovery(!!text.trim(), !!images?.length, !!documents?.length, !!destinationDraftKey,
        targetsCurrentComposer, restoredSuperMode, !!valueRef.current, !!attachedImagesRef.current.length || !!attachedDocumentsRef.current.length);
      if (!action) return;
      const storedDraft = !targetsCurrentComposer && destinationDraftKey
        ? getDraft(destinationDraftKey)
        : null;
      const current = targetsCurrentComposer ? {
        value: valueRef.current,
        images: attachedImagesRef.current.map(imageToDraftImage),
        documents: attachedDocumentsRef.current.filter(document => document.status === "ready").map(toDraftDocument),
      } : storedDraft ?? { value: "", images: [], documents: [] };
      // Persist before the optimistic message can remount this composer.
      // Over-cap recoveries are kept separately; don't replace live chips.
      const restoredDraft = destinationDraftKey
        ? restoreDraftSubmission(destinationDraftKey, text, images, documents, current)
        : mergeRestoredSubmissionDraft(text, images, current.value, current.images, documents, current.documents);
      if (restoredDraft === current) return;
      if (!(action & 2)) return;
      if (action & 4) onSuperModeRestored();
      const restoredImages = images?.length
        ? [
            ...draftImagesToAttachedImages(images).slice(
              0,
              Math.max(0, MAX_ATTACHED_IMAGES - attachedImagesRef.current.length),
            ),
            ...attachedImagesRef.current,
          ].slice(0, MAX_ATTACHED_IMAGES)
        : attachedImagesRef.current;
      const restoredDocuments = carryComposerState(
        draftDocumentsToComposerDocuments(restoredDraft.documents),
        attachedDocumentsRef.current,
      );
      // Session promotion can rekey this composer before React flushes the
      // functional updates below, so update the imperative snapshot first.
      valueRef.current = restoredDraft.value;
      attachedImagesRef.current = restoredImages;
      attachedDocumentsRef.current = restoredDocuments;
      setValue(restoredDraft.value);
      setAtQuery(null);
      setHistoryMenuOpen(false);
      if ((action & 8) && images) {
        setAttachedImages((current) => {
          const available = Math.max(0, MAX_ATTACHED_IMAGES - current.length);
          const restored = draftImagesToAttachedImages(images)
            .slice(0, available);
          const next = restored.length > 0 ? [...restored, ...current] : current;
          attachedImagesRef.current = next;
          return next;
        });
      }
      setAttachedDocuments(restoredDocuments);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    insertText(text: string) {
      const ta = textareaRef.current;
      if (!ta) {
        setValue((v) => v + (v ? " " : "") + text);
        return;
      }
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      const before = ta.value.slice(0, start);
      const after = ta.value.slice(end);
      const sep = before.length > 0 && !before.endsWith(" ") ? " " : "";
      const newVal = before + sep + text + after;
      valueRef.current = newVal;
      setValue(newVal);
      setAtQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        const pos = start + sep.length + text.length;
        ta.setSelectionRange(pos, pos);
        ta.focus();
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
      });
    },
    addAttachments(files: File[]) {
      void processAttachmentFiles(files);
    },
  }));

  useEffect(() => {
    if (!draftKey || draftKeyRef.current !== draftKey) return;
    setDraft(draftKey, {
      value,
      images: attachedImages.map(imageToDraftImage),
      documents: readyDocuments.map(toDraftDocument),
    });
  }, [attachedImages, draftKey, draftKeyRef, readyDocuments, value]);

  useEffect(() => {
    const previousDraftKey = draftKeyRef.current;
    if (previousDraftKey === draftKey) return;

    // What was typed while a new chat was getting its id belongs to it.
    if (previousDraftKey && draftKey && isDraftPromotion(previousDraftKey, draftKey)) {
      rekeyDraft(previousDraftKey, draftKey);
      return;
    }

    if (previousDraftKey) {
      setDraft(previousDraftKey, {
        value: valueRef.current,
        images: attachedImagesRef.current.map(imageToDraftImage),
        documents: attachedDocumentsRef.current
          .filter((document) => document.status === "ready")
          .map(toDraftDocument),
      });
    }

    const draft = draftKey ? getDraft(draftKey) : null;
    draftKeyRef.current = draftKey;
    const nextValue = draft?.value ?? "";
    const nextImages = draftImagesToAttachedImages(draft?.images);
    const nextDocuments = draftDocumentsToComposerDocuments(draft?.documents);
    valueRef.current = nextValue;
    attachedImagesRef.current = nextImages;
    attachedDocumentsRef.current = nextDocuments;
    setValue(nextValue);
    setAtQuery(null);
    setHistoryMenuOpen(false);
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      return nextImages;
    });
    setAttachedDocuments(nextDocuments);
  }, [attachedDocumentsRef, attachedImagesRef, draftKey, draftKeyRef, rekeyDraft, setAtQuery, setAttachedDocuments, setAttachedImages, setHistoryMenuOpen, setValue, valueRef]);
}
