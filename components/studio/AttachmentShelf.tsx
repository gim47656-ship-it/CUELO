"use client";

import { useEffect, useLayoutEffect, useRef } from "react";
import { useCompanyMode } from "@/hooks/useCompanyMode";
import { useI18n } from "@/hooks/useI18n";
import { getDraft, setDraft } from "@/lib/draft-store";
import { useAttachments } from "../chat-input/useAttachments";
import { AttachmentTray } from "../chat-input/AttachmentTray";
import { imageToDraftImage, toDraftDocument } from "../chat-input/attachments";
import type { StudioComposer } from "./composer";

// Browser-owned media never enters the canvas. The tray uses exactly the
// same masking, file limits, extraction and consent controls as ChatInput.
export function AttachmentShelf({ input, sessionId, refresh }: {
  input: StudioComposer;
  sessionId?: string;
  refresh: () => void;
}) {
  const { t } = useI18n();
  useCompanyMode();
  const key = input.key;
  const draftKeyRef = useRef<string | undefined>(key);
  const media = useAttachments({ draftKey: key, draftKeyRef, sessionId, t });
  const { attachedImages, readyDocuments, isExtractingDocument, processAttachmentFiles, setAttachmentError } = media;
  const files = input.files;
  useEffect(() => {
    if (!files || !input.takeFiles(files)) return;
    void processAttachmentFiles(files).catch(() => {
      setAttachmentError(t("chat.attachExtractFailed", { name: files.map(file => file.name).join(", ") }));
    }).finally(() => {
      input.finishReading();
      refresh();
    });
  }, [files, input, processAttachmentFiles, refresh, setAttachmentError, t]);

  useLayoutEffect(() => {
    if (input.key !== key || draftKeyRef.current !== key) return;
    const value = getDraft(key)?.value ?? "";
    setDraft(key, { value, images: attachedImages.map(imageToDraftImage), documents: readyDocuments.map(toDraftDocument) });
    input.setExtracting(isExtractingDocument);
    refresh();
  }, [input, key, attachedImages, readyDocuments, isExtractingDocument, refresh]);

  return <div className="studio-quota">
    <AttachmentTray {...media} />
    {media.attachmentError && <div role="alert">{media.attachmentError}
      <button type="button" onClick={() => { setAttachmentError(null); input.closeShelf(); refresh(); }}>{t("chat.close")}</button>
    </div>}
  </div>;
}
