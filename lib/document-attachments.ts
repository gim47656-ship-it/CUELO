
export const MAX_ATTACHED_DOCUMENTS = 3;
export const MAX_ATTACHED_DOCUMENT_BYTES = 8 * 1024 * 1024;
export const MAX_TOTAL_ATTACHED_DOCUMENT_BYTES = 16 * 1024 * 1024;
export const MAX_ATTACHED_DOCUMENT_TEXT_CHARS = 120_000;
export const MAX_TOTAL_ATTACHED_DOCUMENT_TEXT_CHARS = 240_000;
export const MAX_ATTACHED_PDF_PAGES = 250;
/** `att_` plus 32 lowercase hex digits: the id of an upload whose lifetime the server manages. */
const MANAGED_ATTACHMENT_ID_RE = /^att_[0-9a-f]{32}$/;
const ATTACHMENT_DRAFT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isManagedAttachmentId(value: unknown): value is string {
  return typeof value === "string" && MANAGED_ATTACHMENT_ID_RE.test(value);
}

/** A composer draft's attachment-protection id: any UUID, such as `crypto.randomUUID()`. */
export function isAttachmentDraftId(value: unknown): value is string {
  return typeof value === "string" && ATTACHMENT_DRAFT_ID_RE.test(value);
}

export type SupportedDocumentKind = "markdown" | "text" | "pdf";

export interface AttachedDocument {
  name: string;
  mimeType: "text/markdown" | "text/plain" | "application/pdf";
  size: number;
  text: string;
  /** The managed upload this document refers to; drafts report it so the server keeps the file. */
  attachmentId?: string;
}

type FileIdentity = Pick<File, "name" | "type" | "size"> & Partial<Pick<File, "lastModified">>;

type ClipboardFileItem = {
  kind: string;
  getAsFile: () => File | null;
};

export type ClipboardFileSource = {
  files?: ArrayLike<File> | null;
  items?: ArrayLike<ClipboardFileItem> | null;
};

export type DocumentAttachmentErrorCode =
  | "unsupported"
  | "file_too_large"
  | "text_too_large"
  | "too_many_pages"
  | "no_extractable_text"
  | "password_protected"
  | "invalid_pdf"
  | "read_failed"
  /** A text document whose bytes are not UTF-8, UTF-16 or CP949 text. */
  | "not_text";

function isDocumentAttachmentErrorCode(value: string): value is DocumentAttachmentErrorCode {
  return value === "unsupported"
    || value === "file_too_large"
    || value === "text_too_large"
    || value === "too_many_pages"
    || value === "no_extractable_text"
    || value === "password_protected"
    || value === "invalid_pdf"
    || value === "read_failed";
}

export class DocumentAttachmentError extends Error {
  constructor(
    public readonly code: DocumentAttachmentErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DocumentAttachmentError";
  }
}

export const DOCUMENT_MIME_BY_KIND: Record<SupportedDocumentKind, AttachedDocument["mimeType"]> = {
  markdown: "text/markdown",
  text: "text/plain",
  pdf: "application/pdf",
};

const TEXT_DOCUMENT_EXTENSIONS: Record<string, true> = { ".txt": true, ".csv": true, ".tsv": true, ".json": true, ".log": true };
const TEXT_DOCUMENT_MIME_TYPES: Record<string, true> = {
  "text/plain": true,
  "text/csv": true,
  "text/tab-separated-values": true,
  "application/json": true,
  "text/json": true,
};

export function getSupportedDocumentKind(file: Pick<FileIdentity, "name" | "type">): SupportedDocumentKind | null {
  const lowerName = file.name.toLocaleLowerCase();
  if (lowerName.endsWith(".md") || lowerName.endsWith(".markdown")) return "markdown";
  if (lowerName.endsWith(".pdf")) return "pdf";
  // Explorer가 복사한 파일은 MIME이 비어 있는 경우가 많아 확장자를 먼저 본다.
  const dot = lowerName.lastIndexOf(".");
  if (dot > 0 && TEXT_DOCUMENT_EXTENSIONS[lowerName.slice(dot)]) return "text";

  const mimeType = file.type.toLocaleLowerCase().split(";", 1)[0]?.trim();
  if (mimeType === "text/markdown") return "markdown";
  if (mimeType === "application/pdf") return "pdf";
  if (mimeType && TEXT_DOCUMENT_MIME_TYPES[mimeType]) return "text";
  return null;
}

export function isSupportedDocumentFile(file: Pick<FileIdentity, "name" | "type">): boolean {
  return getSupportedDocumentKind(file) !== null;
}

