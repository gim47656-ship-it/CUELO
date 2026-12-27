import { workbench } from "@/lib/native/workbench";
/** The composer's attachment model: chip types and the conversions between chips, drafts and sent messages. */
import { MAX_ATTACHED_IMAGES, isBase64ImageWithinLimits } from "@/lib/image-attachments";
import { attachedDocumentKind, normalizeAttachedDocuments, parseDocumentPrompt, type AttachedDocument } from "@/lib/document-attachments";
import type { AudioTranscriptionPlan } from "@/lib/attachment-audio-types";
import type { ChatDraftDocument, ChatDraftImage } from "@/lib/draft-store";
import type { TextContent, UserMessage } from "@/lib/types";

export interface AttachedImage {
  data: string;   // base64, no prefix
  mimeType: string;
  previewUrl: string; // object URL for display
  review?: boolean; // company mode could not rule out that details still show
}

export function prepareQueuedSubmission(
  message: string,
  images: AttachedImage[],
  documents: AttachedDocument[],
  isExtractingDocument: boolean,
) {
  if (!workbench().submission(!!message, !!images.length, !!documents.length, isExtractingDocument,
    message.startsWith("/"), true, 1)) return null;
  return {
    message,
    images: images.length ? images : undefined,
    documents: documents.length ? documents : undefined,
  };
}

/** Audio transcription runs beside a ready chip: the saved-file reference is attached meanwhile. */
export type TranscriptionState =
  | { state: "planning" }
  | { state: "confirm"; plan: AudioTranscriptionPlan }
  | { state: "running"; plan: AudioTranscriptionPlan | null }
  | { state: "failed"; error: string }
  | { state: "skipped" };

export interface ComposerDocument extends AttachedDocument {
  id: number;
  status: "extracting" | "uploading" | "ready";
  /** Saved on the server and attached by path; audio also carries its transcript. */
  stored?: "audio" | "file";
  /** Bytes of the pasted file; `size` is the attached text once a stored file becomes a path note. */
  sourceSize?: number;
  /** What `describeStoredAttachment` needs to add a transcript to the saved-file reference. */
  storedInfo?: { path: string; size: number; mimeType: string };
  transcription?: TranscriptionState;
}

/** Transcription is still deciding or running; the message waits for it. */
export function isTranscriptionBusy(document: ComposerDocument): boolean {
  const state = document.transcription?.state;
  return state === "planning" || state === "confirm" || state === "running";
}

let nextDocumentAttachmentId = 0;

/** Ids for document chips; one counter for every chip so ids never collide. */
export function nextDocumentId(): number {
  return ++nextDocumentAttachmentId;
}

export function imageToDraftImage(image: AttachedImage): ChatDraftImage {
  return { data: image.data, mimeType: image.mimeType };
}

export function draftImageToAttachedImage(image: ChatDraftImage): AttachedImage {
  return {
    ...image,
    previewUrl: `data:${image.mimeType};base64,${image.data}`,
  };
}

export function draftImagesToAttachedImages(images: ChatDraftImage[] | undefined): AttachedImage[] {
  return (images ?? [])
    .filter(isBase64ImageWithinLimits)
    .slice(0, MAX_ATTACHED_IMAGES)
    .map(draftImageToAttachedImage);
}
export const STORED_REFERENCE_PATTERN = /^File saved at: (.+)\n\(([^,\n]+), (\d+) bytes\)/;
export const TRANSCRIPT_SECTION = "\n\nTranscript of the audio ";

/**
 * Drafts keep only the attached text, so the saved-file/audio chip kind is read back from it. An
 * untranscribed saved audio keeps what a later transcription needs to rebuild its reference.
 */
export function draftDocumentsToComposerDocuments(documents: ChatDraftDocument[] | undefined): ComposerDocument[] {
  return normalizeAttachedDocuments(documents).map((document) => {
    const kind = attachedDocumentKind(document);
    const reference = kind === "audio" || kind === "file" ? STORED_REFERENCE_PATTERN.exec(document.text) : null;
    const source = reference && Number.isSafeInteger(Number(reference[3]))
      ? { path: reference[1], mimeType: reference[2], size: Number(reference[3]) } : undefined;
    const canTranscribe = kind === "audio" && document.attachmentId && !document.text.includes(TRANSCRIPT_SECTION);
    return {
      ...document,
      id: nextDocumentId(),
      status: "ready",
      ...(kind === "audio" || kind === "file" ? { stored: kind } : {}),
      ...(source ? { sourceSize: source.size } : {}),
      ...(canTranscribe && source ? { storedInfo: source } : {}),
    };
  });
}

/** The part of a ready chip a draft or a submission carries. */
export function toDraftDocument({ name, mimeType, size, text, attachmentId }: ComposerDocument): ChatDraftDocument {
  return attachmentId ? { name, mimeType, size, text, attachmentId } : { name, mimeType, size, text };
}

/**
 * Rebuilding chips from a draft would drop what only the live composer knows: uploads still in
 * flight and a transcription's plan or progress. Keep both for the attachments that survive.
 */
export function carryComposerState(rebuilt: ComposerDocument[], current: readonly ComposerDocument[]): ComposerDocument[] {
  const live = new Map(current.flatMap((document) => (
    document.attachmentId ? [[document.attachmentId, document] as const] : []
  )));
  return [
    ...rebuilt.map((document) => {
      const previous = document.attachmentId ? live.get(document.attachmentId) : undefined;
      if (!previous) return document;
      live.delete(document.attachmentId!);
      return {
        ...document,
        id: previous.id,
        sourceSize: previous.sourceSize ?? document.sourceSize,
        storedInfo: previous.storedInfo ?? document.storedInfo,
        transcription: previous.transcription,
      };
    }),
    ...current.filter((document) => document.status !== "ready"),
  ];
}

export const UNKEYED_DRAFT_KEY = "composer:unkeyed";

export function canRestoreUserMessage(
  value: string,
  attachedImageCount: number,
  pendingImageCount: number,
  attachedDocumentCount = 0,
): boolean {
  return !value.trim()
    && attachedImageCount === 0
    && pendingImageCount === 0
    && attachedDocumentCount === 0;
}

export function getUserMessageText(message: UserMessage): string {
  const text = typeof message.content === "string"
    ? message.content
    : message.content
        .filter((block): block is TextContent => block.type === "text")
        .map((block) => block.text)
        .join("\n");
  return parseDocumentPrompt(text)?.message ?? text;
}

export function getUserMessageDraftDocuments(message: UserMessage): ChatDraftDocument[] {
  const text = typeof message.content === "string"
    ? message.content
    : message.content
        .filter((block): block is TextContent => block.type === "text")
        .map((block) => block.text)
        .join("\n");
  return parseDocumentPrompt(text)?.documents ?? [];
}

export function getUserMessageDraftImages(message: UserMessage): ChatDraftImage[] {
  if (typeof message.content === "string") return [];
  return message.content.flatMap((block) => {
    if (block.type !== "image") return [];

    // Support both the current nested image format and older flat pi-ai entries.
    const flat = block as unknown as { data?: unknown; mimeType?: unknown };
    const data = block.source?.type === "base64" ? block.source.data : flat.data;
    const mimeType = block.source?.type === "base64" ? block.source.media_type : flat.mimeType;
    if (typeof data !== "string" || typeof mimeType !== "string") return [];

    const image = { data, mimeType };
    return isBase64ImageWithinLimits(image) ? [image] : [];
  });
}

export function revokeImagePreview(image: AttachedImage): void {
  if (image.previewUrl.startsWith("blob:")) {
    URL.revokeObjectURL(image.previewUrl);
  }
}