const AUDIO_MIME_BY_EXTENSION: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".wave": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".flac": "audio/flac",
  ".webm": "audio/webm",
  ".aac": "audio/aac",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
};

/** The audio MIME type to send for transcription, or null when the file is not audio. */
export function getAudioMimeType(file: Pick<FileIdentity, "name" | "type">): string | null {
  const lowerName = file.name.toLocaleLowerCase();
  const dot = lowerName.lastIndexOf(".");
  const byExtension = dot > 0 ? AUDIO_MIME_BY_EXTENSION[lowerName.slice(dot)] : undefined;
  if (byExtension) return byExtension;
  const mimeType = file.type.toLocaleLowerCase().split(";", 1)[0]?.trim();
  return mimeType?.startsWith("audio/") ? mimeType : null;
}

/**
 * Classify each candidate exactly once: images win, then the extracted document kinds, then audio.
 * Everything else is a generic file that is inlined when it decodes as text and stored otherwise.
 */
export function classifyAttachmentFiles<T extends Pick<FileIdentity, "name" | "type">>(
  files: readonly T[],
): { images: T[]; documents: T[]; audio: T[]; files: T[] } {
  const images: T[] = [];
  const documents: T[] = [];
  const audio: T[] = [];
  const others: T[] = [];
  for (const file of files) {
    if (file.type.startsWith("image/")) images.push(file);
    else if (isSupportedDocumentFile(file)) documents.push(file);
    else if (getAudioMimeType(file)) audio.push(file);
    else others.push(file);
  }
  return { images, documents, audio, files: others };
}

function decodeStrict(label: string, bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder(label, { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

/**
 * Text for a code, config or text-document file, or null when the bytes are binary. A UTF-16 BOM selects UTF-16;
 * otherwise strict UTF-8 (BOM dropped), then EUC-KR/CP949 for legacy Korean sources. NUL bytes
 * mark binary formats (zip-based office files, executables).
 */
export function decodeTextAttachment(bytes: Uint8Array): string | null {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return decodeStrict("utf-16le", bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return decodeStrict("utf-16be", bytes.subarray(2));
  if (bytes.includes(0)) return null;
  return decodeStrict("utf-8", bytes) ?? decodeStrict("euc-kr", bytes);
}

/**
 * A paste can expose the same payload through both files and items, and browsers may
 * wrap those views in File objects with different metadata. Treat files as the
 * authoritative snapshot; only fall back to items when that snapshot is empty.
 */
export function getClipboardFiles(source: ClipboardFileSource): File[] {
  const files = Array.from(source.files ?? []);
  if (files.length > 0) return files;

  const candidates: File[] = [];
  for (const item of Array.from(source.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file) candidates.push(file);
  }
  return candidates;
}

export function isAttachedDocumentWithinLimits(value: unknown): value is AttachedDocument {
  if (!value || typeof value !== "object") return false;
  const document = value as Partial<AttachedDocument>;
  return typeof document.name === "string"
    && document.name.length > 0
    && (document.mimeType === "text/markdown" || document.mimeType === "text/plain" || document.mimeType === "application/pdf")
    && typeof document.size === "number"
    && Number.isSafeInteger(document.size)
    && document.size >= 0
    && document.size <= MAX_ATTACHED_DOCUMENT_BYTES
    && typeof document.text === "string"
    && document.text.length <= MAX_ATTACHED_DOCUMENT_TEXT_CHARS;
}

export function normalizeAttachedDocuments(value: unknown): AttachedDocument[] {
  if (!Array.isArray(value)) return [];

  const accepted: AttachedDocument[] = [];
  let totalBytes = 0;
  let totalTextChars = 0;
  for (const candidate of value) {
    if (!isAttachedDocumentWithinLimits(candidate)) continue;
    if (accepted.length >= MAX_ATTACHED_DOCUMENTS) break;
    if (totalBytes + candidate.size > MAX_TOTAL_ATTACHED_DOCUMENT_BYTES) continue;
    if (totalTextChars + candidate.text.length > MAX_TOTAL_ATTACHED_DOCUMENT_TEXT_CHARS) continue;
    accepted.push({
      name: candidate.name,
      mimeType: candidate.mimeType,
      size: candidate.size,
      text: candidate.text,
      ...(isManagedAttachmentId(candidate.attachmentId) ? { attachmentId: candidate.attachmentId } : {}),
    });
    totalBytes += candidate.size;
    totalTextChars += candidate.text.length;
  }
  return accepted;
}

export async function extractAttachedDocument(file: File): Promise<AttachedDocument> {
  const kind = getSupportedDocumentKind(file);
  if (!kind) {
    throw new DocumentAttachmentError("unsupported", `Unsupported document type: ${file.name}`);
  }
  if (file.size > MAX_ATTACHED_DOCUMENT_BYTES) {
    throw new DocumentAttachmentError("file_too_large", `${file.name} exceeds the document size limit`);
  }

  let text: string;
  if (kind === "pdf") {
    text = await extractPdfText(file);
  } else {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch (error) {
      throw new DocumentAttachmentError("read_failed", error instanceof Error ? error.message : String(error));
    }
    // Excel saves CSV as CP949 and "Unicode text" as UTF-16; a UTF-8 read would replace every Korean character.
    const decoded = decodeTextAttachment(bytes);
    if (decoded === null) throw new DocumentAttachmentError("not_text", `${file.name} is not decodable text`);
    assertTextWithinLimit(decoded);
    text = decoded;
  }

  return {
    name: file.name,
    mimeType: DOCUMENT_MIME_BY_KIND[kind],
    size: file.size,
    text,
  };
}

export function composeDocumentPrompt(message: string, documents: readonly AttachedDocument[]): string {
  const accepted = normalizeAttachedDocuments(documents);
  if (accepted.length === 0) return message;

  const manifest: DocumentPromptManifest = {
    userMessageLength: message.length,
    documents: accepted.map(({ name, mimeType, size, text }) => ({
      name,
      mimeType,
      size,
      textLength: text.length,
    })),
  };

  let prompt = `${DOCUMENT_PROMPT_PREFIX}${JSON.stringify(manifest)}${DOCUMENT_PROMPT_SUFFIX}\n${USER_MESSAGE_HEADER}${message}${DOCUMENT_CONTEXT_HEADER}`;
  accepted.forEach((document, index) => {
    prompt += getDocumentHeader(index, document);
    prompt += document.text;
    prompt += getDocumentFooter(index);
  });
  return prompt;
}

export function parseDocumentPrompt(prompt: string): { message: string; documents: AttachedDocument[] } | null {
  if (!prompt.startsWith(DOCUMENT_PROMPT_PREFIX)) return null;
  const firstLineEnd = prompt.indexOf("\n");
  if (firstLineEnd < 0) return null;
  const firstLine = prompt.slice(0, firstLineEnd);
  if (!firstLine.endsWith(DOCUMENT_PROMPT_SUFFIX)) return null;

  let manifest: DocumentPromptManifest;
  try {
    manifest = JSON.parse(firstLine.slice(DOCUMENT_PROMPT_PREFIX.length, -DOCUMENT_PROMPT_SUFFIX.length)) as DocumentPromptManifest;
  } catch {
    return null;
  }
  if (!isDocumentPromptManifest(manifest)) return null;

  let offset = firstLineEnd + 1;
  if (!prompt.startsWith(USER_MESSAGE_HEADER, offset)) return null;
  offset += USER_MESSAGE_HEADER.length;
  const messageEnd = offset + manifest.userMessageLength;
  if (messageEnd > prompt.length) return null;
  const message = prompt.slice(offset, messageEnd);
  offset = messageEnd;
  if (!prompt.startsWith(DOCUMENT_CONTEXT_HEADER, offset)) return null;
  offset += DOCUMENT_CONTEXT_HEADER.length;

  const documents: AttachedDocument[] = [];
  for (let index = 0; index < manifest.documents.length; index += 1) {
    const descriptor = manifest.documents[index];
    const header = getDocumentHeader(index, descriptor);
    if (!prompt.startsWith(header, offset)) return null;
    offset += header.length;
    const textEnd = offset + descriptor.textLength;
    if (textEnd > prompt.length) return null;
    const text = prompt.slice(offset, textEnd);
    offset = textEnd;
    const footer = getDocumentFooter(index);
    if (!prompt.startsWith(footer, offset)) return null;
    offset += footer.length;
    documents.push({
      name: descriptor.name,
      mimeType: descriptor.mimeType,
      size: descriptor.size,
      text,
    });
  }

  return offset === prompt.length ? { message, documents } : null;
}
export function getDocumentPromptUserMessage(prompt: string): string {
  return parseDocumentPrompt(prompt)?.message ?? prompt;
}


export function getDocumentPromptDisplayText(prompt: string): string {
  const parsed = parseDocumentPrompt(prompt);
  if (!parsed) return prompt;
  const attachmentSummary = parsed.documents.map((document) => document.name).join(", ");
  return parsed.message.trim()
    ? `${parsed.message}\n\nAttached: ${attachmentSummary}`
    : `Attached: ${attachmentSummary}`;
}

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * A file saved in the agent's attachment folder: where it is, plus the audio transcript once the
 * transcription endpoint produced one. References in older messages carry only the path.
 */
export interface StoredAttachment {
  path: string;
  size: number;
  mimeType: string;
  /** Managed upload id; the server keeps the file while a conversation or draft refers to it. */
  id?: string;
  /** The composer draft whose reference protects the file until it is sent. */
  draftId?: string;
  transcript?: string;
  transcriptError?: string;
}

/** `POST /api/attachments` result. Uploads store the file only; audio is transcribed separately. */
export type UploadedAttachment = StoredAttachment & { id: string; draftId: string };

const TRANSCRIPT_TRUNCATED_NOTE = "\n[transcript truncated to fit the attachment limit]";
const STORED_REFERENCE_PREFIX = "File saved at: ";

/** What a sent attachment chip calls the document. Stored files and audio are text references to a saved file. */
export type AttachedDocumentKind = "pdf" | "markdown" | "audio" | "file" | "text";

export function attachedDocumentKind(document: Pick<AttachedDocument, "name" | "mimeType" | "text">): AttachedDocumentKind {
  if (document.mimeType === "application/pdf") return "pdf";
  if (document.mimeType === "text/markdown") return "markdown";
  if (!document.text.startsWith(STORED_REFERENCE_PREFIX)) return "text";
  return getAudioMimeType({ name: document.name, type: "" }) ? "audio" : "file";
}

/**
 * The document text that tells the agent where a stored file is, with the transcript for audio.
 * The transcript is cut to `maxChars` so the reference never falls out of the attachment limits.
 */
export function describeStoredAttachment(
  stored: StoredAttachment,
  maxChars = MAX_ATTACHED_DOCUMENT_TEXT_CHARS,
): string {
  const reference = `${STORED_REFERENCE_PREFIX}${stored.path}\n(${stored.mimeType}, ${stored.size} bytes) Open it with a tool when its contents are needed.`;
  if (stored.transcript !== undefined) {
    const header = `${reference}\n\nTranscript of the audio (speech-to-text; may contain recognition errors):\n`;
    const full = header + stored.transcript;
    if (full.length <= maxChars) return full;
    return header + stored.transcript.slice(0, Math.max(0, maxChars - header.length - TRANSCRIPT_TRUNCATED_NOTE.length)) + TRANSCRIPT_TRUNCATED_NOTE;
  }
  return stored.transcriptError
    ? `${reference}\nThe audio could not be transcribed: ${stored.transcriptError}`
    : reference;
}

/**
 * Streams one file to this session's attachment folder. `draftId` registers the upload with that
 * composer draft; without one the server issues a new id and returns it.
 */
export async function uploadChatAttachment(
  file: File,
  { sessionId, draftId, signal }: { sessionId?: string; draftId?: string; signal?: AbortSignal } = {},
): Promise<UploadedAttachment> {
  const body = new FormData();
  if (sessionId) body.append("sessionId", sessionId);
  if (draftId) body.append("draftId", draftId);
  body.append("file", file, file.name);
  const response = await fetch("/api/attachments", { method: "POST", body, signal });
  const payload = await response.json().catch(() => null) as (Partial<UploadedAttachment> & { error?: unknown }) | null;
  if (
    !response.ok
    || typeof payload?.path !== "string"
    || typeof payload.size !== "number"
    || typeof payload.mimeType !== "string"
    || !isManagedAttachmentId(payload.id)
    || !isAttachmentDraftId(payload.draftId)
  ) {
    throw new Error(typeof payload?.error === "string" ? payload.error : `HTTP ${response.status}`);
  }
  return { path: payload.path, size: payload.size, mimeType: payload.mimeType, id: payload.id, draftId: payload.draftId };
}

/**
 * Replaces the set of managed attachments `draftId` refers to; an empty list releases the draft.
 * `sentAttachmentIds` marks ids that leave the set because a message carried them: the server keeps
 * those until it finds the conversation's reference. On failure the server keeps the previous set.
 */
export async function updateAttachmentDraft(
  draftId: string,
  attachmentIds: readonly string[],
  { sentAttachmentIds, signal }: { sentAttachmentIds?: readonly string[]; signal?: AbortSignal } = {},
): Promise<{ draftId: string; attachmentIds: string[] }> {
  const response = await fetch("/api/attachments/draft", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ draftId, attachmentIds, ...(sentAttachmentIds?.length ? { sentAttachmentIds } : {}) }),
    signal,
  });
  const payload = await response.json().catch(() => null) as { draftId?: unknown; attachmentIds?: unknown; error?: unknown } | null;
  if (!response.ok || !isAttachmentDraftId(payload?.draftId) || !Array.isArray(payload.attachmentIds) || !payload.attachmentIds.every(isManagedAttachmentId)) {
    throw new Error(typeof payload?.error === "string" ? payload.error : `HTTP ${response.status}`);
  }
  return { draftId: payload.draftId, attachmentIds: payload.attachmentIds };
}

async function extractPdfText(file: File): Promise<string> {
  let response: Response;
  try {
    response = await fetch("/api/document-text", {
      method: "POST",
      headers: { "Content-Type": "application/pdf" },
      body: file,
    });
  } catch (error) {
    throw new DocumentAttachmentError("read_failed", error instanceof Error ? error.message : String(error));
  }

  const payload = await response.json().catch(() => null) as { text?: unknown; code?: unknown; error?: unknown } | null;
  if (!response.ok) {
    const code = typeof payload?.code === "string" && isDocumentAttachmentErrorCode(payload.code)
      ? payload.code
      : "invalid_pdf";
    const message = typeof payload?.error === "string" ? payload.error : `Unable to read ${file.name}`;
    throw new DocumentAttachmentError(code, message);
  }
  if (typeof payload?.text !== "string") {
    throw new DocumentAttachmentError("invalid_pdf", `Unable to read ${file.name}`);
  }
  assertTextWithinLimit(payload.text);
  return payload.text;
}

function assertTextWithinLimit(text: string): void {
  if (text.length > MAX_ATTACHED_DOCUMENT_TEXT_CHARS) {
    throw new DocumentAttachmentError("text_too_large", "Document exceeds the extracted text limit");
  }
}

type DocumentPromptDescriptor = Pick<AttachedDocument, "name" | "mimeType" | "size"> & {
  textLength: number;
};

type DocumentPromptManifest = {
  userMessageLength: number;
  documents: DocumentPromptDescriptor[];
};

const DOCUMENT_PROMPT_PREFIX = "<!-- omp-web-document-context-v1:";
const DOCUMENT_PROMPT_SUFFIX = " -->";
const USER_MESSAGE_HEADER = "User message:\n";
const DOCUMENT_CONTEXT_HEADER = "\n\nAttached documents (locally extracted text supplied by the user):\n";

function getDocumentHeader(index: number, document: Pick<AttachedDocument, "name" | "mimeType" | "size">): string {
  return `\n--- Begin attached document ${index + 1}: ${JSON.stringify(document.name)} (${document.mimeType}, ${document.size} bytes) ---\n`;
}

function getDocumentFooter(index: number): string {
  return `\n--- End attached document ${index + 1} ---`;
}

function isDocumentPromptManifest(value: unknown): value is DocumentPromptManifest {
  if (!value || typeof value !== "object") return false;
  const manifest = value as Partial<DocumentPromptManifest>;
  if (!Number.isSafeInteger(manifest.userMessageLength) || (manifest.userMessageLength ?? -1) < 0) return false;
  if (!Array.isArray(manifest.documents) || manifest.documents.length === 0 || manifest.documents.length > MAX_ATTACHED_DOCUMENTS) return false;

  let totalBytes = 0;
  let totalTextChars = 0;
  for (const descriptor of manifest.documents) {
    if (!descriptor || typeof descriptor !== "object") return false;
    const document = descriptor as Partial<DocumentPromptDescriptor>;
    if (typeof document.name !== "string" || document.name.length === 0) return false;
    if (document.mimeType !== "text/markdown" && document.mimeType !== "text/plain" && document.mimeType !== "application/pdf") return false;
    if (!Number.isSafeInteger(document.size) || (document.size ?? -1) < 0 || (document.size ?? 0) > MAX_ATTACHED_DOCUMENT_BYTES) return false;
    if (!Number.isSafeInteger(document.textLength) || (document.textLength ?? -1) < 0 || (document.textLength ?? 0) > MAX_ATTACHED_DOCUMENT_TEXT_CHARS) return false;
    totalBytes += document.size ?? 0;
    totalTextChars += document.textLength ?? 0;
  }
  return totalBytes <= MAX_TOTAL_ATTACHED_DOCUMENT_BYTES && totalTextChars <= MAX_TOTAL_ATTACHED_DOCUMENT_TEXT_CHARS;
}
